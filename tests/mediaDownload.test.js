import { afterEach, describe, expect, it, vi } from "vitest";
import { fetchDownloadMedia } from "../utils/mediaDownload.js";

const url = "https://test.bilivideo.com/track.m4s";
const bytes = new Uint8Array([0,0,0,20, ...Buffer.from("ftypisom"), 0,0,0,0, ...Buffer.from("isom"), 0,0,0,8, ...Buffer.from("mdat")]);
const respond = (body, type, status = 200, headers = {}) => vi.stubGlobal("fetch", vi.fn(async () =>
  new Response(body, { status, headers: { "content-type": type, ...headers } })));

describe("download media checks", () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    [bytes, "text/html"], [bytes, "application/xhtml+xml"],
    ["<html>wrong</html>", "video/mp4"], ["\uFEFF  <!doctype html><html>", "application/octet-stream"],
    ['{"error":"expired"}', "audio/mp4"], [bytes, "video/mp4", 403], [bytes, "video/mp4", 404],
    [bytes, "video/mp4", 200, { "content-disposition": 'attachment; filename="404.HTML"' }],
    [bytes, "video/mp4", 200, { "content-disposition": "attachment; filename*=UTF-8''error%2Ehtm" }],
    [bytes, "video/mp4", 206, { "content-range": "bytes 4-31/32" }],
    [new Uint8Array(), "video/mp4"]
  ])("rejects invalid payload %# before and during download", async (body, type, status, headers) => {
    respond(body, type, status, headers);
    for (const probe of [true, false]) expect(await fetchDownloadMedia(url, { probe })).toEqual({ status: "expired" });
  });
  it("does not trust a prior successful range check when the actual response changes", async () => {
    respond(bytes, "video/mp4", 206, { "content-range": "bytes 0-27/900" });
    expect(await fetchDownloadMedia(url, { probe: true })).toEqual({ status: "ok" });
    expect(await fetchDownloadMedia(url)).toEqual({ status: "expired" });
    respond("<html>expired</html>", "video/mp4");
    expect(await fetchDownloadMedia(url)).toEqual({ status: "expired" });
  });
  it("refuses an HTML redirect and a short body", async () => {
    vi.stubGlobal("fetch", async () => Object.defineProperty(new Response(bytes), "url", { value: url + ".HTML?q=1" }));
    expect(await fetchDownloadMedia(url)).toEqual({ status: "expired" });
    respond(bytes, "video/mp4", 200, { "content-length": "14000" });
    expect(await fetchDownloadMedia(url)).toEqual({ status: "expired" });
  });
  it.each([true, false])("keeps verified bytes when the CDN ignores Range, audio=%s", async audio => {
    respond(bytes, "application/octet-stream");
    expect(await fetchDownloadMedia(url, { probe: true })).toEqual({ status: "ok" });
    const { blob } = await fetchDownloadMedia(url, { audio });
    expect(blob.type).toBe(audio ? "audio/mp4" : "video/mp4");
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(bytes);
  });
  it("abandons a stalled body without limiting active transfers to 30 seconds", async () => {
    vi.useFakeTimers();
    try {
      vi.stubGlobal("fetch", async (_, { signal }) => new Response(new ReadableStream({
        start(controller) {
          signal.addEventListener("abort", () => controller.error(signal.reason));
          setTimeout(() => controller.enqueue(bytes), 20000);
        }
      })));
      const result = fetchDownloadMedia(url);
      await vi.advanceTimersByTimeAsync(31000);
      expect(await Promise.race([result, Promise.resolve("active")])).toBe("active");
      await vi.advanceTimersByTimeAsync(20000);
      expect(await result).toEqual({ status: "unknown" });
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([true, false])("reports actual bytes with content length available=%s", async knownLength => {
    const progress = vi.fn();
    respond(bytes, "video/mp4", 200, knownLength ? { "content-length": String(bytes.length) } : {});
    const result = await fetchDownloadMedia(url, { onProgress: progress });
    expect(result.blob.size).toEqual(bytes.length);
    expect(progress).toHaveBeenNthCalledWith(1, 0, knownLength ? bytes.length : 0);
    expect(progress).toHaveBeenLastCalledWith(bytes.length, bytes.length);
  });

  it.each([true, false])("limits media size with content length available=%s", async knownLength => {
    respond(bytes, "video/mp4", 200, knownLength ? { "content-length": String(bytes.length) } : {});
    expect(await fetchDownloadMedia(url, { maxBytes: bytes.length - 1 })).toEqual({ status: "too_large" });
  });

  it("aborts a partial download and never returns a blob", async () => {
    const controller = new AbortController();
    vi.stubGlobal("fetch", async (_, { signal }) => new Response(new ReadableStream({
      start(stream) {
        signal.addEventListener("abort", () => stream.error(signal.reason));
        stream.enqueue(bytes.subarray(0, 16));
      }
    })));
    await expect(fetchDownloadMedia(url, {
      signal: controller.signal,
      onProgress: loaded => { if (loaded > 0) controller.abort(); }
    })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("never approves a network failure", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new TypeError("Failed to fetch")));
    expect(await fetchDownloadMedia(url, { probe: true })).toEqual({ status: "unknown" });
    expect(await fetchDownloadMedia(url)).toEqual({ status: "unknown" });
  });
});
