import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { createAppError } from "../utils/appError.js";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const methods = source.slice(
  source.indexOf("    static async fetchResourceToBlob("),
  source.indexOf("    static async fetchAudioResourceWithFallback(")
);
const url = "https://audio.example/video.m4s";
const first = [0, 1, 2, 3];
const last = [4, 5];
const response = (body, status = 200, headers = {}) => new Response(
  typeof body === "string" || body === null ? body : Uint8Array.from(body),
  { status, headers: { "content-type": "audio/mp4", ...headers } }
);
const partial = (body, range) => response(body, 206, range ? { "content-range": range } : {});

function setup(...responses) {
  const fetch = vi.fn(async () => {
    if (!responses.length) throw new Error("unexpected request");
    return responses.shift();
  });
  const context = {
    fetch, createAppError, createUserAbortedError: () => createAppError("ABORTED", "cancelled"),
    chrome: { scripting: { executeScript: async ({ func, args }) => [{ result: await func(...args) }] } },
    navigator: { userAgent: "test" }, logASR: { info: vi.fn() },
    summarizeMediaLocator: async () => ({}), notifyTranscribeStatus: vi.fn(),
    GROQ_MAX_AUDIO_BYTES: 64, ASR_PAGE_FETCH_CHUNK_BYTES: 4, ASR_PAGE_FETCH_MAX_CHUNKS: 4
  };
  const provider = Function(...Object.keys(context), "return class { " + methods + " }")(...Object.values(context));
  return {
    fetch,
    direct: (...args) => provider.fetchResourceToBlob(url, 1, "video", ...args),
    page: (...args) => provider.fetchResourceToBlobFromTab(url, 1, "video", ...args)
  };
}

async function bytes(blob) {
  return Array.from(new Uint8Array(await blob.arrayBuffer()));
}

