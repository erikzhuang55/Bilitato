// Bilibili DASH and compatible MP4/M4A files start with an ISO BMFF file type box.
export function hasMediaHeader(bytes) {
  if (bytes.length < 16) return false;
  const size = new DataView(bytes.buffer, bytes.byteOffset).getUint32(0);
  return size >= 16 && size <= 4096 && String.fromCharCode(...bytes.subarray(4, 8)) === "ftyp"
    && /^(isom|iso[2-9]|mp4[12]|M4[AV] |dash|avc1|cmf[acv]|MSNV|qt  )$/.test(String.fromCharCode(...bytes.subarray(8, 12)));
}

function hasWebSuffix(value) {
  let decoded = String(value || "");
  try { decoded = decodeURIComponent(decoded); } catch {}
  return /\.(?:s?html?|xhtml|mhtml?|xml|json|txt)(?:$|[\s"'?#;])/i.test(decoded);
}

async function readPrefix(response) {
  const reader = response.body.getReader();
  const prefix = new Uint8Array(16);
  let offset = 0;
  try {
    while (offset < prefix.length) {
      const { done, value } = await reader.read();
      if (done) break;
      const part = value.subarray(0, prefix.length - offset);
      prefix.set(part, offset);
      offset += part.length;
    }
    return prefix.subarray(0, offset);
  } finally {
    reader.cancel().catch(() => {});
  }
}

export async function fetchDownloadMedia(url, { probe = false, audio = false, signal, onProgress, maxBytes = Infinity } = {}) {
  const unavailable = { status: "expired" };
  const controller = new AbortController();
  const abort = () => controller.abort();
  signal?.throwIfAborted();
  signal?.addEventListener("abort", abort, { once: true });
  let timer = setTimeout(() => controller.abort(), probe ? 6000 : 30000);
  try {
    const target = new URL(url);
    if (!/^https?:$/.test(target.protocol) || hasWebSuffix(target.pathname)) return unavailable;
    const res = await fetch(target.href, {
      headers: probe ? { Range: "bytes=0-511" } : {},
      cache: "no-store", credentials: "omit", signal: controller.signal
    });
    const type = (res.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
    if (![200, 206].includes(res.status) || !res.body
      || (type && !/^(?:audio\/|video\/|application\/(?:octet-stream|mp4)$)/.test(type))
      || hasWebSuffix(new URL(res.url || target.href).pathname)
      || hasWebSuffix(res.headers.get("content-disposition"))) return unavailable;
    const range = res.headers.get("content-range");
    const match = range?.match(/^bytes 0-(\d+)\/(\d+)$/i);
    if ((res.status === 206 || range) && (!match || +match[1] < 15 || +match[1] >= +match[2]
      || (!probe && +match[1] + 1 !== +match[2]))) return unavailable;
    if (probe) return hasMediaHeader(await readPrefix(res)) ? { status: "ok" } : unavailable;

    // Save this very response, never ask the CDN for a second potentially different file.
    const length = Number(res.headers.get("content-length"));
    const total = match ? Number(match[2]) : res.headers.has("content-encoding") ? 0 : length;
    let loaded = 0;
    if (total > maxBytes) return { status: "too_large" };
    onProgress?.(loaded, total);
    const stream = res.body.pipeThrough(new TransformStream({
      transform(chunk, output) {
        loaded += chunk.byteLength;
        if (loaded > maxBytes) {
          output.error(new RangeError("DOWNLOAD_TOO_LARGE"));
          return;
        }
        if (loaded < total || !total) onProgress?.(loaded, total);
        clearTimeout(timer);
        timer = setTimeout(() => controller.abort(), 30000);
        output.enqueue(chunk);
      }
    }));
    const blob = await new Response(stream).blob();
    signal?.throwIfAborted();
    if ((match && blob.size !== +match[2]) || (length && !res.headers.has("content-encoding") && blob.size !== length)) return unavailable;
    const prefix = new Uint8Array(await blob.slice(0, 16).arrayBuffer());
    if (!hasMediaHeader(prefix) || blob.size <= new DataView(prefix.buffer).getUint32(0)) return unavailable;
    onProgress?.(blob.size, blob.size);
    return { status: "ok", blob: blob.slice(0, blob.size, audio ? "audio/mp4" : "video/mp4") };
  } catch (error) {
    signal?.throwIfAborted();
    if (error instanceof RangeError && error.message === "DOWNLOAD_TOO_LARGE") return { status: "too_large" };
    if (error instanceof TypeError || ["AbortError", "NetworkError", "TimeoutError"].includes(error.name)) return { status: "unknown" };
    throw error;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener("abort", abort);
    controller.abort();
  }
}
