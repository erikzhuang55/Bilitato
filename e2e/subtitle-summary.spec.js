import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, expect, test as base } from "@playwright/test";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const extensionPath = resolve(`dist/bilitato-chrome-v${manifest.version}`);
const videoUrl = "https://www.bilibili.com/video/BV1a23456789";
const videoPage = await readFile(new URL("./fixtures/bilibili.html", import.meta.url), "utf8");
const subtitles = {
  1: "第一集讲的是苹果果园，苹果树在春天开花。",
  2: "第二集讲的是天文望远镜，用来观测月球。"
};
const summaries = { 1: "苹果果园测试总结", 2: "天文望远镜测试总结" };

const test = base.extend({
  browserContext: async ({}, use) => {
    const context = await chromium.launchPersistentContext("", {
      channel: "chromium",
      args: [
        `--disable-extensions-except=${extensionPath}`,
        `--load-extension=${extensionPath}`,
        "--no-proxy-server",
        "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE localhost"
      ]
    });
    try {
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 10000 });
      await expect.poll(() => worker.evaluate(async () => {
        const { settings } = await chrome.storage.local.get("settings");
        return Boolean(settings?.provider);
      })).toBe(true);
      await worker.evaluate((version) => chrome.storage.local.set({
        bilitato_last_seen_version: version,
        settings: {
          provider: "openai", model: "gpt-4o-mini", apiKey: "e2e-placeholder",
          pluginDisplayMode: "expanded", setupGuideAutoShown: true, summaryModeNoticeSeen: true,
          disableCloudCacheRead: true, sentryEnabled: false
        }
      }), manifest.version);
      await use(context);
    } finally {
      await context.close();
    }
  }
});

async function openVideo(context, { beforeSubtitle } = {}) {
  const prompts = [];
  await context.route(/^https?:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "www.bilibili.com" && url.pathname === new URL(videoUrl).pathname) {
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: videoPage });
    }
    const subtitlePart = /^\/bfs\/ai_subtitle\/part-([12])\.json$/.exec(url.pathname)?.[1];
    if (url.hostname === "www.bilibili.com" && subtitlePart) {
      await beforeSubtitle?.(Number(subtitlePart));
      return route.fulfill({ json: { body: [{ from: 0, to: 5, content: subtitles[subtitlePart] }] } });
    }
    if (url.hostname === "api.openai.com" && url.pathname === "/v1/chat/completions") {
      const request = route.request().postDataJSON();
      const prompt = JSON.stringify(request.messages).normalize("NFKC");
      if (request.stream) prompts.push(prompt);
      const part = Object.keys(subtitles).find((key) => prompt.includes(subtitles[key].normalize("NFKC")));
      if (!part) return route.fulfill({ status: 400, json: { error: { message: "Expected fixture subtitles" } } });
      if (!request.stream) {
        const segments = JSON.stringify([{ start: 0, end: 5, label: "测试章节" }]);
        return route.fulfill({ json: { choices: [{ message: { content: segments }, finish_reason: "stop" }] } });
      }
      const chunk = JSON.stringify({ choices: [{ delta: { content: summaries[part] }, finish_reason: null }] });
      return route.fulfill({ contentType: "text/event-stream", body: `data: ${chunk}\n\ndata: [DONE]\n\n` });
    }
    return route.abort();
  });

  const page = await context.newPage();
  await page.goto(videoUrl);
  const panel = page.locator("#__bili_ai_plugin_root__");
  await expect(panel.getByRole("button", { name: "字幕", exact: true })).toBeVisible({ timeout: 12000 });
  return { page, panel, prompts };
}

async function readSubtitle(panel, part) {
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await expect(panel.getByText(subtitles[part], { exact: true })).toBeVisible({ timeout: 12000 });
}

async function requestSummary(panel) {
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await panel.getByRole("button", { name: "生成 AI 总结", exact: true }).click();
}

test("shows an embedded summary using the subtitles the viewer just read (feedback 3eb5739e)", async ({ browserContext }) => {
  const { panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await requestSummary(panel);

  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[2].normalize("NFKC"));
});

test("shows loading while official subtitles are in flight and enables summary when they arrive", async ({ browserContext }) => {
  const response = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const { panel } = await openVideo(browserContext, { beforeSubtitle: () => {
    requested.resolve();
    return response.promise;
  } });
  try {
    await requested.promise;
    await panel.getByRole("button", { name: "字幕", exact: true }).click();
    await expect(panel.getByText(/正在读取字幕/).first()).toBeVisible();
    await expect(panel.getByText("暂无字幕", { exact: true })).toHaveCount(0);
  } finally {
    response.resolve();
  }
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.getByRole("button", { name: "生成 AI 总结", exact: true })).toBeEnabled();
});

test("uses the new part's subtitles after a previous subtitle response arrives late (feedback 769b1b95)", async ({ browserContext }) => {
  const oldResponse = Promise.withResolvers();
  const requested = Promise.withResolvers();
  const { page, panel, prompts } = await openVideo(browserContext, { beforeSubtitle: (part) => {
    if (part !== 1) return;
    requested.resolve();
    return oldResponse.promise;
  } });
  try {
    await requested.promise;
    await page.getByRole("button", { name: "切到第 2 P" }).click();
    await expect(page).toHaveURL(/\?p=2$/);
  } finally {
    oldResponse.resolve();
  }
  await readSubtitle(panel, 2);
  await expect(panel.getByText(subtitles[1], { exact: true })).toHaveCount(0);
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[2]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(subtitles[2].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[1].normalize("NFKC"));
});

test("exits chat loading and retries the original question after the background port disconnects", async ({ browserContext }) => {
  const question = "帮我翻译成英文稿";
  const { panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(() => {
    function disconnectFirstChat(port) {
      if (port.name !== "chat-stream") return;
      chrome.runtime.onConnect.removeListener(disconnectFirstChat);
      port.onMessage.addListener((message) => {
        if (message.action === "RUN_CHAT_STREAM") port.disconnect();
      });
    }
    chrome.runtime.onConnect.addListener(disconnectFirstChat);
  });

  await panel.getByRole("button", { name: "聊天", exact: true }).click();
  await panel.getByRole("button", { name: question, exact: true }).click();

  await expect(panel.getByText("聊天连接已断开", { exact: true })).toBeVisible();
  await expect(panel.locator(".chat-loading-only")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  await expect.poll(() => prompts.filter((prompt) => prompt.includes(question)).length).toBe(1);
  await panel.getByRole("button", { name: "重试", exact: true }).click();
  await expect.poll(() => prompts.filter((prompt) => prompt.includes(question)).length).toBe(2);
  await expect(panel.locator(".chat-item.assistant").last()).toHaveText(summaries[1]);
  await expect(panel.getByRole("button", { name: "停止", exact: true })).toHaveCount(0);
  expect(prompts.at(-1)).toContain(question);
});
