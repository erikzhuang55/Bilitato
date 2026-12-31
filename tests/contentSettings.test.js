import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import "../content/contentSettings.js";
import { PROVIDERS } from "../utils/providerAdapter.js";

const settings = globalThis.BilitatoContentSettings;

describe("summary format controls", () => {
  it("defaults to classic and leaves custom prompts outside the selector", () => {
    expect(settings.summaryFormat({ guided: { format: "unknown" } })).toBe("classic");
    expect(settings.renderSummaryFormats({ mode: "custom" })).toBe("");
  });

  it("reports the selected format without transmitting prompt or summary text", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true, cache: { summary: "secret output" } });
    vi.stubGlobal("chrome", { runtime: { sendMessage } });
    try {
      const state = { tabId: 1, settings: { promptSettings: { guided: { detail: "brief" }, custom: { summary: "secret input" } } } };
      const button = { dataset: { format: "qa" }, getAttribute: () => "false", closest: () => null };
      await settings.chooseSummaryFormat(state, "sidepanel", button, { bvid: "BV1" });
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage.mock.calls[1][0]).toMatchObject({
        action: "REPORT_USAGE_EVENT", payload: { eventName: "summary_format_selected", metadata: {
          surface: "sidepanel", entry: "summary", previous_format: "classic", summary_format: "qa",
          cache_hit: true, summary_detail: "brief"
        } }
      });
      expect(JSON.stringify(sendMessage.mock.calls)).not.toContain("secret");
    } finally {
      vi.unstubAllGlobals();
    }
  });
});

describe("ModelScope connection test", () => {
  const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
  const helper = source.match(/async function testModelScopeConnection\([\s\S]*?\n\}/)[0];
  const probe = fetch => Function("fetch", "PROVIDERS", `${helper}; return testModelScopeConnection;`)(fetch, PROVIDERS);

  it("uses the entered token and selected model once at the fixed endpoint", async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ choices: [{ message: { content: "OK" } }] }));
    expect(await probe(fetch)(" token ", "test-model")).toContain("测试通过");
    expect(fetch).toHaveBeenCalledTimes(1);
    const [url, options] = fetch.mock.calls[0];
    expect(url.href).toBe("https://api-inference.modelscope.cn/v1/chat/completions");
    expect(options.headers.Authorization).toBe("Bearer token");
    expect(options.redirect).toBe("error");
    expect(JSON.parse(options.body)).toMatchObject({ model: "test-model", max_tokens: 8, stream: false });
  });

  it("rejects incomplete or malformed input without sending a request", async () => {
    const fetch = vi.fn();
    expect(await probe(fetch)("bad key", "test-model")).toContain("请检查");
    expect(await probe(fetch)("token", "")).toContain("请先选择");
    expect(fetch).not.toHaveBeenCalled();
  });

  it.each([
    [401, "Unauthorized", "密钥验证失败"],
    [403, "Please bind your Alibaba Cloud account before use", "绑定阿里云"],
    [403, "For account security, please complete your profile", "完善资料"],
    [403, "Please verify your email", "验证邮箱"],
    [403, "Please make sure your associated Aliyun account is real-name verified", "实名认证"],
    [403, "Model is private", "没有调用权限"],
    [402, "Insufficient balance", "额度不足"],
    [429, "Too many requests", "请求过于频繁"],
    [404, "Model not found", "模型 ID"],
    [500, "Server error", "暂时无法响应"],
    [200, "Unexpected response", "返回异常"]
  ])("maps HTTP %i and %s to a safe, actionable result", async (status, message, expected) => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ error: { message: message + " token" } }, { status }));
    const result = await probe(fetch)("token", "test-model");
    expect(result).toContain(expected);
    expect(result).not.toContain("token");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  it.each([["TimeoutError", "连接超时"], ["TypeError", "检查网络"]])("handles %s without leaking raw errors", async (name, expected) => {
    const fetch = vi.fn().mockRejectedValue(Object.assign(new Error("token"), { name }));
    expect(await probe(fetch)("token", "test-model")).toContain(expected);
  });
});

describe("contentSettings", () => {
  it("exposes default prompt settings", () => {
    expect(settings.DEFAULT_PROMPT_SETTINGS.mode).toBe("guided");
    expect(settings.TASK_PROMPTS_DEFAULT.summary).toContain("总结视频核心内容");
    expect(settings.TASK_PROMPTS_DEFAULT.segments).toContain("广告识别规则");
    expect(settings.TASK_PROMPTS_DEFAULT.rumors).toContain("值得核查");
  });

  it("normalizes invalid guided settings", () => {
    expect(settings.normalizePromptSettingsState({
      mode: "invalid",
      guided: { tone: "weird", detail: "too-much" }
    })).toMatchObject({
      mode: "guided",
      guided: { tone: "balanced", detail: "normal" }
    });
  });

  it("keeps custom prompts when custom mode is selected", () => {
    const result = settings.normalizePromptSettingsState({
      mode: "custom",
      guided: { tone: "casual", detail: "brief", format: "qa" },
      custom: {
        summary: "自定义总结",
        segments: "自定义分段",
        rumors: "自定义验真"
      }
    });

    expect(result).toEqual({
      mode: "custom",
      guided: { tone: "casual", detail: "brief", format: "qa" },
      custom: {
        summary: "自定义总结",
        segments: "自定义分段",
        rumors: "自定义验真"
      }
    });
  });
});
