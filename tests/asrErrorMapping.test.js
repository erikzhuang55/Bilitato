import { readFileSync } from "node:fs";
import { afterEach, describe, expect, it, vi } from "vitest";
import { requestAsrResponse, serializeAppError } from "../utils/appError.js";
import { createSentryEvent } from "../utils/sentryReporter.js";
import "../content/contentUtils.js";
import "../content/contentErrorMessages.js";

const { mapAsrErrorToView: view, renderErrorPanel } = globalThis.BilitatoContentErrorMessages;
const fallback = view({ code: "UNKNOWN" }).title;

describe("ASR error mapping", () => {
  afterEach(() => vi.unstubAllGlobals());

  it.each([
    ["ASR_CHUNK_TRANSCRIBE_FAILED", "Groq 转录失败（429）：Rate limit reached on seconds of audio per hour", "本小时音频额度"],
    ["ASR_CHUNK_TRANSCRIBE_FAILED", "小米 MiMo 转录失败（402）：Insufficient account balance", "余额或额度不足"],
    ["ASR_SILICONFLOW_FAILED", '硅基流动转录失败（401）：{"message":"Token is invalid."}', "API Key"],
    ["ASR_FAILED", "Failed to fetch", "连接Groq失败"],
    ["ASR_PAGE_AUDIO_FETCH_FAILED", "Failed to fetch", "无法获取 B 站"],
    ["ASR_PAGE_AUDIO_FETCH_FAILED", "页面分块下载超时", "下载超时"],
    ["20", "BodyStreamBuffer was aborted", "传输中断"],
    ["ASR_FAILED", "转录返回为空，未生成可用字幕", "未识别到有效语音"],
    ["ASR_CHUNK_TRANSCRIBE_EMPTY", "返回了空分片", "部分音频"],
    ["HTTP_401", "", "API Key"],
    ["ASR_GROQ_ACCESS_BLOCKED", "", "拒绝了当前网络"]
  ])("recognizes %s %s", (code, message, title) => {
    const result = view({ code, message });
    expect(result.title).toContain(title);
    for (const action of ["transcription-start", "transcribe"]) {
      const html = renderErrorPanel(result, action);
      expect(html).toContain(result.title);
      expect(html).not.toMatch(/Token is invalid|Failed to fetch|Rate limit reached|BodyStreamBuffer/);
    }
  });

  it("covers every concrete ASR code in runtime sources", () => {
    const codes = new Set();
    for (const file of ["background.js", "offscreen.js", "content.js", "utils/appError.js", "utils/asrTranscription.js", "utils/asrChunking.js"]) {
      const source = readFileSync(file, "utf8");
      for (const [, code] of source.matchAll(/["'](ASR_[A-Z0-9_]+)["']/g)) codes.add(code);
    }
    for (const code of ["ASR_FAILED", "ASR_SUMMARY_PAGE_DIAGNOSTIC"]) codes.delete(code);
    expect(codes.size).toBeGreaterThan(25);
    expect([...codes].filter(code => !view({ code })?.title || view({ code }).title === fallback)).toEqual([]);
  });

  it("keeps download errors separate from auth failures and suppresses cancellations", () => {
    expect(view({ code: "ASR_PAGE_AUDIO_FETCH_FAILED", status: 403 }).title).toContain("B 站");
    expect(view({ code: "ABORTED" })).toBeNull();
    expect(view({ code: "ASR_FAILED" }).title).toBe(fallback);
    expect(view({ code: "UNKNOWN", message: "private detail" }).message).not.toContain("private detail");
  });

  it.each([
    ["groq", 429, "seconds of audio per hour", "ASR_GROQ_AUDIO_QUOTA", "本小时音频额度"],
    ["groq", 429, "rate limit", "ASR_RATE_LIMIT", "限制"],
    ["mimo", 429, "credit_balance_exhausted", "HTTP_429_CREDIT_EXHAUSTED", "余额或额度不足"],
    ["siliconflow", 400, '{"code":20012}', "ASR_SILICONFLOW_MODEL_UNAVAILABLE", "模型不可用"],
    ["siliconflow", 401, "Token is invalid", "HTTP_401", "硅基流动 API Key"],
    ["mimo", 402, "Insufficient account balance", "HTTP_402_INSUFFICIENT_BALANCE", "小米 MiMo余额"],
    ["mimo", 503, "", "ASR_PROVIDER_FAILED", "暂时不可用"],
    ["groq", 429, "queue_exceeded", "HTTP_429_QUEUE_EXCEEDED", "队列已满"]
  ])("serializes %s HTTP %i %s", async (provider, status, detail, code, title) => {
    vi.stubGlobal("fetch", async () => new Response(status === 400 ? detail : detail + " private detail", { status, headers: { "retry-after": "7" } }));
    const error = await requestAsrResponse("mock", {}, { provider }).catch(serializeAppError);
    expect(error).toMatchObject({ code, status });
    expect(error.message).not.toContain("private detail");
    expect(view(error, provider).title).toContain(title);
    if (code.startsWith("ASR_") && status === 429) {
      expect(view(error, provider)).toMatchObject({ actionDisabled: true, actionText: "请等待 7 秒" });
    }
  });

  it.each(["awaiting_headers", "response_body"])("diagnoses SiliconFlow timeout during %s", async (phase) => {
    vi.useFakeTimers();
    try {
      const body = new FormData();
      body.append("file", new Blob(["private audio"]), "private-name.wav");
      vi.stubGlobal("fetch", async (_, { signal }) => {
        const stall = () => new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
        if (phase === "awaiting_headers") return stall();
        await new Promise(resolve => setTimeout(resolve, 250));
        return { ok: true, status: 200, json: stall };
      });
      const pending = requestAsrResponse("mock", { body }, {
        provider: "siliconflow", chunkIndex: 2, chunkCount: 3
      }).catch(error => error);
      await vi.advanceTimersByTimeAsync(120000);
      const error = await pending;
      expect(error.code).toBe("ASR_REQUEST_TIMEOUT");
      const event = createSentryEvent(error, { provider: "siliconflow", ...JSON.parse(JSON.stringify(error.asrTiming)) });
      expect(event.tags.timeout_phase).toBe(phase);
      expect(event.extra).toMatchObject({
        audio_bytes: 13, chunk_index: 2, chunk_count: 3, timeout_ms: 120000, provider_request_ms: 120000
      });
      expect(event.extra.response_headers_ms).toBe(phase === "response_body" ? 250 : undefined);
      expect(JSON.stringify(event)).not.toContain("private");
    } finally {
      vi.useRealTimers();
    }
  });

  it.each([408, 504])("identifies SiliconFlow HTTP %i separately from local timeout", async (status) => {
    vi.stubGlobal("fetch", async () => new Response("", { status }));
    await expect(requestAsrResponse("mock", {}, { provider: "siliconflow" })).rejects.toMatchObject({
      code: "ASR_REQUEST_TIMEOUT", asrTiming: { timeout_phase: "provider_http", response_status: status }
    });
  });

  it("distinguishes cancellation, interrupted streams, invalid responses and network failures", async () => {
    const mock = vi.fn().mockRejectedValueOnce(new DOMException("aborted", "AbortError"))
      .mockResolvedValueOnce(new Response("<html>")).mockRejectedValueOnce(new TypeError("Failed to fetch"));
    vi.stubGlobal("fetch", mock);
    await expect(requestAsrResponse("mock", {}, { signal: AbortSignal.abort() })).rejects.toMatchObject({ code: "ABORTED" });
    for (const code of ["ASR_STREAM_INTERRUPTED", "ASR_PROVIDER_INVALID_RESPONSE", "ASR_PROVIDER_NETWORK_ERROR"]) {
      await expect(requestAsrResponse("mock", {})).rejects.toMatchObject({ code });
    }
  });
});