describe("ASR audio download integrity", () => {
  it("assembles 206 chunks by the actual returned range and stops at the declared total", async () => {
    const { page, fetch } = setup(partial([0, 1], "bytes 0-1/6"), partial([2, 3, 4, 5], "bytes 2-5/6"));
    expect(await bytes(await page())).toEqual([...first, ...last]);
    expect(fetch.mock.calls.map(([, options]) => options.headers.Range)).toEqual(["bytes=0-3", "bytes=2-5"]);
  });

  it("uses a known total even if later responses hide the range", async () => {
    const { page, fetch } = setup(partial(first, "bytes 0-3/6"), partial(last));
    expect(await bytes(await page())).toEqual([...first, ...last]);
    expect(fetch).toHaveBeenCalledTimes(2);
  });

  it("accepts the last partial chunk when the range total is initially unknown", async () => {
    const { page } = setup(partial(first, "bytes 0-3/*"), partial(last, "bytes 4-5/6"));
    expect(await bytes(await page())).toEqual([...first, ...last]);
  });

  it("rejects a disguised error in a later chunk", async () => {
    const { page } = setup(partial(first), response('{"error":"expired"}', 206));
    await expect(page()).rejects.toMatchObject({ code: "ASR_PAGE_AUDIO_FETCH_FAILED" });
  });

  it("rejects a partial body advertised as a complete direct download", async () => {
    const { direct } = setup(response(first, 200, { "content-range": "bytes 0-3/8" }));
    await expect(direct()).rejects.toMatchObject({ code: "ASR_AUDIO_FETCH_FAILED" });
  });

  it("preserves bytes across an MP4 header and a short final chunk without an exposed range", async () => {
    const header = [0, 0, 0, 24, 102, 116, 121, 112, 105, 115, 111, 109];
    const { page } = setup(
      partial(header.slice(0, 4)), partial(header.slice(4, 8)), partial(header.slice(8)), partial(last)
    );
    expect(await bytes(await page())).toEqual([...header, ...last]);
  });

  it("accepts a complete 200 response on the first range request only", async () => {
    const { page, fetch } = setup(response([...first, ...last]));
    expect(await bytes(await page())).toEqual([...first, ...last]);
    expect(fetch).toHaveBeenCalledOnce();
  });

  it("preserves short final chunks when CORS hides Content-Range", async () => {
    const { page } = setup(partial(first), partial(last));
    expect(await bytes(await page())).toEqual([...first, ...last]);
  });

  it("accepts 416 at the exact end of a full chunk with an unknown total", async () => {
    const { page } = setup(partial(first), response(null, 416, { "content-range": "bytes */4" }));
    expect(await bytes(await page())).toEqual(first);
  });

  it("accepts 416 with a hidden total after a full chunk", async () => {
    const { page } = setup(partial(first), response(null, 416));
    expect(await bytes(await page())).toEqual(first);
  });

  it.each([
    ["initial 416", () => [response(null, 416)]],
    ["premature 416", () => [partial(first, "bytes 0-3/8"), response(null, 416)]],
    ["wrong 416 total", () => [partial(first), response(null, 416, { "content-range": "bytes */8" })]],
    ["empty final chunk", () => [partial(first), partial([])]],
    ["repeated 200 after a partial response", () => [partial(first), response([...first, ...last])]],
    ["repeated offset", () => [partial(first), partial(first, "bytes 0-3/8")]],
    ["skipped offset", () => [partial(first), partial(last, "bytes 5-6/7")]],
    ["inconsistent total", () => [partial(first, "bytes 0-3/8"), partial(last, "bytes 4-5/6")]],
    ["truncated chunk", () => [partial(last, "bytes 0-3/6")]],
    ["invalid range", () => [partial(first, "bytes 0-3/3")]],
    ["oversized range", () => [partial([...first, ...last])]],
    ["malformed range", () => [partial(first, "not a range")]]
  ])("rejects %s instead of returning a partial audio file", async (_, makeResponses) => {
    await expect(setup(...makeResponses()).page()).rejects.toMatchObject({ code: expect.stringMatching(/^ASR_PAGE_AUDIO_/) });
  });

  for (const path of ["direct", "page"]) {
    it.each([
      ["empty response", () => response([])],
      ["truncated body", () => response(last, 200, { "content-length": "8" })],
      ["HTML", () => response("error", 200, { "content-type": "text/html; charset=utf-8" })],
      ["JSON", () => response("error", 200, { "content-type": "application/problem+json" })],
      ["disguised HTML", () => response("  <!DOCTYPE html><html>expired</html>")],
      ["disguised JSON", () => response('{"code":-403,"message":"expired"}')]
    ])("rejects %s on " + path, async (_, makeResponse) => {
      await expect(setup(makeResponse())[path]()).rejects.toMatchObject({ code: expect.stringMatching(/^ASR_/) });
    });

    it("accepts a valid binary payload with an unknown MIME type on " + path, async () => {
      const { [path]: download } = setup(response(first, 200, { "content-type": "application/octet-stream" }));
      expect(await bytes(await download())).toEqual(first);
    });

    it("allows a decoded body with an encoded content length on " + path, async () => {
      const { [path]: download } = setup(response(first, 200, { "content-encoding": "gzip", "content-length": "12" }));
      expect(await bytes(await download())).toEqual(first);
    });
  }

  it("rejects an unsolicited partial file on the direct path", async () => {
    await expect(setup(partial(first, "bytes 0-3/6")).direct()).rejects.toMatchObject({ code: "ASR_AUDIO_FETCH_FAILED" });
  });

  it("accepts a full 206 response on the direct path", async () => {
    expect(await bytes(await setup(partial(first, "bytes 0-3/4")).direct())).toEqual(first);
  });

  it("rejects an incomplete transfer at the page chunk limit", async () => {
    await expect(setup(...Array.from({ length: 4 }, () => partial(first))).page()).rejects.toMatchObject({ code: "ASR_PAGE_AUDIO_TOO_MANY_CHUNKS" });
  });
});
