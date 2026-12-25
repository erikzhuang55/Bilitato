import { describe, expect, it } from "vitest";
import {
  customAsrEndpoint,
  requestCustomAsr,
  DEFAULT_GROQ_BASE_URL,
  buildAsrEndpoint,
  ensureHttpsUrlPrefix,
  normalizeAsrBaseUrl
} from "../utils/asrEndpoints.js";

describe("ASR endpoints", () => {
  it.each(["", "http://example.com/v1", "https://u:p@example.org", "https://example.org?token=x", "https://example.org/v1/audio/transcriptions"])("rejects unsafe or ambiguous ASR URL %s", url => {
    expect(() => customAsrEndpoint(url)).toThrow();
  });

  it("submits a real multipart request to an independent local ASR with and without a key", async () => {
    const { createServer } = await import("node:http");
    const received = [];
    const server = createServer(async (req, res) => {
      const form = await new Response(req, { headers: req.headers }).formData();
      received.push([req.url, req.headers.authorization, form.get("model"), form.get("response_format"), await form.get("file").text()]);
      res.end(JSON.stringify({ text: "测试字幕" }));
    });
    await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
    try {
      const base = `http://127.0.0.1:${server.address().port}/v1/`;
      for (const key of ["", "local-test"]) {
        const result = await requestCustomAsr(new File(["audio"], "a.mp3"), key, "my-asr", base);
        expect(result.data.text).toBe("测试字幕");
      }
      expect(received).toEqual([undefined, "Bearer local-test"].map(auth =>
        ["/v1/audio/transcriptions", auth, "my-asr", "json", "audio"]));
    } finally {
      server.close();
    }
  });

  it("uses the official Groq base URL by default", () => {
    expect(normalizeAsrBaseUrl("", DEFAULT_GROQ_BASE_URL)).toBe(DEFAULT_GROQ_BASE_URL);
    expect(buildAsrEndpoint("", "models", DEFAULT_GROQ_BASE_URL))
      .toBe("https://api.groq.com/openai/v1/models");
  });

  it("routes Groq requests through a configured HTTPS base URL", () => {
    const baseUrl = normalizeAsrBaseUrl("https://groq.example.workers.dev/openai/v1/", DEFAULT_GROQ_BASE_URL);
    expect(baseUrl).toBe("https://groq.example.workers.dev/openai/v1");
    expect(buildAsrEndpoint(baseUrl, "/audio/transcriptions", DEFAULT_GROQ_BASE_URL))
      .toBe("https://groq.example.workers.dev/openai/v1/audio/transcriptions");
  });

  it("adds https:// when the user enters a host without a protocol", () => {
    expect(ensureHttpsUrlPrefix("api.example.com/v1")).toBe("https://api.example.com/v1");
    expect(normalizeAsrBaseUrl("api.example.com/v1/", "")).toBe("https://api.example.com/v1");
  });

  it("rejects unsafe or endpoint-level values", () => {
    expect(() => normalizeAsrBaseUrl("http://proxy.example.com/v1", DEFAULT_GROQ_BASE_URL)).toThrow("https://");
    expect(() => normalizeAsrBaseUrl("https://proxy.example.com/v1?token=x", DEFAULT_GROQ_BASE_URL)).toThrow("参数");
    expect(() => normalizeAsrBaseUrl("https://proxy.example.com/v1/audio/transcriptions", DEFAULT_GROQ_BASE_URL)).toThrow("基础地址");
  });
});
