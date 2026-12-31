import { afterEach, expect, it, vi } from "vitest";
import { callAI, callAIStream, customSessionSettings, normalizeCustomHeaders } from "../utils/providerAdapter.js";

const config = {
  provider: "custom", model: "custom-test", apiKey: "test", customBaseUrl: "https://example.org/v1",
  customHeadersOrigin: "https://example.org",
  customHeaders: [{ name: "x-opencode-session", value: "{{sessionId}}" }, { name: "X-Title", value: "Bilitato" }]
};
const messages = [{ role: "user", content: "test" }];
afterEach(() => vi.unstubAllGlobals());

it("keeps the context overflow signal without exposing echoed custom headers", async () => {
  vi.stubGlobal("fetch", vi.fn(async () => Response.json({
    error: { code: "context_length_exceeded", message: "echoed private-value" }
  }, { status: 400 })));
  for (const fn of [callAI, callAIStream]) {
    await expect(fn("custom", customSessionSettings(config), messages, undefined, vi.fn()))
      .rejects.toThrow(/^API Error 400: context_length_exceeded$/);
  }
});

it("keeps the session across chat turns, streams and retries, and rotates on a new session or origin", async () => {
  const fetch = vi.fn(async (_, init) => JSON.parse(init.body).stream
    ? new Response('data: {"choices":[{"delta":{"content":"ok"}}]}\n\ndata: [DONE]\n\n', { headers: { "Content-Type": "text/event-stream" } })
    : Response.json({ choices: [{ message: { content: "ok" } }] }));
  vi.stubGlobal("fetch", fetch);
  const first = customSessionSettings(config);
  const next = customSessionSettings(config, first.customSession);
  await callAI("custom", first, messages);
  await callAIStream("custom", next, messages, undefined, vi.fn());
  await callAI("custom", first, messages);
  for (const [, init] of fetch.mock.calls) {
    expect(init.headers).toMatchObject({ "x-opencode-session": first.customSession.id, "X-Title": "Bilitato", Authorization: "Bearer test" });
    expect(init.redirect).toBe("error");
    expect(init.body).not.toContain("x-opencode-session");
  }
  expect(first.customSession.id).toMatch(/^[0-9a-f-]{36}$/);
  expect(customSessionSettings(config).customSession.id).not.toBe(first.customSession.id);
  expect(customSessionSettings({ ...config, customBaseUrl: "https://other.org" }, first.customSession).customSession.id).not.toBe(first.customSession.id);
});

it("does not send saved headers to another origin or a built-in provider", async () => {
  const fetch = vi.fn(async () => Response.json({ choices: [{ message: { content: "ok" } }] }));
  vi.stubGlobal("fetch", fetch);
  await expect(callAI("custom", { ...config, customBaseUrl: "https://example.org:8443" }, messages)).rejects.toThrow(/不匹配/);
  expect(fetch).not.toHaveBeenCalled();
  await callAI("openai", { ...config, provider: "openai", model: "gpt-4o-mini" }, messages);
  expect(fetch.mock.calls[0][1].headers).not.toHaveProperty("x-opencode-session");
});

it("supports Claude without exposing echoed values in diagnostics", async () => {
  const fetch = vi.fn(async () => Response.json({ content: [{ text: "ok" }], echo: "private-value" }));
  vi.stubGlobal("fetch", fetch);
  const settings = { ...config, customProtocol: "claude", customHeaders: [{ name: "X-Route", value: "private-value" }] };
  const result = await callAI("custom", settings, messages);
  expect(fetch.mock.calls[0][1].headers).toMatchObject({ "X-Route": "private-value", "x-api-key": "test" });
  expect(JSON.stringify(result.responseMeta)).not.toContain("private-value");
  fetch.mockResolvedValueOnce(new Response("private-value", { status: 400 }));
  await expect(callAI("custom", settings, messages)).rejects.toThrow(/^API Error 400: 自定义接口请求失败$/);
});

it("rejects reserved, malformed and duplicate headers without echoing their contents", () => {
  for (const name of ["Authorization", "host", "COOKIE", "Content-Length", "User-Agent", "x-api-key", "Sec-Test", "Proxy-Test", "__proto__", "x bad", ""]) {
    expect(() => normalizeCustomHeaders([{ name, value: "test" }])).toThrow(/名称/);
  }
  expect(() => normalizeCustomHeaders([{ name: "X-a", value: "a\r\nX-b: b" }])).toThrow(/值/);
  expect(() => normalizeCustomHeaders([{ name: "x-a", value: "a" }, { name: "X-A", value: "b" }])).toThrow(/重复/);
});
