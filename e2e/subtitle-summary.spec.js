import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium, expect, test as base } from "@playwright/test";

const manifest = JSON.parse(await readFile(new URL("../manifest.json", import.meta.url), "utf8"));
const extensionPath = resolve(`dist/bilitato-chrome-v${manifest.version}`);
const videoUrl = "https://www.bilibili.com/video/BV1a23456789";
const watchLaterUrl = "https://www.bilibili.com/list/watchlater/?bvid=BV1a23456789";
const videoPage = await readFile(new URL("./fixtures/bilibili.html", import.meta.url), "utf8");
const subtitles = {
  1: "第一集讲的是苹果果园，苹果树在春天开花。",
  2: "第二集讲的是天文望远镜，用来观测月球。",
  3: "第三集讲的是珊瑚礁和热带海洋生态。"
};
const summaries = { 1: "苹果果园测试总结", 2: "天文望远镜测试总结", 3: "珊瑚礁测试总结" };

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
      const worker = context.serviceWorkers()[0] ?? await context.waitForEvent("serviceworker", { timeout: 20000 });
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

async function openVideo(context, { beforeSubtitle, beforeGeneration, summaryText, part = 1, partTwoMenuDelay = 0, watchLater = false, configureRoutes } = {}) {
  const prompts = [];
  const generationRequests = [];
  const targetUrl = new URL(watchLater ? watchLaterUrl : videoUrl);
  if (part !== 1) targetUrl.searchParams.set("p", String(part));
  if (partTwoMenuDelay) targetUrl.searchParams.set("partTwoMenuDelay", String(partTwoMenuDelay));
  const pageHtml = watchLater
    ? videoPage.replace('<aside class="right-container" style="width:420px"><div class="right-container-inner"></div></aside>',
      '<aside class="playlist-container--right" style="width:420px"><div class="up-panel-container">UP 主</div><div class="action-list-container">稍后再看</div></aside>')
    : videoPage;
  await context.route(/^https?:\/\//, async (route) => {
    const url = new URL(route.request().url());
    if (url.hostname === "www.bilibili.com" && url.pathname === targetUrl.pathname) {
      return route.fulfill({ contentType: "text/html; charset=utf-8", body: pageHtml });
    }
    const subtitlePart = /^\/bfs\/ai_subtitle\/part-([123])\.json$/.exec(url.pathname)?.[1];
    if (url.hostname === "www.bilibili.com" && subtitlePart) {
      const response = await beforeSubtitle?.(Number(subtitlePart));
      if (response === "abort") return route.abort();
      return route.fulfill(response ?? { json: { body: [{ from: 0, to: 5, content: subtitles[subtitlePart] }] } });
    }
    if (url.hostname === "api.openai.com" && url.pathname === "/v1/chat/completions") {
      const request = route.request().postDataJSON();
      const prompt = JSON.stringify(request.messages).normalize("NFKC");
      const isSegments = prompt.includes("只输出 JSON 数组");
      generationRequests.push(isSegments ? "segments" : "summary");
      if (request.stream) prompts.push(prompt);
      if (request.stream) await beforeGeneration?.();
      const part = Object.keys(subtitles).find((key) => prompt.includes(subtitles[key].normalize("NFKC")));
      if (!part) return route.fulfill({ status: 400, json: { error: { message: "Expected fixture subtitles" } } });
      const output = typeof summaryText === "function" ? summaryText(prompt) : summaryText;
      if (!request.stream) {
        const segments = JSON.stringify([{ start: 0, end: 5, label: "测试章节" }]);
        return route.fulfill({ json: { choices: [{ message: { content: isSegments ? segments : output ?? summaries[part] }, finish_reason: "stop" }] } });
      }
      const chunk = JSON.stringify({ choices: [{ delta: { content: output ?? summaries[part] }, finish_reason: null }] });
      return route.fulfill({ contentType: "text/event-stream", body: `data: ${chunk}\n\ndata: [DONE]\n\n` });
    }
    return route.abort();
  });

  await configureRoutes?.();
  const page = await context.newPage();
  await page.goto(targetUrl.href);
  const panel = page.locator("#__bili_ai_plugin_root__");
  await expect(panel.getByRole("button", { name: "字幕", exact: true })).toBeVisible({ timeout: 12000 });
  return { page, panel, prompts, generationRequests };
}

async function loadSilentMedia(page) {
  await page.evaluate(async () => {
    const video = document.querySelector("video");
    const samples = 12 * 8000;
    const wav = new Uint8Array(44 + samples).fill(128, 44);
    const header = new DataView(wav.buffer);
    const encoder = new TextEncoder();
    wav.set(encoder.encode("RIFF"), 0);
    header.setUint32(4, wav.length - 8, true);
    wav.set(encoder.encode("WAVEfmt "), 8);
    header.setUint32(16, 16, true);
    header.setUint16(20, 1, true);
    header.setUint16(22, 1, true);
    header.setUint32(24, 8000, true);
    header.setUint32(28, 8000, true);
    header.setUint16(32, 1, true);
    header.setUint16(34, 8, true);
    wav.set(encoder.encode("data"), 36);
    header.setUint32(40, samples, true);
    const metadata = new Promise((resolve) => video.addEventListener("loadedmetadata", resolve, { once: true }));
    video.src = URL.createObjectURL(new Blob([wav], { type: "audio/wav" }));
    await metadata;
  });
}

async function readSubtitle(panel, part) {
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await expect(panel.getByText(subtitles[part], { exact: true })).toBeVisible({ timeout: 12000 });
}

async function requestSummary(panel) {
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await panel.getByRole("button", { name: "生成总结和分段", exact: true }).click();
}

test("mounts BiliTato in the watch-later playback sidebar and summarizes the current video", async ({ browserContext }) => {
  const { page, panel, prompts } = await openVideo(browserContext, { watchLater: true });
  await expect(page.locator(".playlist-container--right > #__bili_ai_plugin_root__")).toBeVisible();
  await readSubtitle(panel, 1);
  await requestSummary(panel);

  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
});

test("summary citations link the original lines in both panels and ignore invalid references", async ({ browserContext }, testInfo) => {
  const { page, panel, prompts } = await openVideo(browserContext, {
    summaryText: "**花期**\n苹果树春天开花。〔#0〕〔#9999〕"
  });
  await readSubtitle(panel, 1);
  await requestSummary(panel);
  const checkPreview = async (root, tab, name) => {
    const citation = root.locator(".summary-result-text .summary-citation");
    await expect(citation).toHaveCount(1);
    await citation.hover();
    await expect(tab.locator(".summary-citation-preview")).toContainText(subtitles[1]);
    await tab.screenshot({ path: testInfo.outputPath(name + ".png") });
  };
  await checkPreview(panel, page, "embedded-citation");
  await page.locator("video").evaluate(video => { video.currentTime = 8; });
  await panel.locator(".summary-citation").click();
  await expect(page.locator("video")).toHaveJSProperty("currentTime", 0);
  expect(prompts[0]).toContain("#0 ");
  expect(prompts[0]).toContain("总结原文引用");
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  await checkPreview(side, side, "side-citation");
  await side.locator(".summary-citation-preview button").click();
  await expect(side.locator('.cc-row[data-index="0"]')).toContainText(subtitles[1]);
});

test("summary and chapter generation both receive the final line beyond 120000 characters", async ({ browserContext }) => {
  const requests = [];
  const end = "尾部独有信息：果园秋季收获";
  const { panel } = await openVideo(browserContext, {
    beforeSubtitle: () => ({ json: { body: [
      { from: 0, to: 1, content: subtitles[1] },
      ...Array.from({ length: 180 }, (_, i) => ({ from: i + 1, to: i + 2, content: "果树生长记录".repeat(120) + i })),
      { from: 181, to: 182, content: end }
    ] } }),
    configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions*", route => {
      requests.push(route.request().postDataJSON().messages.map(m => m.content).join("\n"));
      return route.fallback();
    })
  });
  await readSubtitle(panel, 1);
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  await expect.poll(() => requests.length).toBeGreaterThanOrEqual(2);
  for (const prompt of requests.slice(0, 2)) {
    expect(prompt.length).toBeGreaterThan(120000);
    expect(prompt.includes(end)).toBe(true);
  }
});

test("summary falls back only on explicit context overflow and keeps original citations", async ({ browserContext }) => {
  const requests = [];
  const { panel } = await openVideo(browserContext, {
    beforeSubtitle: () => ({ json: { body: [
      { from: 0, to: 5, content: subtitles[1] },
      { from: 5, to: 10, content: "果实秋季成熟之后再进行采摘。" }
    ] } }),
    configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions*", route => {
      const body = route.request().postDataJSON();
      const prompt = body.messages.map(m => m.content).join("\n");
      const lines = Array.from(prompt.matchAll(/^#(\d+) /gm), match => match[1]);
      const merging = prompt.includes("【各段笔记】");
      requests.push(merging ? "merge" : lines);
      if (merging) {
        expect(prompt).toContain("春天花开〔#0〕");
        expect(prompt).toContain("秋季采摘〔#1〕");
        return route.fulfill({ json: { choices: [{ message: { content: "苹果春季开花〔#0〕，秋季采收〔#1〕。" }, finish_reason: "stop" }] } });
      }
      if (lines.length === 2) return route.fulfill({ status: 400, json: {
        error: { code: "context_length_exceeded", message: "maximum context length exceeded" }
      } });
      const content = lines[0] === "0" ? "春天花开〔#0〕" : "秋季采摘〔#1〕";
      return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
    })
  });
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.locator(".summary-generation-dropdown").getByRole("button", { name: "仅生成总结", exact: true }).click();
  await expect(panel.locator(".summary-result-text")).toContainText("秋季采收", { timeout: 12000 });
  expect(requests).toEqual([["0", "1"], ["0"], ["1"], "merge"]);
  await expect(panel.locator(".summary-citation")).toHaveCount(2);
});

test("summary output limit is reported instead of saving a partial summary", async ({ browserContext }) => {
  const { panel } = await openVideo(browserContext, {
    configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions*", route =>
      route.fulfill({ json: { choices: [{ message: { content: "只写了一半的总结" }, finish_reason: "length" }] } }))
  });
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.locator(".summary-generation-dropdown").getByRole("button", { name: "仅生成总结", exact: true }).click();
  await expect(panel.getByText("总结输出被截断", { exact: true })).toBeVisible();
  await expect(panel.locator(".summary-result-text")).toHaveCount(0);
});

test("opening either language picker leaves the native player subtitle menu alone", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  // Let the initial silent subtitle capture finish restoring the player's controls.
  await expect.poll(() => page.evaluate(() =>
    document.getElementById("bili-stealth-css")?.textContent.includes("subtitle-menu") ?? false
  )).toBe(false);
  const trigger = page.locator(".bpx-player-ctrl-subtitle");
  await trigger.evaluate(button => {
    button.dataset.events = "";
    for (const type of ["mouseenter", "click"]) {
      button.addEventListener(type, () => { button.dataset.events += type; });
    }
  });
  await panel.getByRole("button", { name: "切换字幕语言" }).click();
  await expect(page.locator('#subtitle-language-menu [data-language-id="translate:en"]')).toBeVisible();
  await expect(trigger).toHaveAttribute("data-events", "", { timeout: 500 });
  await page.locator("#subtitle-language-menu").click({ position: { x: 1, y: 1 } });
  const side = await openSidePanel(browserContext, page);
  await side.getByRole("button", { name: "切换字幕语言" }).click();
  await expect(side.locator('#side-action-menu [data-language-id="translate:en"]')).toBeVisible();
  await expect(trigger).toHaveAttribute("data-events", "", { timeout: 500 });
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`translates cached cloud ASR subtitles and restores originals in ${surface}`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    const original = "这是云端转录的原文";
    const calls = [];
    const { page, panel } = await openVideo(browserContext, {
      configureRoutes: async () => {
        await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
          calls.push(route.request().postDataJSON().messages.at(-1).content);
          return route.fulfill({ json: { choices: [{ message: { content: '["Cloud translation"]' }, finish_reason: "stop" }] } });
        });
      }
    });
    await readSubtitle(panel, 1);
    await worker.evaluate((text) => {
      const bvid = "bv1a23456789";
      const rows = [{ start: 2, end: 5, text }];
      const part = {
        bvid, cid: 120011, tid: "1", partCount: 2, updatedAt: Date.now(),
        rawSubtitle: rows, processedSubtitle: rows, subtitleCacheSource: "cloud",
        subtitleSource: "groq"
      };
      return chrome.storage.local.set({ ["cache_" + bvid]: { ...part, schemaVersion: 3, parts: { [bvid + "::120011"]: part } } });
    }, original);
    const target = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await expect(target.locator(".cc-text").first()).toHaveText(original);
    await expect(target.getByText("云端缓存", { exact: true }).first()).toBeVisible();
    const button = target.getByRole("button", { name: "切换字幕语言" });
    await expect(button).toBeVisible({ timeout: 2500 });
    const menu = surface === "embedded" ? page.locator("#subtitle-language-menu") : target.locator("#side-action-menu");
    await button.click();
    await menu.locator('[data-language-id="translate:en"]').click();
    await expect(target.locator(".cc-text").first()).toHaveText("Cloud translation");
    await expect(target.locator(".cc-row").first()).toHaveAttribute("data-start", "2");
    await button.click();
    await menu.locator('[data-language-id="original"]').click();
    await expect(target.locator(".cc-text").first()).toHaveText(original);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toContain(original);
    await loadSilentMedia(page);
    const toggle = target.getByRole("button", { name: "显示 Bilitato 字幕" });
    await expect(toggle).toBeVisible();
    await toggle.click();
    const caption = page.locator("[data-bilitato-playback-subtitle]");
    await page.locator("video").evaluate(video => { video.currentTime = 3; });
    await expect(caption).toBeVisible();
    await expect(caption).toHaveText(original);
    await page.locator(".bpx-player-ctrl-subtitle-close-switch").click();
    const close = target.getByRole("button", { name: "关闭 Bilitato 字幕" });
    await expect(close).toHaveAttribute("aria-pressed", "true");
    await expect(caption).toHaveCount(1);
    await close.click();
    await expect(caption).toHaveCount(0);
    await toggle.click();
    await page.locator("#part-two").click();
    await readSubtitle(target, 2);
    await expect(caption).toHaveCount(0);
    await expect(toggle).toHaveCount(0);
  });
}

for (const surface of ["embedded", "sidepanel"]) test("untimed ASR rows cannot seek or export fake timestamps in " + surface, async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await browserContext.serviceWorkers()[0].evaluate(() => {
    const bvid = "bv1a23456789";
    const rows = [{ start: null, end: null, noTimestamp: true, text: "只有原文" }];
    const part = { bvid, cid: 120011, tid: "1", partCount: 2, updatedAt: Date.now(),
      rawSubtitle: rows, processedSubtitle: rows, subtitleSource: "custom_asr" };
    return chrome.storage.local.set({ ["cache_" + bvid]: { ...part, schemaVersion: 3, parts: { [bvid + "::120011"]: part } } });
  });
  const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
  const host = surface === "embedded" ? page : root;
  await expect(root.locator(".cc-text").first()).toHaveText("只有原文");
  await expect(root.locator(".cc-time").first()).toHaveText("#1");
  await expect(root.locator(".cc-time-btn, .cc-video-subtitle-btn")).toHaveCount(0);
  await root.getByRole("button", { name: "导出", exact: true }).click();
  await host.locator('[data-action="export-srt"]').click();
  await expect(host.getByText(/没有时间轴.*纯文本/).first()).toBeVisible();
  await root.locator('[data-nav="copy"]').click();
  await host.locator(surface === "embedded" ? '[data-action="copy-with-time"]' : '[data-action="copy-timestamped"]').click();
  await expect(host.getByText("当前字幕没有时间轴，请选择复制纯文本").first()).toBeVisible();
});

test("prefers official languages and translates missing tracks on demand only", async ({ browserContext }) => {
  const calls = [];
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
        calls.push(route.request().postDataJSON().messages.at(-1).content);
        const content = JSON.stringify(["The apple orchard blooms in spring."]);
        return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
      });
    }
  });
  await readSubtitle(panel, 1);
  const language = panel.getByRole("button", { name: "切换字幕语言" });
  const menu = page.locator("#subtitle-language-menu");
  await language.click();
  await expect(menu.locator('[data-language-id="zh"]')).toContainText("当前");
  await expect(menu.locator('[data-language-id="translate:zh"]')).toHaveCount(0);
  const english = menu.locator('[data-language-id="translate:en"]');
  await expect(english.locator(".subtitle-ai-tag")).toHaveText("AI");
  expect(calls).toHaveLength(0);
  await english.click();
  await expect(panel.getByText("The apple orchard blooms in spring.", { exact: true })).toBeVisible({ timeout: 10000 });
  await expect(panel.locator(".cc-row").first()).toHaveAttribute("data-start", "0");
  expect(calls[0]).toContain(subtitles[1]);
  await language.click();
  await menu.locator('[data-language-id="zh"]').click();
  await expect(panel.getByText(subtitles[1], { exact: true })).toBeVisible();
  await language.click();
  await english.click();
  await expect(panel.getByText("The apple orchard blooms in spring.", { exact: true })).toBeVisible();
  expect(calls).toHaveLength(1);
  await page.locator("#part-two").click();
  await readSubtitle(panel, 2);
  await expect(panel.getByText("The apple orchard blooms in spring.", { exact: true })).toHaveCount(0);
});

test("translation progress counts complete rows and keeps originals until completion", async ({ browserContext }) => {
  const { panel, page } = await openVideo(browserContext, {
    beforeSubtitle: () => ({ json: { body: ["甲", "乙"].map((content, i) => ({ from: i, to: i + 1, content })) } })
  });
  await expect(panel.locator(".cc-row")).toHaveCount(2);
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(() => {
    const originalFetch = globalThis.fetch;
    globalThis.fetch = (url, options) => {
      if (!String(url).includes("api.openai.com") || !JSON.parse(options.body).stream) return originalFetch(url, options);
      const encoder = new TextEncoder();
      return new Response(new ReadableStream({
        start(controller) {
          const push = content => controller.enqueue(encoder.encode("data: " + JSON.stringify({ choices: [{ delta: { content } }] }) + "\n\n"));
          push('[{"id":1,"text":"a }');
          push(' b"},{"id":2,"text":"in');
          globalThis.finishTranslation = () => {
            push('side"}]');
            controller.enqueue(encoder.encode("data: [DONE]\n\n"));
            controller.close();
          };
        }
      }), { headers: { "Content-Type": "text/event-stream" } });
    };
  });
  await panel.getByRole("button", { name: "切换字幕语言" }).click();
  await page.locator('[data-language-id="translate:en"]').click();
  await expect(panel.locator(".cc-transcribe-status")).toHaveText("翻译中 50%");
  await expect(panel.locator(".cc-text")).toHaveText(["甲", "乙"]);
  await worker.evaluate(() => globalThis.finishTranslation());
  await expect(panel.locator(".cc-text")).toHaveText(["a } b", "inside"]);
});

for (const status of [200, 429, 400]) {
  test(`translation sends the entire track first, initial HTTP ${status}`, async ({ browserContext }) => {
    const batches = [];
    const { page, panel } = await openVideo(browserContext, {
      beforeSubtitle: () => ({ json: { body: Array.from({ length: 60 }, (_, i) => ({
        from: i, to: i + 1, content: "line-" + i
      })) } }),
      configureRoutes: async () => {
        await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
          const prompt = route.request().postDataJSON().messages.at(-1).content;
          const lines = JSON.parse(prompt.split("\n").at(-1));
          batches.push(lines.length);
          if (batches.length === 1 && status !== 200) {
            return route.fulfill({ status, json: { error: { message: status === 429 ? "rate limit exceeded" : "maximum context length exceeded" } } });
          }
          const content = JSON.stringify(lines.map(({ id, text }) => ({ id, text: "translated-" + text })));
          return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
        });
      }
    });
    await expect(panel.locator(".cc-row")).toHaveCount(60);
    await panel.getByRole("button", { name: "切换字幕语言" }).click();
    await page.locator('[data-language-id="translate:en"]').click();
    await expect(panel.locator(".cc-text").last()).toHaveText("translated-line-59", { timeout: 10000 });
    expect(batches).toEqual(status === 200 ? [60] : [60, 30, 30]);
  });
}

for (const incomplete of ["missing", "truncated"]) {
  test(`recovers ${incomplete} translations without shifting subtitle times`, async ({ browserContext }) => {
    const batches = [];
    const { page, panel } = await openVideo(browserContext, {
      beforeSubtitle: () => ({ json: { body: ["甲", "乙", "丙"].map((content, index) => ({
        from: index * 5, to: index * 5 + 5, content
      })) } }),
      configureRoutes: async () => {
        await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
          const prompt = route.request().postDataJSON().messages.at(-1).content;
          const lines = JSON.parse(prompt.split("\n").at(-1));
          batches.push(lines.map(line => line.text));
          const translated = lines.map(({ id, text }) => ({ id, text: "translated-" + text })).reverse();
          let content = JSON.stringify(translated);
          if (batches.length === 1) {
            content = incomplete === "missing"
              ? JSON.stringify({ translations: [translated[0], translated[2]] })
              : content.slice(0, -5);
          }
          return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
        });
      }
    });
    await expect(panel.locator(".cc-row")).toHaveCount(3);
    await panel.getByRole("button", { name: "切换字幕语言" }).click();
    await page.locator('[data-language-id="translate:en"]').click();
    await expect(panel.locator(".cc-text")).toHaveText(["translated-甲", "translated-乙", "translated-丙"]);
    expect(batches.slice(1)).toEqual(incomplete === "missing" ? [["乙"]] : [["甲", "乙"], ["丙"]]);
    await expect(panel.locator(".cc-row").nth(1)).toHaveAttribute("data-start", "5");
  });
}

test("runs translation, summary and chat together while segments wait for the task queue", async ({ browserContext }) => {
  let release;
  const pending = new Promise(resolve => { release = resolve; });
  const started = [];
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route("https://api.openai.com/v1/chat/completions", async route => {
        const body = route.request().postDataJSON();
        const translation = body.messages.at(-1).content.includes("逐行将字幕翻译");
        started.push(translation ? "translation" : body.stream ? "stream" : "segments");
        await pending;
        if (!translation) return route.fallback();
        return route.fulfill({ json: { choices: [{ message: { content: '["Translated"]' }, finish_reason: "stop" }] } });
      });
    }
  });
  await readSubtitle(panel, 1);
  const side = await openSidePanel(browserContext, page);
  try {
    await side.getByRole("button", { name: "切换字幕语言" }).click();
    await side.locator('[data-language-id="translate:en"]').click();
    await expect.poll(() => started.slice()).toEqual(["translation"]);
    await side.getByRole("button", { name: "总结", exact: true }).click();
    await side.locator(".summary-generation-primary").click({ timeout: 5000 });
    await expect.poll(() => started.length).toBe(2);
    await side.getByRole("button", { name: "聊天", exact: true }).click();
    await side.getByRole("button", { name: "帮我翻译成英文稿", exact: true }).click();
    await expect.poll(() => started.slice()).toEqual(["translation", "stream", "stream"]);
  } finally {
    release();
  }
  await expect.poll(() => started[3]).toBe("segments");
  await expect(side.locator(".chat-item.assistant").last()).toHaveText(summaries[1]);
  await side.getByRole("button", { name: "总结", exact: true }).click();
  await expect(side.locator(".summary-result-text")).toHaveText(summaries[1]);
});

test("streams chat while subtitle translation is still waiting for its response", async ({ browserContext }) => {
  let releaseTranslation;
  const pending = new Promise(resolve => { releaseTranslation = resolve; });
  let translating = false;
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route("https://api.openai.com/v1/chat/completions", async route => {
        if (!route.request().postDataJSON().messages.at(-1).content.includes("逐行将字幕翻译")) return route.fallback();
        translating = true;
        await pending;
        return route.fulfill({ json: { choices: [{ message: { content: '["Translation completed"]' }, finish_reason: "stop" }] } });
      });
    }
  });
  await readSubtitle(panel, 1);
  try {
    await panel.getByRole("button", { name: "切换字幕语言" }).click();
    await page.locator('[data-language-id="translate:en"]').click();
    await expect.poll(() => translating).toBe(true);
    await panel.getByRole("button", { name: "聊天", exact: true }).click();
    await panel.getByRole("button", { name: "帮我翻译成英文稿", exact: true }).click();
    await expect(panel.locator(".chat-item.assistant").last()).toHaveText(summaries[1]);
  } finally {
    releaseTranslation();
  }
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await expect(panel.getByText("Translation completed", { exact: true })).toBeVisible();
});

test("switches a second official track without translation and labels only missing languages", async ({ browserContext }) => {
  const requests = [];
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route("https://api.openai.com/**", route => {
        requests.push(route.request().url());
        return route.abort();
      });
      await browserContext.route("https://www.bilibili.com/english.json", route =>
        route.fulfill({ json: { body: [{ from: 0, to: 5, content: "Official English track" }] } }));
    }
  });
  await readSubtitle(panel, 1);
  await page.locator(".bpx-player-ctrl-subtitle-major-inner").evaluate(menu => {
    const option = menu.firstElementChild.cloneNode(true);
    option.dataset.subtitleUrl = "https://www.bilibili.com/english.json";
    option.firstElementChild.textContent = "English";
    menu.append(option);
  });
  await panel.getByRole("button", { name: "切换字幕语言" }).click();
  const menu = page.locator("#subtitle-language-menu");
  await expect(menu.locator('[data-language-id="translate:en"]')).toHaveCount(0);
  await expect(menu.locator('[data-language-id="en"]')).toHaveText("English");
  await menu.locator('[data-language-id="en"]').click();
  await expect(panel.getByText("Official English track", { exact: true })).toBeVisible();
  expect(requests).toHaveLength(0);
});

test("summary-only selection skips chapter generation and becomes the primary action", async ({ browserContext }) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.locator(".summary-generation-dropdown").getByRole("button", { name: "仅生成总结", exact: true }).click();
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  await expect(panel.getByText("尚未生成分段")).toBeVisible();
  expect(generationRequests).toEqual(["summary"]);
  await expect(panel.locator(".summary-generation")).toHaveCount(0);
  await expect(panel.getByRole("button", { name: "重新生成", exact: true })).toBeEnabled();
  const worker = browserContext.serviceWorkers()[0];
  await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("summaryGenerationMode")).summaryGenerationMode)).toBe("summary");
  await page.reload();
  await page.getByRole("button", { name: "切到第 2 P", exact: true }).click();
  await readSubtitle(panel, 2);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.locator(".summary-generation-primary")).toHaveText("仅生成总结");
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.getByRole("button", { name: "生成总结和分段", exact: true }).click();
  await expect(panel.getByRole("button", { name: /测试章节/ })).toBeVisible();
  expect(new Set(generationRequests.slice(1))).toEqual(new Set(["segments", "summary"]));
  await expect(panel.locator(".summary-generation")).toHaveCount(0);
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`summary format selection preserves the classic result without extra calls (${surface})`, async ({ browserContext }) => {
    const { page, panel, generationRequests } = await openVideo(browserContext);
    await readSubtitle(panel, 1);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    const worker = browserContext.serviceWorkers()[0];
    const savedFormat = () => worker.evaluate(async () =>
      (await chrome.storage.sync.get("promptSettings")).promptSettings?.guided?.format || "classic");
    const formats = root.locator(".format-page");
    const button = format => formats.locator(`button[data-format="${format}"]`);
    const result = root.locator(".summary-result-text");
    await root.getByRole("button", { name: "总结", exact: true }).click();
    await expect(formats.locator("button[data-format]")).toHaveCount(3);
    await expect(button("classic")).toHaveAttribute("aria-pressed", "true");
    await root.getByRole("button", { name: "选择生成内容" }).click();
    await root.getByRole("button", { name: "仅生成总结", exact: true }).click();
    await expect(result).toHaveText(summaries[1]);
    await expect.poll(() => generationRequests).toEqual(["summary"]);

    for (const format of ["qa", "notes", "classic"]) {
      await root.getByRole("button", { name: /^(切换总结方式|选择生成内容)$/ }).click();
      if (format === "qa") {
        await expect(root.locator(".format-picker .format-menu")).toBeInViewport({ ratio: 0.99 });
      }
      await button(format).click();
      await expect(button(format)).toHaveAttribute("aria-pressed", "true");
      expect(await savedFormat()).toBe("classic");
      await expect(formats.locator('[aria-pressed="true"]')).toHaveCount(1);
      if (format !== "classic") {
        await expect(root.getByText(summaries[1], { exact: true })).toHaveCount(0);
      } else {
        await expect(result).toHaveText(summaries[1]);
      }
      expect(generationRequests).toEqual(["summary"]);
    }
  });

  test(`summary format previews in settings show distinct examples without generating (${surface})`, async ({ browserContext }, testInfo) => {
    const { page, panel, generationRequests } = await openVideo(browserContext);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await root.getByRole("button", { name: "设置", exact: true }).click();
    const nav = root.getByRole("navigation", { name: "设置分组" });
    await nav.getByRole("button", { name: "个性化", exact: true }).click();
    const formats = root.locator(".format-settings");
    await expect(formats.locator('button[data-format="classic"]')).toHaveAttribute("aria-pressed", "true");
    for (const [format, sample, ending] of [
      ["classic", "全文总结", "购买意义较小"],
      ["qa", "它能否长时间稳定跑满100W", "效率一般等问题"],
      ["notes", "多口输出策略对照", "可能更具性价比"]
    ]) {
      const option = formats.locator(`button[data-format="${format}"]`);
      await option.hover();
      const preview = formats.locator("#format-preview-" + format);
      await expect(preview).toBeVisible();
      await expect(preview.locator(".format-example")).toHaveText("示例");
      await expect(preview).toContainText(sample);
      await expect(preview).toContainText("一加 140W");
      await expect(formats.locator(".format-preview:visible")).toHaveCount(1);
      await expect(preview).toBeInViewport({ ratio: 0.99 });
      await preview.hover();
      await expect(preview).toBeVisible();
      if (format === "notes") await expect(preview.locator("tbody tr")).toHaveCount(4);
      const body = preview.locator(".format-preview-body");
      await expect(preview).toContainText("可滚动阅读");
      await expect(preview).toContainText(ending);
      await (surface === "embedded" ? page : root).screenshot({ path: testInfo.outputPath("format-preview-" + format + ".png") });
      await (surface === "embedded" ? page : root).mouse.wheel(0, 20000);
      await expect.poll(() => body.evaluate(el => el.scrollHeight - el.clientHeight - el.scrollTop)).toBeLessThan(2);
      await expect(body.locator("sup").last()).toBeInViewport();
      await expect(preview.locator(".format-example")).toBeInViewport();
    }
    await nav.hover();
    await expect(formats.locator(".format-preview:visible")).toHaveCount(0);
    await expect(formats.locator('button[data-format="classic"]')).toHaveAttribute("aria-pressed", "true");
    await formats.locator('button[data-format="notes"]').click();
    await expect.poll(() => browserContext.serviceWorkers()[0].evaluate(async () =>
      (await chrome.storage.sync.get("promptSettings")).promptSettings?.guided?.format)).toBe("notes");
    await root.locator('[data-nav="summary"]').click();
    await expect(root.locator('.format-page [data-format="notes"]')).toHaveAttribute("aria-pressed", "true");
    expect(generationRequests).toEqual([]);
  });
}

for (const surface of ["embedded", "sidepanel"]) for (const recover of [true, false]) {
  test(`segment 413 keeps the summary and reports provider limits (${surface}, recover=${recover})`, async ({ browserContext }) => {
    const attempts = [];
    const { page, panel, generationRequests } = await openVideo(browserContext, {
      beforeSubtitle: () => ({ json: { body: [
        { from: 0, to: 5, content: subtitles[1] },
        { from: 5, to: 10, content: "果实在秋天成熟。" }
      ] } }),
      configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions", route => {
        const prompt = route.request().postDataJSON().messages[0].content;
        if (!prompt.includes("只输出 JSON 数组")) return route.fallback();
        const line = prompt.match(/本次仅处理全局字幕 #(\d+)/)?.[1];
        attempts.push(line);
        if (!recover || !line) return route.fulfill({ status: 413, json: {
          error: { message: "Request too large for model on tokens per minute (TPM): Limit 8000, Requested 10580" }
        } });
        const content = JSON.stringify([{ label: line === "0" ? "开花" : "结果", type: "content",
          start_line: Number(line), end_line: Number(line), start: line * 5, end: line * 5 + 5 }]);
        return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
      })
    });
    await readSubtitle(panel, 1);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await root.locator('[data-nav="summary"]').click();
    await root.getByRole("button", { name: "选择生成内容" }).click();
    await root.getByRole("button", { name: "仅生成总结", exact: true }).click();
    await expect(root.locator(".summary-result-text")).toHaveText(summaries[1]);
    await root.getByRole("button", { name: "生成分段", exact: true }).click();
    await expect((surface === "embedded" ? page : root).getByText(/8000 Token.*10580 Token.*自动拆分/).first()).toBeVisible();
    if (recover) {
      await expect(root.locator(".segment-card")).toHaveCount(2);
    } else {
      await expect(root.getByText("字幕请求超过服务商限制")).toBeVisible();
    }
    expect(attempts).toEqual(recover ? [undefined, "0", "1"] : [undefined, "0"]);
    await expect(root.locator(".summary-result-text")).toHaveText(summaries[1]);
    const side = surface === "embedded" ? await openSidePanel(browserContext, page) : root;
    await side.locator('[data-nav="summary"]').click();
    await expect(side.locator(".summary-result-text")).toHaveText(summaries[1]);
    if (!recover) await expect(side.getByText(/8000 Token.*10580 Token.*缩短提示词/)).toBeVisible();
    expect(generationRequests).toEqual(["summary"]);
  });
}

test("summary feedback scrolls after the last paragraph on both surfaces", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext, {
    summaryText: "这是用于检查长总结阅读区域的段落。\n\n".repeat(45) + "总结最后一句。"
  });
  await readSubtitle(panel, 1);
  await requestSummary(panel);
  for (const surface of ["embedded", "sidepanel"]) {
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    if (surface === "sidepanel") await root.locator('[data-nav="summary"]').click();
    const card = root.locator(".summary-card-fixed");
    const feedback = card.locator(".summary-feedback");
    await expect(feedback).toBeAttached();
    await card.evaluate(el => { el.scrollTop = 0; });
    await expect(feedback).not.toBeInViewport();
    await card.evaluate(el => { el.scrollTop = el.scrollHeight; });
    await expect(feedback).toBeInViewport({ ratio: 0.99 });
    await expect(root.locator("[data-usage-trigger]")).toBeVisible();
    await expect(root.locator(".metrics-box")).toHaveCount(0);
    await card.getByRole("button", { name: "术语解释" }).click();
    await expect(root.locator("#chat-input")).toHaveValue(/解释视频中的关键术语/);
  }
});

test("summary feedback retries, isolates formats and shares saved votes across surfaces", async ({ browserContext }, testInfo) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(() => {
    const original = globalThis.fetch;
    globalThis.summaryVotes = [];
    globalThis.fetch = async (url, options) => {
      if (String(url).includes("/usage_events") && options?.body?.includes("summary_feedback")) {
        globalThis.summaryVotes.push(JSON.parse(options.body));
        return new Response(null, { status: globalThis.summaryVotes.length === 1 ? 400 : 201 });
      }
      return original(url, options);
    };
  });
  await readSubtitle(panel, 1);
  await panel.locator('[data-nav="summary"]').click();
  const vote = panel.locator(".summary-feedback");
  await expect(vote).toHaveCount(0);
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.getByRole("button", { name: "仅生成总结", exact: true }).click();
  await vote.getByText("没帮助").click();
  await vote.getByText("取消").click();
  expect(await worker.evaluate(() => globalThis.summaryVotes)).toEqual([]);
  await vote.getByText("没帮助").click();
  await vote.locator("select").selectOption("repetitive");
  await vote.getByText("提交").click();
  await expect(vote.getByRole("alert")).toContainText("反馈发送失败");
  await expect(vote.locator("select")).toHaveValue("repetitive");
  await vote.getByText("提交").click();
  await expect(vote).toHaveText("谢谢你的反馈！");
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  const sideVote = side.locator(".summary-feedback");
  await expect(sideVote).toHaveText("谢谢你的反馈！");
  for (const format of ["qa", "notes"]) {
    await side.getByRole("button", { name: "切换总结方式" }).click();
    await side.locator('.format-page [data-format="' + format + '"]').click();
    await side.getByRole("button", { name: "仅生成总结", exact: true }).click();
    await expect(sideVote.getByText("有帮助", { exact: true })).toBeVisible();
    await side.screenshot({ path: testInfo.outputPath("summary-feedback.png") });
    await sideVote.getByText("有帮助", { exact: true }).click();
    await expect(sideVote).toHaveText("谢谢你的反馈！");
  }
  const votes = await worker.evaluate(() => globalThis.summaryVotes);
  expect(votes.map(v => [v.metadata.summary_format, v.metadata.rating, v.metadata.reason, v.metadata.surface])).toEqual([
    ["classic", "unhelpful", "repetitive", "embedded"], ["classic", "unhelpful", "repetitive", "embedded"],
    ["qa", "helpful", "", "sidepanel"], ["notes", "helpful", "", "sidepanel"]
  ]);
  expect(JSON.stringify(votes)).not.toMatch(/苹果|果园|BV1a23456789|revision/);
  expect(generationRequests).toEqual(["summary", "summary", "summary"]);
});

test("summary format results use distinct prompts, survive switching and reopen in sidepanel", async ({ browserContext }) => {
  const { page, panel, generationRequests } = await openVideo(browserContext, {
    summaryText: prompt => prompt.includes("写成问答总结") ? "问题与答案" : prompt.includes("写成知识笔记") ? "知识条目" : "经典段落"
  });
  await readSubtitle(panel, 1);
  await panel.locator('[data-nav="summary"]').click();
  await panel.getByRole("button", { name: "选择生成内容" }).click();
  await panel.getByRole("button", { name: "仅生成总结", exact: true }).click();
  const samples = { classic: "经典段落", qa: "问题与答案", notes: "知识条目" };
  await expect(panel.locator(".summary-result-text")).toHaveText(samples.classic);
  for (const format of ["qa", "notes"]) {
    await panel.getByRole("button", { name: "切换总结方式" }).click();
    await panel.locator('.format-page [data-format="' + format + '"]').click();
    await panel.getByRole("button", { name: "仅生成总结", exact: true }).click();
    await expect(panel.locator(".summary-result-text")).toHaveText(samples[format]);
  }
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  await expect(side.locator(".summary-result-text")).toHaveText(samples.notes);
  for (const [format, text] of Object.entries(samples)) {
    await side.getByRole("button", { name: "切换总结方式" }).click();
    await side.locator('.format-page [data-format="' + format + '"]').click();
    await expect(side.locator(".summary-result-text")).toHaveText(text);
  }
  expect(generationRequests).toEqual(["summary", "summary", "summary"]);
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`summary format and regeneration reuse chapters (${surface})`, async ({ browserContext }) => {
    const { page, panel, generationRequests } = await openVideo(browserContext);
    await readSubtitle(panel, 1);
    await requestSummary(panel);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    if (surface === "sidepanel") await root.locator('[data-nav="summary"]').click();
    await expect(root.getByRole("button", { name: /测试章节/ })).toBeVisible();
    const initial = generationRequests.slice();
    expect(initial).toContain("segments");
    await root.getByRole("button", { name: "切换总结方式" }).click();
    await root.getByRole("button", { name: "知识笔记", exact: true }).click();
    const generate = root.getByRole("button", { name: "生成总结", exact: true });
    await expect(generate).toBeVisible();
    expect(generationRequests).toEqual(initial);
    await generate.click();
    await root.getByRole("button", { name: "重新生成", exact: true }).click();
    await expect.poll(() => generationRequests.slice(initial.length)).toEqual(["summary", "summary"]);
    await root.getByRole("button", { name: "重新生成分段", exact: true }).click();
    await expect.poll(() => generationRequests[initial.length + 2]).toBe("segments");
  });
}

test("hides the summary split button as soon as results appear and keeps the result controls available", async ({ browserContext }) => {
  let releaseSegments;
  const segmentsReady = new Promise((resolve) => { releaseSegments = resolve; });
  const { panel } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route("https://api.openai.com/v1/chat/completions", async (route) => {
        const request = route.request().postDataJSON();
        if (!request.stream && JSON.stringify(request.messages).includes("只输出 JSON 数组")) {
          await segmentsReady;
        }
        await route.fallback();
      });
    }
  });
  try {
    await readSubtitle(panel, 1);
    await requestSummary(panel);
    const split = panel.locator(".summary-generation");
    const regenerate = panel.getByRole("button", { name: "重新生成", exact: true });
    await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
    await expect(split).toHaveCount(0);
    await expect(regenerate).toBeDisabled();
    const whileLoading = await regenerate.boundingBox();

    releaseSegments();
    await expect(panel.getByRole("button", { name: /测试章节/ })).toBeVisible();
    await expect(split).toHaveCount(0);
    await expect(regenerate).toBeEnabled();
    await expect(panel.locator(".summary-header-actions").getByRole("button", { name: "复制", exact: true })).toBeEnabled();
    expect((await regenerate.boundingBox()).width).toBe(whileLoading.width);
  } finally {
    releaseSegments();
  }
});

async function openSidePanel(browserContext, page) {
  const worker = browserContext.serviceWorkers()[0];
  const tabId = await worker.evaluate(async (url) => (await chrome.tabs.query({ url }))[0].id, page.url());
  const sidepanel = await browserContext.newPage();
  await sidepanel.setViewportSize({ width: 320, height: 720 });
  await sidepanel.addInitScript((videoTabId) => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = (options) => options.active ? chrome.tabs.get(videoTabId).then(tab => [tab]) : query(options);
  }, tabId);
  await sidepanel.goto(new URL("/sidepanel.html", worker.url()).href);
  return sidepanel;
}

async function mapFixture(context, waitForReply) {
  const prompts = [];
  const video = await openVideo(context, {
    configureRoutes: () => context.route("https://api.openai.com/v1/chat/completions*", async route => {
      const body = route.request().postDataJSON();
      const prompt = JSON.stringify(body.messages);
      if (!prompt.includes("Bilitato 思维导图")) return route.fallback();
      prompts.push(prompt);
      if (waitForReply) await waitForReply;
      const reference = { startLine: 0, endLine: 0, label: "原文" };
      const content = JSON.stringify({ title: "果园课程", children: [
        { title: "苹果树", description: "果树的生长规律", references: [reference], children: [
          { title: "春季开花", description: "苹果树在春天开花", references: [reference], children: [
            { title: "开花后授粉", description: "授粉", references: [reference], children: [] }
          ] }
        ] }
      ] });
      await route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }],
        usage: { prompt_tokens: 40, completion_tokens: 70, total_tokens: 110 } } });
    })
  });
  await readSubtitle(video.panel, 1);
  return { ...video, mapPrompts: prompts };
}

const mapAction = (host, action) => host.locator('[data-map-action="' + action + '"]').first();

for (const rating of ["helpful", "unhelpful"]) {
  test("mind map feedback confirms only saved ratings and retries failures: " + rating, async ({ browserContext }) => {
    const { page, panel, mapPrompts } = await mapFixture(browserContext);
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(() => {
      const original = globalThis.fetch;
      globalThis.mapVotes = [];
      globalThis.fetch = async (url, options) => {
        if (String(url).includes("/usage_events") && options?.body?.includes("mindmap_feedback")) {
          globalThis.mapVotes.push(JSON.parse(options.body));
          return new Response(null, { status: globalThis.mapVotes.length === 1 ? 400 : 201 });
        }
        return original(url, options);
      };
    });
    await panel.locator('[data-nav="summary"]').click();
    await mapAction(panel, "generate").click();
    await expect(mapAction(panel, "helpful")).toBeVisible();
    await mapAction(panel, "unhelpful").click();
    await mapAction(panel, "cancel-feedback").click();
    expect(await worker.evaluate(() => globalThis.mapVotes)).toEqual([]);
    await mapAction(panel, rating).click();
    const submit = mapAction(panel, rating === "helpful" ? rating : "send-feedback");
    if (rating === "unhelpful") {
      await panel.locator(".bm-feedback select").selectOption("references");
      await submit.click();
    }
    await expect(panel.locator(".bm-notice")).toContainText("反馈发送失败");
    await submit.click();
    await expect(panel.locator(".bm-feedback")).toContainText("谢谢你的反馈");
    const votes = await worker.evaluate(() => globalThis.mapVotes);
    expect(votes).toHaveLength(2);
    expect(votes[1]).toMatchObject({ event_name: "mindmap_feedback", feature_name: "mindmap", bvid: "", title: "",
      metadata: { rating, reason: rating === "helpful" ? "" : "references", map_revision: votes[0].metadata.map_revision } });
    expect(JSON.stringify(votes)).not.toMatch(/苹果|果园|BV1a23456789/);
    const side = await openSidePanel(browserContext, page);
    await side.locator('[data-nav="summary"]').click();
    await mapAction(side, "toggle").click();
    await expect(side.locator(".bm-feedback")).toContainText("谢谢你的反馈");
    expect(mapPrompts).toHaveLength(1);
  });
}

test("mind map summary card shows progress, real branches and direct actions", async ({ browserContext }, testInfo) => {
  let release;
  const response = new Promise(resolve => { release = resolve; });
  const { page, panel, mapPrompts } = await mapFixture(browserContext, response);
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toContainText(summaries[1]);
  const card = panel.locator(".bm-card");
  await mapAction(card, "generate").click();
  try {
    await expect(card.getByRole("progressbar")).toBeVisible();
    await expect(card).toContainText("正在理解视频内容");
    await expect(card.locator(".bm-fill")).toHaveCSS("width", "0px");
    await panel.screenshot({ path: testInfo.outputPath("map-progress.png") });
  } finally {
    release();
  }
  await expect(panel.getByText("开花后授粉", { exact: true })).toBeVisible();
  await mapAction(panel, "toggle").click();
  await expect(card.locator(".bm-preview")).toContainText("苹果树");
  await expect(card.getByRole("progressbar")).toHaveCount(0);
  await panel.screenshot({ path: testInfo.outputPath("map-card.png") });
  await mapAction(card, "expand").click();
  const overlay = page.locator("#__bilitato_map_overlay__");
  await expect(overlay.locator(".bm-scene svg")).toBeVisible();
  await mapAction(overlay, "close").click();
  const opened = browserContext.waitForEvent("page");
  await mapAction(card, "new-tab").click();
  await expect((await opened).locator(".bm-scene svg")).toBeVisible();
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  await expect(side.locator(".bm-card .bm-preview")).toContainText("苹果树");
  await side.mouse.move(310, 600);
  const title = await mapAction(side, "toggle").boundingBox();
  const launch = await mapAction(side, "new-tab").boundingBox();
  expect(Math.abs(title.y - launch.y)).toBeLessThan(5);
  await side.screenshot({ path: testInfo.outputPath("map-card-side.png") });
  expect(mapPrompts).toHaveLength(1);
});

test("mind map links real subtitle lines, both surfaces, overlay and independent tab", async ({ browserContext }, testInfo) => {
  const { page, panel, mapPrompts } = await mapFixture(browserContext);
  await panel.locator('[data-nav="summary"]').click();
  await mapAction(panel, "toggle").click();
  await mapAction(panel, "generate").click();
  await expect(panel.locator("[data-map-node]").first()).toBeVisible({ timeout: 10000 });
  expect(mapPrompts).toHaveLength(1);
  expect(mapPrompts[0]).toContain(subtitles[1]);
  await expect(panel.getByText("开花后授粉", { exact: true })).toBeVisible();
  await panel.getByRole("button", { name: "折叠春季开花" }).click();
  await expect(panel.getByText("开花后授粉", { exact: true })).toHaveCount(0);
  await panel.getByRole("button", { name: "展开春季开花" }).click();
  await expect(panel.getByText("开花后授粉", { exact: true })).toBeVisible();
  await panel.locator("[data-map-node]").first().click();
  await expect(panel.locator("[data-map-reference]").first()).toContainText(subtitles[1]);
  await panel.screenshot({ path: testInfo.outputPath("map-inline.png") });
  await page.locator("video").evaluate(video => { video.currentTime = 8; });
  await panel.locator("[data-map-reference]").first().click();
  await expect(page.locator("video")).toHaveJSProperty("currentTime", 0);
  const elapsed = await panel.evaluate(async root => {
    const shadow = root.shadowRoot;
    const toggle = () => shadow.querySelector('[data-map-action="toggle"]').click();
    toggle();
    const start = performance.now();
    toggle();
    await new Promise(resolve => requestAnimationFrame(resolve));
    return performance.now() - start;
  });
  console.log("Cached tree reopen (ms)", elapsed);
  await expect(panel.locator("[data-map-node]").first()).toBeVisible();
  await mapAction(panel, "expand").click();
  const overlay = page.locator("#__bilitato_map_overlay__");
  await expect(overlay.locator(".bm-scene svg")).toBeVisible();
  await page.screenshot({ path: testInfo.outputPath("map-overlay.png") });
  await mapAction(overlay, "close").click();
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  await mapAction(side, "toggle").click();
  await expect(side.locator("[data-map-node]").first()).toBeVisible();
  await expect(side.getByText("开花后授粉", { exact: true })).toBeVisible();
  await side.screenshot({ path: testInfo.outputPath("map-side.png") });
  const originalId = await side.evaluate(async () => {
    const all = await chrome.storage.local.get(null);
    return Object.entries(all).find(([key]) => key.startsWith("mindmap_"))?.[1].rawBvid;
  });
  expect(originalId).toBe("BV1a23456789");
  await mapAction(side, "expand").click();
  await expect(overlay.locator(".bm-scene svg")).toBeVisible();
  const opened = browserContext.waitForEvent("page");
  await mapAction(overlay, "new-tab").click();
  const standalone = await opened;
  await expect(standalone.locator(".bm-scene svg")).toBeVisible();
  await expect(mapAction(standalone, "helpful")).toBeVisible();
  expect(mapPrompts).toHaveLength(1);
  await side.evaluate(() => chrome.runtime.sendMessage({ action: "DELETE_ALL_VIDEO_CACHE" }));
  await expect(mapAction(standalone, "generate")).toHaveText("生成思维导图");
  await expect(standalone.locator(".bm-scene svg")).toHaveCount(0);
});

test("mind map waits for a confirmed CID and loads without reopening summary", async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(() => {
    globalThis.mapReads = [];
    chrome.runtime.onMessage.addListener(message => {
      if (message.action === "MIND_MAP" && message.payload.op === "get") globalThis.mapReads.push(message.payload.cid);
    });
  });
  const { page, panel } = await openVideo(browserContext, {
    beforeSubtitle: () => ({ json: { body: [] } }),
    configureRoutes: async () => {
      await browserContext.route(videoUrl, route => route.fulfill({
        contentType: "text/html; charset=utf-8", body: videoPage.replace(/cid: 12001[12]/g, "cid: 0")
      }));
    }
  });
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.locator("[data-map-host]")).toBeAttached();
  expect(await worker.evaluate(() => globalThis.mapReads)).toEqual([]);
  await routePlayer(browserContext);
  await page.evaluate(() => { window.__INITIAL_STATE__.videoData.pages[0].cid = 120011; });
  await requestPlayerAudio(page, 120011);
  await expect.poll(() => worker.evaluate(() => globalThis.mapReads)).toEqual([120011]);
});

test("mind map automatic generation only follows a new summary", async ({ browserContext }) => {
  const { page, panel, mapPrompts } = await mapFixture(browserContext);
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(() => chrome.storage.local.set({ bilitato_map_auto: true }));
  await requestSummary(panel);
  await expect.poll(() => mapPrompts.length, { timeout: 15000 }).toBe(1);
  await mapAction(panel, "toggle").click();
  await expect(panel.locator("[data-map-node]").first()).toBeVisible();
  await page.reload();
  await readSubtitle(panel, 1);
  await panel.locator('[data-nav="summary"]').click();
  await mapAction(panel, "toggle").click();
  await expect(panel.locator("[data-map-node]").first()).toBeVisible();
  expect(mapPrompts).toHaveLength(1);
});

test("mind map protects edits during regeneration and cache cleanup", async ({ browserContext }) => {
  const { panel, mapPrompts } = await mapFixture(browserContext);
  await panel.locator('[data-nav="summary"]').click();
  await mapAction(panel, "toggle").click();
  await mapAction(panel, "generate").click();
  await panel.locator("[data-map-node]").first().click();
  await mapAction(panel, "edit").click();
  await panel.locator('.bm-details input').fill("我的果树笔记");
  await mapAction(panel, "save").click();
  await expect(panel.locator("[data-map-node]").first()).toContainText("我的果树笔记");
  panel.page().once("dialog", dialog => dialog.accept());
  await mapAction(panel, "generate").click();
  await mapAction(panel, "accept").click();
  await expect(panel.locator("[data-map-node]").first()).toContainText("苹果树");
  panel.page().once("dialog", dialog => dialog.accept());
  await mapAction(panel, "restore").click();
  await expect(panel.locator("[data-map-node]").first()).toContainText("我的果树笔记");
  const side = await openSidePanel(browserContext, panel.page());
  await side.evaluate(() => chrome.runtime.sendMessage({ action: "DELETE_ALL_VIDEO_CACHE" }));
  await expect(panel.locator("[data-map-node]").first()).toContainText("我的果树笔记");
  await side.locator('[data-nav="summary"]').click();
  await mapAction(side, "toggle").click();
  await expect(side.locator("[data-map-node]").first()).toContainText("我的果树笔记");
  expect(mapPrompts).toHaveLength(2);
});

test("local usage panel counts provider responses once and shares periods across surfaces", async ({ browserContext }, testInfo) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  const worker = browserContext.serviceWorkers()[0];
  await readSubtitle(panel, 1);
  await requestSummary(panel);
  await expect(panel.getByText(summaries[1], { exact: false }).first()).toBeVisible({ timeout: 15000 });
  const total = () => worker.evaluate(async () => (await chrome.storage.local.get("bilitato_usage_v1")).bilitato_usage_v1?.total);
  await expect.poll(async () => (await total())?.calls).toBeGreaterThan(0);
  await panel.locator("[data-usage-trigger]").click();
  const popup = panel.locator(".usage-panel");
  await expect(popup).toContainText("未返回用量");
  expect((await total()).calls).toBe(generationRequests.length);
  await page.keyboard.press("Escape");
  await expect(popup).not.toBeVisible();
  await worker.evaluate(async () => {
    const { record, key } = globalThis.BilitatoUsage;
    let data;
    for (const [i, count] of [2600, 5600, 1900, 7100, 4400, 9800, 6400].entries()) {
      const at = Date.now() - (6-i)*86400000;
      data = record(data, { at, task: "summary", usage: { prompt_tokens: count, completion_tokens: 300 }, ms: 2800 });
    }
    record(data, { at: Date.now(), task: "asr", seconds: 620, ms: 4200 });
    record(data, { at: Date.now(), task: "chat", model: "test-model", usage: { prompt_tokens: 1500, completion_tokens: 240 }, ms: 1280 });
    await chrome.storage.local.set({ [key]: data });
  });
  await panel.locator("[data-usage-trigger]").click();
  await expect(popup).toContainText("8,440");
  await popup.screenshot({ path: testInfo.outputPath("embedded.png") });
  await popup.locator('[data-range="7"]').click();
  await expect(popup).toContainText("41,640");
  await popup.locator("summary").click();
  await expect(popup).toContainText("test-model");
  await popup.locator(".usage-title button").click();
  const side = await openSidePanel(browserContext, page);
  await side.locator("[data-usage-trigger]").click();
  const other = side.locator(".usage-panel");
  await expect(other).toContainText("8,440");
  await other.locator('[data-range="30"]').click();
  await expect(other.locator("circle")).toHaveCount(7);
  await expect(other).toContainText("近 30 天 Token 趋势");
  await other.locator('[data-range="0"]').click();
  await expect(other).toContainText("41,640");
  await other.screenshot({ path: testInfo.outputPath("side.png") });
  expect(await other.evaluate(el => el.scrollWidth <= el.clientWidth)).toBe(true);
  await side.locator("[data-usage-trigger]").click();
  await expect(other).not.toBeVisible();
});

test("sidepanel prepares a summary from verified page subtitles when activeCid is zero", async ({ browserContext }) => {
  const { page, panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const side = await openSidePanel(browserContext, page);
  await side.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (...args) => {
      const result = await send(...args);
      if (args[0].action === "GET_BOOTSTRAP" && result.tabState) result.tabState.activeCid = 0;
      return result;
    };
    return refreshState();
  });
  await expect.poll(() => side.evaluate(() => getActiveCid())).toBe(0);
  await requestSummary(side);
  await expect.poll(() => prompts.length).toBe(1);
  expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
  await expect.poll(() => side.evaluate(() => state.busy)).toBe("");
});

test("does not summarize during the gap between a new playurl and the URL change", async ({ browserContext }) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, videoUrl);
  await page.evaluate(() => {
    const button = document.createElement("button");
    button.className = "video-pod__item";
    button.dataset.key = "120012";
    document.body.append(button);
    button.click();
    window.postMessage({ type: "BILI_PLAYINFO_DATA", info: {
      _bvid: "BV1a23456789", _cid: 120012, _p: "1", _partCount: 2,
      audio: [{ url: "https://e2e.bilivideo.com/next.m4s" }]
    } }, "*");
  });
  const pending = worker.evaluate(id => chrome.tabs.sendMessage(id, {
    action: "SIDE_PANEL_CONTENT_ACTION", command: "run-subtitle-tasks", tasks: ["summary"]
  }), tabId);
  await expect(panel.getByText("正在重新识别当前视频…", { exact: true }).first()).toBeVisible();
  await page.getByRole("button", { name: "切到第 2 P" }).click();
  expect(await pending).toMatchObject({ cancelled: true });
  await readSubtitle(panel, 2);
  expect(generationRequests).toEqual([]);
  await expect.poll(() => worker.evaluate(async id => {
    const key = "videoIdentityRecovery_" + id;
    return (await chrome.storage.session.get(key))[key]?.at(-1);
  }, tabId)).toMatchObject({ entry: "sidepanel", task: "summary", result: "PART_CHANGED", navigationChanged: true });
});

test("rejects a stale sidepanel request after P1 to P2 to P1 even when the CID matches", async ({ browserContext }) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, videoUrl);
  const action = (command, extra = {}) => worker.evaluate(({ tabId, command, extra }) =>
    chrome.tabs.sendMessage(tabId, { action: "SIDE_PANEL_CONTENT_ACTION", command, ...extra }), { tabId, command, extra });
  const before = await action("get-video-identity");
  await page.getByRole("button", { name: "切到第 2 P" }).click();
  await readSubtitle(panel, 2);
  await browserContext.route("https://api.bilibili.com/x/player/pagelist?**", route => route.fulfill({
    headers: { "access-control-allow-origin": "https://www.bilibili.com", "access-control-allow-credentials": "true" },
    json: { code: 0, data: [{ page: 1, cid: 120011 }, { page: 2, cid: 120012 }] }
  }));
  const lookup = await worker.evaluate(async id => (await chrome.scripting.executeScript({
    target: { tabId: id },
    func: () => {
      const { bvid, tid, navigationId } = readVideoIdentity();
      return chrome.runtime.sendMessage({ action: "VERIFY_ROUTE_PART", bvid, tid, navigationId });
    }
  }))[0].result, tabId);
  expect(lookup.identity).toMatchObject({ cid: 120012, partCount: 2 });
  await page.getByRole("button", { name: "合集 A" }).click();
  await readSubtitle(panel, 1);
  const after = await action("get-video-identity");
  expect(after.navigationId).not.toBe(before.navigationId);
  expect(after.cid).toBe(before.cid);
  expect(await action("run-subtitle-tasks", { expected: before, tasks: ["summary"] })).toMatchObject({ cancelled: true });
  await page.locator("video").evaluate(video => { video.currentTime = 4; });
  expect(await action("seek", { ...before, time: 1 })).toMatchObject({ ok: false });
  await expect(page.locator("video")).toHaveJSProperty("currentTime", 4);
  expect(await action("set-video-subtitle", { ...before, enabled: false })).toMatchObject({ ok: false });
  expect(generationRequests).toEqual([]);
});

test("sidepanel seeks once and shows playback guidance when autoplay is blocked", async ({ browserContext }) => {
  const { page, side, worker } = await openSideWithSubtitle(browserContext);
  const tabId = await side.evaluate(() => state.tabId);
  await worker.evaluate(tabId => chrome.scripting.executeScript({
    target: { tabId },
    func: () => {
      const video = document.querySelector("video");
      video.currentTime = 4;
      video.play = async () => {
        video.dataset.attempts = String(Number(video.dataset.attempts || 0) + 1);
        throw new DOMException("User gesture required", "NotAllowedError");
      };
    }
  }), tabId);
  await side.locator(".cc-time-btn").first().click();
  await expect(page.locator("video")).toHaveJSProperty("currentTime", 0);
  await expect(page.locator(".plugin-toast.show")).toContainText("请点击播放器的播放按钮");
  await expect(page.locator("video")).toHaveAttribute("data-attempts", "1");
});

test("native side panel opens from the video, generates a summary and follows part switches", async ({ browserContext }) => {
  const { panel, page, generationRequests } = await openVideo(browserContext, {
    configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions", route => {
      if (!route.request().postDataJSON().messages[0].content.includes("只输出 JSON 数组")) return route.fallback();
      generationRequests.push("segments");
      const content = JSON.stringify([{ label: "测试章节", type: "content", start_line: 0, end_line: 0, start: 0, end: 5 }]);
      return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
    })
  });
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  await panel.locator("#native-side-panel-btn").click();
  await expect.poll(() => worker.evaluate(async () => (await chrome.runtime.getContexts({ contextTypes: ["SIDE_PANEL"] })).length)).toBe(1);
  await expect(panel).toBeHidden();
  // Chromium exposes the native side panel as a CDP target outside context.pages().
  const cdp = await browserContext.newCDPSession(page);
  const target = (await cdp.send("Target.getTargets")).targetInfos.find(t => t.url === new URL("/sidepanel.html", worker.url()).href);
  const { sessionId } = await cdp.send("Target.attachToTarget", { targetId: target.targetId, flatten: false });
  let id = 0;
  async function inspect(expression) {
    const seq = ++id;
    const reply = new Promise((resolve, reject) => {
      const listener = event => {
        const msg = JSON.parse(event.message);
        if (event.sessionId !== sessionId || msg.id !== seq) return;
        cdp.off("Target.receivedMessageFromTarget", listener);
        if (msg.error || msg.result.exceptionDetails) reject(new Error(JSON.stringify(msg)));
        else resolve(msg.result.result.value);
      };
      cdp.on("Target.receivedMessageFromTarget", listener);
    });
    await cdp.send("Target.sendMessageToTarget", { sessionId, message: JSON.stringify({
      id: seq, method: "Runtime.evaluate", params: { expression, returnByValue: true }
    }) });
    return reply;
  }
  await expect.poll(() => inspect("document.body.innerText")).toContain(subtitles[1]);
  await inspect("document.querySelector('[data-nav=summary]').click()");
  await inspect("document.querySelector('.summary-generation-primary').click()");
  await expect.poll(() => inspect("document.body.innerText")).toContain(summaries[1]);
  await expect.poll(() => inspect("document.body.innerText")).toContain("测试章节");
  await inspect(`(() => {
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    chrome.tabs.sendMessage = (id, message, ...args) => {
      if (message.command !== "get-settings-ui-options" || getActiveCid() !== 120012) return send(id, message, ...args);
      chrome.tabs.sendMessage = send;
      return new Promise(resolve => {
        window.resumeOptions = () => resolve(send(id, message, ...args));
      });
    };
  })()`);
  await page.locator("#part-two").click();
  await expect.poll(() => inspect("typeof window.resumeOptions")).toBe("function");
  try {
    expect(await inspect("getActiveCid()")).toBe(120012);
    expect(await inspect("document.body.innerText")).not.toContain(summaries[1]);
    expect(await inspect("document.body.innerText")).not.toContain("测试章节");
  } finally {
    await inspect("window.resumeOptions()");
  }
  await page.goBack();
  await expect.poll(() => inspect("document.body.innerText")).toContain(summaries[1]);
  expect(generationRequests.sort()).toEqual(["segments", "summary"]);
  await cdp.detach();
});

test("sidepanel shows the upgrade notice before typing and keeps it visible until dismissal", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await browserContext.serviceWorkers()[0].evaluate(() => chrome.storage.local.set({ bilitato_last_seen_version: "1.6.9" }));
  const side = await openSidePanel(browserContext, page);
  await expect(panel).toBeHidden();
  await expect(side.locator(".release-notice-overlay")).toBeVisible();
  if (manifest.version === "1.7.0") await expect(side.locator(".release-notice-item-highlight")).toHaveCount(2);
  await side.locator(".release-notice-secondary").click();
  await side.evaluate(() => render());
  await expect(side.locator(".release-notice-content")).toContainText("1.6.9");
  await side.locator(".release-notice-primary").click();
  await expect(side.locator(".release-notice-overlay")).toHaveCount(0);
  await expect.poll(() => side.evaluate(async () => (await chrome.storage.local.get("bilitato_last_seen_version")).bilitato_last_seen_version)).toBe(manifest.version);
  await side.reload();
  await expect(side.locator("[data-nav=summary]")).toBeVisible();
  await expect(side.locator(".release-notice-overlay")).toHaveCount(0);
});

test("sidepanel generates, edits, exports and reopens a map without mixing parts", async ({ browserContext }) => {
  const { page, mapPrompts } = await mapFixture(browserContext);
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="summary"]').click();
  await mapAction(side, "toggle").click();
  await mapAction(side, "generate").click();
  const node = side.locator("[data-map-node]").first();
  await node.click({ timeout: 8000 });
  await page.locator("video").evaluate(video => { video.currentTime = 8; });
  await side.locator("[data-map-reference]").first().click();
  await expect(page.locator("video")).toHaveJSProperty("currentTime", 0);
  await mapAction(side, "edit").click({ timeout: 4000 });
  await side.locator(".bm-details input").fill("我的果树笔记");
  await mapAction(side, "save").click();
  await expect(node).toContainText("我的果树笔记");
  for (const format of ["md", "svg", "png"]) {
    await side.getByLabel("导出格式").selectOption(format);
    const [download] = await Promise.all([
      side.waitForEvent("download", { timeout: 6000 }),
      mapAction(side, "export").click()
    ]);
    expect(download.suggestedFilename()).toBe("果园课程." + format);
    const data = await readFile(await download.path());
    if (format === "png") expect(data.subarray(0, 8).toString("hex")).toBe("89504e470d0a1a0a");
    else expect(data.toString()).toContain("我的果树笔记");
  }
  await mapAction(side, "expand").click();
  const overlay = page.locator("#__bilitato_map_overlay__");
  await expect(overlay.locator(".bm-scene svg")).toBeVisible();
  await mapAction(overlay, "close").click();
  await page.locator("#part-two").click();
  await readSubtitle(side, 2);
  await side.locator('[data-nav="summary"]').click();
  await expect(side.getByText("我的果树笔记")).toHaveCount(0);
  await page.goBack();
  await readSubtitle(side, 1);
  await side.locator('[data-nav="summary"]').click();
  if (!(await node.isVisible())) await mapAction(side, "toggle").click();
  await expect(node).toContainText("我的果树笔记");
  expect(mapPrompts).toHaveLength(1);
});

for (const surface of ["embedded", "sidepanel"]) test("provider menu stays usable during a settings refresh in " + surface, async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
  await root.getByRole("button", { name: "设置", exact: true }).first().click();
  const menu = root.locator(surface === "embedded" ? "#settings-provider-select" : '[data-target-select="setting-provider"]');
  await menu.locator(".custom-select-trigger").click();
  const option = menu.locator('[data-value="modelscope"]');
  await expect(option).toBeVisible();
  await browserContext.serviceWorkers()[0].evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, themeMode: "dark", model: "updated-model" } });
  });
  await expect(root.locator(surface === "embedded" ? "#settings-theme-mode" : "#setting-theme-mode")).toHaveValue("dark");
  if (surface === "embedded") {
    await page.locator(".bpx-player-ctrl-subtitle").evaluate(button => button.click());
    await expect(option).toBeVisible();
    await page.locator(".bpx-player-video-area").click();
    await expect(option).toBeHidden();
    await menu.locator(".custom-select-trigger").click();
  }
  await expect(option).toBeVisible();
  await option.click();
  await expect(menu.locator(".current-value")).toContainText(/ModelScope|魔搭/i);
});

async function openSideWithSubtitle(context) {
  const { page, panel } = await openVideo(context);
  await readSubtitle(panel, 1);
  const side = await openSidePanel(context, page);
  await expect.poll(() => side.evaluate(() => getActiveCid())).toBe(120011);
  return { page, side, worker: context.serviceWorkers()[0] };
}

test("sidepanel regression: summary-only mode and cached result survive switching back to embedded", async ({ browserContext }) => {
  const { page, panel, generationRequests } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const side = await openSidePanel(browserContext, page);
  await expect(panel).toBeHidden();
  await side.getByRole("button", { name: "总结", exact: true }).click();
  await side.getByRole("button", { name: "选择生成内容" }).click();
  await side.getByRole("button", { name: "仅生成总结", exact: true }).click();
  await expect(side.locator(".summary-result-text")).toHaveText(summaries[1]);
  await expect(side.getByText("尚未生成分段")).toBeVisible();
  await side.getByRole("button", { name: "切换回内嵌插件" }).click();
  await expect(panel).toBeVisible();
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  await page.locator("#part-two").click();
  await readSubtitle(panel, 2);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.locator(".summary-generation-primary")).toHaveText("仅生成总结");
  await expect(panel.locator(".summary-result-text")).toHaveCount(0);
  expect(generationRequests).toEqual(["summary"]);
});

test("sidepanel regression: download errors only appear for the originating tab and part", async ({ browserContext }) => {
  const { page, side, worker } = await openSideWithSubtitle(browserContext);
  const source = await side.evaluate(() => ({ tabId: state.tabId, routeKey: getDownloadRouteKey() }));
  expect(source.routeKey).toBeTruthy();
  await page.locator("#part-two").click();
  await readSubtitle(side, 2);
  const current = await side.evaluate(() => ({ tabId: state.tabId, routeKey: getDownloadRouteKey() }));
  expect(current.routeKey).not.toBe(source.routeKey);
  const notify = (target, text) => worker.evaluate(async message => {
    await chrome.runtime.sendMessage(message).catch(() => {});
  }, { action: "DOWNLOAD_INTERRUPTED", ...target, text });
  await notify(source, "旧分 P 的下载错误");
  await notify({ ...current, tabId: current.tabId + 1 }, "其他标签页的下载错误");
  await expect(side.locator(".toast")).toHaveCount(0);
  await notify(current, "下载被服务器拒绝");
  await expect(side.locator(".toast")).toHaveText("下载被服务器拒绝");
});

test("sidepanel regression: switches tabs without leaking a draft and restores the old embedded panel", async ({ browserContext }) => {
  const { page, side, worker } = await openSideWithSubtitle(browserContext);
  const oldPanel = page.locator("#__bili_ai_plugin_root__");
  await expect(oldPanel).toBeHidden();
  await side.getByRole("button", { name: "聊天", exact: true }).click();
  await side.locator("#chat-input").fill("第一个标签页的未发送问题");
  const next = await browserContext.newPage();
  await next.goto(videoUrl + "?p=2");
  const nextPanel = next.locator("#__bili_ai_plugin_root__");
  await readSubtitle(nextPanel, 2);
  const nextId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, next.url());
  await side.evaluate(id => {
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = options => options.active ? chrome.tabs.get(id).then(tab => [tab]) : query(options);
    return refreshState();
  }, nextId);
  await expect(side.locator("#chat-input")).toHaveValue("");
  await expect(oldPanel).toBeVisible();
  await expect(nextPanel).toBeHidden();
  await readSubtitle(side, 2);
  await side.close();
  await expect(nextPanel).toBeVisible();
});

test("sidepanel regression: rejects other parts' summary updates and clears", async ({ browserContext }) => {
  const { side, worker } = await openSideWithSubtitle(browserContext);
  await side.evaluate(() => {
    state.activePage = "summary";
    state.tabState.taskStatus = { summary: "processing" };
    render();
  });
  const send = (cid, clear = false) => worker.evaluate(async ({ cid, clear }) => {
    const draft = { bvid: "BV1a23456789", cid, text: "草稿" + cid, updatedAt: Date.now() };
    await chrome.runtime.sendMessage({ action: clear ? "SUMMARY_STREAM_CLEAR" : "SUMMARY_STREAM_UPDATE",
      bvid: draft.bvid, cid, draft }).catch(() => {});
    if (clear) await chrome.storage.local.remove("summaryDraft_bv1a23456789");
    else await chrome.storage.local.set({ summaryDraft_bv1a23456789: draft });
  }, { cid, clear });
  await send(120011);
  await expect(side.locator(".summary-result-text")).toHaveText("草稿120011");
  await expect(side.locator(".summary-feedback")).toHaveCount(0);
  await send(120012);
  await send(120012, true);
  await expect(side.locator(".summary-result-text")).toHaveText("草稿120011");
  await send(120011, true);
  await expect.poll(() => side.evaluate(() => state.summaryStreamDraft)).toBeNull();
});

test("sidepanel regression: slow bootstrap survives polling after a part switch", async ({ browserContext }) => {
  const { side, page } = await openSideWithSubtitle(browserContext);
  await side.evaluate(() => {
    const send = chrome.runtime.sendMessage.bind(chrome.runtime);
    chrome.runtime.sendMessage = async (message, ...rest) => {
      const result = await send(message, ...rest);
      if (message.action === "GET_BOOTSTRAP") await new Promise(resolve => setTimeout(resolve, 1800));
      return result;
    };
  });
  await page.locator("#part-two").click();
  await expect(side.getByText(subtitles[2], { exact: true })).toBeVisible({ timeout: 12000 });
  expect(await side.evaluate(() => getActiveCid())).toBe(120012);
});

test("sidepanel regression: aborts chat on the original tab and keeps the panel open on another tab", async ({ browserContext }) => {
  const { side, worker } = await openSideWithSubtitle(browserContext);
  const next = await browserContext.newPage();
  await next.goto(videoUrl + "?p=2");
  await next.locator("#__bili_ai_plugin_root__").waitFor();
  const nextId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, next.url());
  const [originalId, messages, closed] = await side.evaluate(async nextId => {
    const originalId = state.tabId;
    const messages = [];
    let closed = false;
    window.close = () => { closed = true; };
    chrome.runtime.connect = () => ({
      onMessage: { addListener() {} }, onDisconnect: { addListener() {} },
      postMessage: m => messages.push([m.action, m.tabId]), disconnect() {}
    });
    startChatStream("测试跨标签页停止");
    state.openedDuringWideMode = originalId;
    const query = chrome.tabs.query.bind(chrome.tabs);
    chrome.tabs.query = options => options.active ? chrome.tabs.get(nextId).then(tab => [tab]) : query(options);
    await refreshState();
    return [originalId, messages, closed];
  }, nextId);
  expect(messages).toEqual([["RUN_CHAT_STREAM", originalId], ["ABORT_CHAT_STREAM", originalId]]);
  expect(closed).toBe(false);
});

test("sidepanel regression: closes only on a confirmed exit after automatic wide opening", async ({ browserContext }) => {
  const { side } = await openSideWithSubtitle(browserContext);
  const closes = await side.evaluate(async () => {
    const send = chrome.tabs.sendMessage.bind(chrome.tabs);
    let closed = 0;
    window.close = () => { closed++; };
    const results = [];
    for (const layout of [{ wide: true }, { wide: false }, { wide: true, autoOpened: true },
      null, { wide: false, fullscreen: true }, { wide: false }]) {
      chrome.tabs.sendMessage = async (id, message) => {
        if (message.command !== "get-player-layout") return send(id, message);
        if (!layout) throw new Error("No receiving end");
        return { ok: true, ...layout };
      };
      await refreshState();
      results.push(closed);
    }
    return results;
  });
  expect(closes).toEqual([0, 0, 0, 0, 0, 1]);
});

test("non-video side panel saves settings and opens Bilibili from video tools", async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  const panel = await browserContext.newPage();
  await panel.setViewportSize({ width: 320, height: 720 });
  await panel.addInitScript(() => {
    chrome.tabs.query = async () => [{ id: 123 }];
  });
  await panel.goto(new URL("/sidepanel.html", worker.url()).href);
  await expect(panel.locator("#setting-provider")).toHaveValue("openai");
  await expect(panel.locator("#setting-model-select option").first()).toBeAttached();
  await expect(panel.locator("#feedback-content")).toBeAttached();
  await expect(panel.locator(".side-mode-btn")).toBeHidden();
  for (const [action, text] of [["open-setup-guide", "主模型配置"], ["open-announcements", "ModelScope 免费额度机制更新"]]) {
    await panel.locator(`[data-action="${action}"]`).click();
    const dialog = panel.getByRole("dialog");
    await expect(dialog).toContainText(text);
    await dialog.getByRole("button", { name: "关闭" }).click();
    await expect(dialog).toHaveCount(0);
  }
  await panel.locator("#setting-api-key").fill("new-test-key");
  await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("settings")).settings.apiKey)).toBe("new-test-key");
  for (const nav of ["CC", "summary", "chat", "real", "copy", "export"]) {
    await panel.locator(`[data-nav="${nav}"]`).click();
    await expect(panel.getByText("请打开B站页面试试哦")).toBeVisible();
    await expect(panel.getByRole("button", { name: "打开B站" })).toBeVisible();
  }
  await browserContext.route("https://www.bilibili.com/", route => route.fulfill({ body: "Bilibili" }));
  const opened = browserContext.waitForEvent("page");
  await panel.getByRole("button", { name: "打开B站" }).click();
  await expect(await opened).toHaveURL("https://www.bilibili.com/");
  await panel.locator('[data-nav="settings"]').click();
  await expect(panel.locator("#setting-api-key")).toHaveValue("new-test-key");
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`tests the current ModelScope connection in ${surface}`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(async () => {
      const { settings } = await chrome.storage.local.get("settings");
      const model = "Qwen/Qwen3.8-Flash-Next";
      await chrome.storage.local.set({ settings: {
        ...settings, provider: "modelscope", model, apiKey: "", providerModels: { modelscope: model }
      } });
      const originalFetch = globalThis.fetch;
      globalThis.fetch = async (url, options) => {
        if (new URL(url).hostname !== "api-inference.modelscope.cn") return originalFetch(url, options);
        const body = JSON.parse(options.body);
        if (options.headers.Authorization === "Bearer e2e-invalid") {
          return Response.json({ error: { message: "e2e-invalid" } }, { status: 401 });
        }
        if (options.headers.Authorization !== "Bearer e2e-valid" || body.model !== model) {
          return Response.json({ error: { message: "Invalid model" } }, { status: 400 });
        }
        return Response.json({ choices: [{ message: { content: "OK" } }] });
      };
    });
    const { page, panel } = await openVideo(browserContext);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await root.getByRole("button", { name: "设置", exact: true }).first().click();
    const button = root.getByRole("button", { name: "测试连接", exact: true });
    const key = root.locator(surface === "embedded" ? "#settings-api-key" : "#setting-api-key");
    await expect(button).toBeVisible();
    await key.fill("e2e-invalid");
    await button.click();
    await expect(root.getByText("密钥验证失败，请检查或重新生成 ModelScope Token。")).toBeVisible();
    await key.fill("e2e-valid");
    await expect(root.getByText("测试会调用当前模型一次，可能消耗额度。")).toBeVisible();
    await button.click();
    await expect(root.getByText("测试通过，当前密钥和模型可以调用。")).toBeVisible();
    if (surface === "sidepanel") {
      await root.locator("#setting-provider").selectOption("openai", { force: true });
    } else {
      await expect.poll(() => worker.evaluate(async () => (await chrome.storage.local.get("settings")).settings.apiKey)).toBe("e2e-valid");
      await root.locator("#settings-provider-select .custom-select-trigger").click();
      await root.locator('#settings-provider-select [data-value="openai"]').click();
    }
    await expect(button).toBeHidden();
  });

  test(`edits origin-bound custom headers in collapsed advanced settings (${surface})`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(async () => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: {
        ...settings, provider: "custom", customBaseUrl: "https://example.org/v1",
        customModel: "test-model", model: "test-model", providerModels: { custom: "test-model" }
      } });
    });
    const { page, panel } = await openVideo(browserContext);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await root.getByRole("button", { name: "设置", exact: true }).first().click();
    const advanced = root.locator("details.custom-provider-advanced");
    await expect(advanced.locator("summary")).toBeVisible();
    await expect(advanced).not.toHaveAttribute("open", "");
    const baseUrl = root.locator(surface === "embedded" ? "#settings-base-url" : "#setting-base-url");
    await expect(baseUrl).toBeVisible();
    await expect(root.locator('[data-action$="authorize-custom-origin"]')).toBeVisible();
    await advanced.locator("summary").click();
    await advanced.locator("[data-custom-header-add]").click();
    await advanced.locator("[data-custom-header-name]").fill("x-opencode-session");
    const value = advanced.locator("[data-custom-header-value]");
    await expect(value).toHaveAttribute("type", "password");
    await value.fill("{{sessionId}}");
    const saved = () => worker.evaluate(async () => (await chrome.storage.local.get("settings")).settings.customHeaders);
    await expect.poll(saved).toEqual([{ name: "x-opencode-session", value: "{{sessionId}}" }]);
    await baseUrl.fill("https://other.example/v1");
    await baseUrl.blur();
    await expect(value).toHaveCount(0);
    await expect.poll(saved).toEqual([]);
  });
}

for (const surface of ["embedded", "sidepanel"]) test(`reuses the custom session header for two chat turns on the same part (${surface})`, async ({ browserContext }) => {
  await browserContext.serviceWorkers()[0].evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: {
      ...settings, provider: "custom", customBaseUrl: "https://api.openai.com/v1",
      customHeadersOrigin: "https://api.openai.com", customModel: "test-model",
      customHeaders: [{ name: "x-opencode-session", value: "{{sessionId}}" }]
    } });
  });
  const ids = [];
  const { page, panel: embedded } = await openVideo(browserContext, { configureRoutes: async () => {
    await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
      ids.push(route.request().headers()["x-opencode-session"]);
      const chunk = JSON.stringify({ choices: [{ delta: { content: "answer" + ids.length } }] });
      return route.fulfill({ contentType: "text/event-stream", body: `data: ${chunk}\n\ndata: [DONE]\n\n` });
    });
  } });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "聊天", exact: true }).click();
  for (const turn of [1, 2]) {
    if (surface === "sidepanel" && turn === 2) {
      const input = panel.locator("#chat-input");
      await input.focus();
      expect(await panel.evaluate(() => {
        render();
        return document.activeElement?.id;
      })).toBe("chat-input");
    }
    await panel.locator("#chat-input").fill("question" + turn);
    await panel.getByRole("button", { name: "发送", exact: true }).click();
    await expect(panel.locator(".chat-item.assistant").last()).toHaveText("answer" + turn);
  }
  expect(ids[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(ids).toHaveLength(2);
  expect(ids[1]).toBe(ids[0]);
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`saves isolated custom ASR settings in ${surface}`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(async () => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, groqApiKey: "keep-groq" } });
    });
    const { page, panel } = await openVideo(browserContext);
    const root = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await root.getByRole("button", { name: "设置", exact: true }).first().click();
    const prefix = surface === "embedded" ? "settings" : "setting";
    const select = root.locator(`#${prefix}-asr-provider`);
    const dropdown = root.locator(`#${prefix}-asr-provider + .custom-select-container`);
    await expect(dropdown.locator(".custom-option").last()).toContainText("自定义 ASR");
    await select.selectOption("custom_asr", { force: true });
    const url = root.locator(`#${prefix}-custom-asr-base-url`);
    const model = root.locator(`#${prefix}-custom-asr-model`);
    const key = root.locator(`#${prefix}-custom-asr-key`);
    await expect(url).toBeVisible();
    const bounds = await Promise.all([url, key, model, root.locator('[data-action$="authorize-custom-asr-origin"]'), dropdown.locator(".custom-select-trigger")].map(field => field.boundingBox()));
    expect(bounds[0].y).toBeLessThan(bounds[1].y);
    expect(bounds[1].y).toBeLessThan(bounds[2].y);
    for (const box of bounds) {
      expect(Math.abs(box.width - bounds[0].width)).toBeLessThan(2);
      expect(Math.abs(box.x - bounds[0].x)).toBeLessThan(2);
    }
    await url.fill("http://localhost:8000/v1");
    await model.fill("local-whisper");
    await key.fill("test-asr-only");
    await key.blur();
    const saved = () => worker.evaluate(async () => {
      const { settings: s } = await chrome.storage.local.get("settings");
      return [s.asrProvider, s.customAsrBaseUrl, s.customAsrModel, s.customAsrApiKey, s.groqApiKey];
    });
    await expect.poll(saved).toEqual(["custom_asr", "http://localhost:8000/v1", "local-whisper", "test-asr-only", "keep-groq"]);
    if (surface === "sidepanel") {
      await root.evaluate(() => {
        chrome.permissions.request = async ({ origins }) => {
          window.asrGrant = { origins, active: navigator.userActivation.isActive };
          return true;
        };
      });
      await root.locator('[data-action="authorize-custom-asr-origin"]').click();
      expect(await root.evaluate(() => window.asrGrant)).toEqual({ origins: ["http://localhost:8000/*"], active: true });
    }
    await url.fill("https://other.example/v1");
    await url.blur();
    await expect(key).toHaveValue("");
    await expect.poll(saved).toEqual(["custom_asr", "https://other.example/v1", "local-whisper", "", "keep-groq"]);
  });
}

test("keeps a custom text model across side panel autosaves", async ({ browserContext }) => {
  const { page } = await openVideo(browserContext);
  const panel = await openSidePanel(browserContext, page);
  const worker = browserContext.serviceWorkers()[0];
  await panel.locator('[data-nav="settings"]').first().click();
  await panel.locator("#setting-model-select").selectOption("custom", { force: true });
  const input = panel.locator("#setting-model");
  await input.fill("user-");
  await worker.evaluate(() => chrome.storage.local.set({
    summaryDraft_bv1z23456789: { bvid: "BV1z23456789", cid: 9900, text: "其他视频", updatedAt: Date.now() }
  }));
  const saved = () => worker.evaluate(async () => (await chrome.storage.local.get("settings")).settings.providerModels?.openai);
  await expect.poll(saved).toBe("user-");
  await input.pressSequentially("chosen-model", { delay: 100 });
  await expect(input).toHaveValue("user-chosen-model");
  await input.blur();
  await expect.poll(saved).toBe("user-chosen-model");
  await panel.reload();
  await panel.locator('[data-nav="settings"]').first().click();
  await expect(panel.locator("#setting-model")).toHaveValue("user-chosen-model");
});

test("requests custom origin directly from the side panel click and allows retry", async ({ browserContext }) => {
  const { page } = await openVideo(browserContext);
  const panel = await openSidePanel(browserContext, page);
  await panel.locator('[data-nav="settings"]').first().click();
  await panel.locator("#setting-provider").selectOption("custom", { force: true });
  await panel.locator("#setting-base-url").fill("http://127.0.0.1:8899/v1");
  await panel.evaluate(() => {
    window.requests = [];
    chrome.permissions.request = async ({ origins }) => {
      window.requests.push({ origins, active: navigator.userActivation.isActive });
      return window.requests.length > 1;
    };
  });
  const grant = panel.locator('[data-action="authorize-custom-origin"]');
  await grant.click();
  await expect(panel.getByText(/本次未完成授权/).first()).toBeVisible();
  await grant.click();
  await expect(panel.getByText("域名授权成功").first()).toBeVisible();
  const request = { origins: ["http://127.0.0.1:8899/*"], active: true };
  expect(await panel.evaluate(() => window.requests)).toEqual([request, request]);
});

for (const surface of ["embedded", "sidepanel", "language menu"]) {
test(`keeps the original after invalid translation and retries via ${surface}`, async ({ browserContext }) => {
  let calls = 0;
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
        const content = ++calls <= 2 ? "[]" : '["Translated in side panel"]';
        return route.fulfill({ json: { choices: [{ message: { content }, finish_reason: "stop" }] } });
      });
    }
  });
  await readSubtitle(panel, 1);
  const sidepanel = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
  const translate = async () => {
    await sidepanel.getByRole("button", { name: "切换字幕语言" }).click();
    await (surface === "embedded" ? page : sidepanel).locator('[data-language-id="translate:en"] .subtitle-ai-tag').click();
  };
  await translate();
  const retry = sidepanel.getByRole("button", { name: "重试翻译" });
  await expect(sidepanel.locator(".cc-transcribe-status")).toHaveText("翻译失败");
  await expect(sidepanel.locator('[aria-label="重试翻译"] + .cc-language-btn')).toBeVisible();
  await expect(sidepanel.getByText(/模型返回的译文|已切换字幕语言/)).toHaveCount(0);
  await expect(sidepanel.getByText(subtitles[1], { exact: true })).toBeVisible();
  if (surface === "language menu") await translate();
  else await retry.click();
  await expect(sidepanel.getByText("Translated in side panel", { exact: true })).toBeVisible();
  await expect(retry).toHaveCount(0);
  expect(calls).toBe(3);
});
}

test("keeps settings navigation visible and synced with the current section", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  async function checkNavigation(surface) {
    await surface.getByRole("button", { name: "设置", exact: true }).click();
    const nav = surface.getByRole("navigation", { name: "设置分组" });
    const scroller = surface.locator(".settings-scroll-body");
    const start = await nav.boundingBox();
    expect(start).not.toBeNull();
    for (const name of ["转录", "显示", "个性化", "更多", "模型"]) {
      const button = nav.getByRole("button", { name, exact: true });
      await button.click();
      await expect(button).toHaveAttribute("aria-current", "location");
      expect((await nav.boundingBox()).y).toBeCloseTo(start.y);
    }
    await scroller.evaluate(element => {
      const section = element.querySelector('[data-settings-section="display"]');
      element.scrollTop += section.getBoundingClientRect().top - element.getBoundingClientRect().top + 2;
    });
    await expect(nav.getByRole("button", { name: "显示", exact: true })).toHaveAttribute("aria-current", "location");
    const hint = "有 B 站原生章节时，AI 分段仅在总结面板显示。";
    const info = surface.getByRole("img", { name: hint });
    const tooltip = surface.locator("#button-tooltip, #side-ui-tooltip");
    await expect(surface.getByText(hint, { exact: true })).toHaveCount(0);
    await info.hover();
    await expect(tooltip).toHaveText(hint);
    await nav.hover();
    await expect(tooltip).toHaveCount(0);
    await info.focus();
    await expect(tooltip).toHaveText(hint);
    await info.blur();
    await expect(tooltip).toHaveCount(0);
  }
  await checkNavigation(panel);
  const sidepanel = await openSidePanel(browserContext, page);
  await checkNavigation(sidepanel);
  await sidepanel.setViewportSize({ width: 420, height: 1280 });
  const nav = sidepanel.getByRole("navigation", { name: "设置分组" });
  await nav.getByRole("button", { name: "个性化" }).click();
  await expect(nav.getByRole("button", { name: "个性化" })).toHaveAttribute("aria-current", "location");
  await nav.getByRole("button", { name: "更多" }).click();
  await expect(nav.getByRole("button", { name: "更多" })).toHaveAttribute("aria-current", "location");
});

for (const surface of ["embedded", "sidepanel"]) test(`keeps the ${surface} prompt and its selection when settings refresh during editing`, async ({ browserContext }) => {
  const { page, panel: embedded } = await openVideo(browserContext);
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  const prefix = surface === "embedded" ? "settings" : "setting";
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const promptMode = panel.locator(`[data-target-select="${prefix}-prompt-mode"]`);
  await promptMode.locator(".custom-select-trigger").click();
  await promptMode.locator('[data-value="custom"]').click();
  const prompt = panel.locator(`#${prefix}-prompt-summary`);
  await prompt.fill("保留这段还在编辑的提示词");
  await prompt.evaluate((textarea) => textarea.setSelectionRange(2, 5));
  const editor = await prompt.elementHandle();
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async () => {
    const { settings, providers } = await chrome.storage.local.get(["settings", "providers"]);
    await chrome.storage.local.set({
      settings: { ...settings, themeMode: "dark" },
      providers: { ...providers, openai: { ...providers?.openai, models: ["e2e-refreshed-model"] } }
    });
  });
  await expect.poll(() => worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    const response = await chrome.tabs.sendMessage(tab.id, {
      action: "SIDE_PANEL_CONTENT_ACTION",
      command: "get-settings-ui-options"
    });
    return response?.providerModels?.openai || [];
  }, videoUrl)).toContain("e2e-refreshed-model");
  expect(await editor.evaluate((textarea) => ({
    focused: textarea.getRootNode().activeElement === textarea,
    selection: [textarea.selectionStart, textarea.selectionEnd],
    value: textarea.value
  }))).toEqual({ focused: true, selection: [2, 5], value: "保留这段还在编辑的提示词" });
  await prompt.blur();
  await expect.poll(() => worker.evaluate(async () => (await chrome.storage.sync.get("promptSettings")).promptSettings.custom.summary)).toBe("保留这段还在编辑的提示词");
});

for (const surface of ["embedded", "sidepanel"]) {
  for (const [provider, status, message, title] of [
    ["gemini", 400, "API key not valid. Please pass a valid API key.", "API Key 无效"],
    ["custom", 400, "The supported API model names are deepseek-flash, deepseek-pro, but you passed deepseek.", "模型 ID 不可用"],
    ["openai", 429, "You have no credits remaining. Add credits to continue using the API.", "账号额度已用尽"]
  ]) test(`guides users after ${provider} model errors (${surface})`, async ({ browserContext }) => {
    await browserContext.serviceWorkers()[0].evaluate(async provider => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, provider,
        model: provider === "gemini" ? "gemini-3.8-flash" : "gpt-4o-mini",
        customBaseUrl: "https://api.openai.com/v1", customModel: "deepseek" } });
    }, provider);
    let hits = 0;
    const { page, panel: embedded } = await openVideo(browserContext, { configureRoutes: async () => {
      await browserContext.route(/^https:\/\/(api\.openai\.com|generativelanguage\.googleapis\.com)\//, route => {
        hits++;
        return route.fulfill({ status, json: { error: { message, code: status === 429 ? "insufficient_quota" : status } } });
      });
    } });
    const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
    await readSubtitle(panel, 1);
    await requestSummary(panel);
    await expect(panel.getByText(title, { exact: true }).first()).toBeVisible({ timeout: 12000 });
    expect(hits).toBeGreaterThan(0);
    await expect(panel.getByRole("button", { name: "重试", exact: true }).first()).toBeEnabled();
    await panel.locator('[data-action="goto-setup-guide"]').first().click();
    await expect(panel.locator(surface === "embedded" ? "#settings-api-key" : "#setting-api-key")).toBeVisible();
  });
}

async function setupLocalAsr(browserContext, provider = "custom_asr") {
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async ({ lines, provider }) => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, asrProvider: provider,
      groqApiKey: provider === "groq" ? "e2e" : "", siliconFlowApiKey: provider === "siliconflow" ? "e2e" : "",
      customAsrBaseUrl: "http://localhost:8000/v1", customAsrModel: "asr-test", customAsrApiKey: "" } });
    const contains = chrome.permissions.contains.bind(chrome.permissions);
    chrome.permissions.contains = async arg => arg.origins?.includes("http://localhost:8000/*") || contains(arg);
    globalThis.asrCalls = [];
    globalThis.cloudAudio = [];
    globalThis.downloads = [];
    const original = globalThis.fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("/rpc/upsert_video_cache_controlled")) {
        const row = JSON.parse(init.body).p_payload;
        if (row.raw_subtitle) globalThis.cloudAudio.push([row.bvid, row.cid, row.raw_subtitle[0].text]);
        return Response.json(true);
      }
      if (String(url).includes("api.groq.com/openai/v1/models")) return Response.json({ data: [] });
      if (String(url).includes("e2e.bilivideo.com")) {
        globalThis.downloads.push(String(url));
        if (globalThis.failCdn === "all" || (globalThis.failCdn && !String(url).includes("/backup/"))) {
          return new Response(null, { status: 503 });
        }
        globalThis.downloadedAudio = String(url);
        const fixture = /12001([12])\.m4s/.exec(String(url));
        const part = Number(fixture?.[1] || 0);
        const samples = new Int16Array(32000);
        for (let i = 0; i < samples.length; i++) samples[i] = Math.round(16000 * Math.sin(Math.PI * part * i / 8));
        const header = new Uint8Array(44);
        const view = new DataView(header.buffer);
        for (const [offset, value] of [[0, "RIFF"], [8, "WAVEfmt "], [36, "data"]]) header.set(new TextEncoder().encode(value), offset);
        for (const [offset, value] of [[4, samples.byteLength + 36], [16, 16], [24, 16000], [28, 32000], [40, samples.byteLength]]) view.setUint32(offset, value, true);
        for (const [offset, value] of [[20, 1], [22, 1], [32, 2], [34, 16]]) view.setUint16(offset, value, true);
        return new Response(new Blob([header, samples]), { headers: { "Content-Type": "audio/wav" } });
      }
      if (/localhost:8000|api\.groq\.com|api\.siliconflow\.cn/.test(String(url))) {
        globalThis.asrCalls.push([String(url), init?.body?.get("model"), new Headers(init?.headers).has("authorization")]);
        const buffer = await init.body.get("file").arrayBuffer();
        const samples = new Int16Array(buffer, 44);
        const part = [1, 2].find(p => samples.length === 32000 && samples.every((value, i) =>
          value === Math.round(16000 * Math.sin(Math.PI * p * i / 8))));
        if (!part) return Response.json({ error: "Unexpected audio" }, { status: 400 });
        globalThis.uploadedPart = part;
        if (globalThis.holdAsr) await globalThis.holdAsr;
        return Response.json({ text: lines[part], segments: [{ start: 0, end: 5, text: lines[part] }] });
      }
      return original(url, init);
    };
  }, { lines: subtitles, provider });
}

async function routePlayer(context) {
  await context.route("**/x/player/pagelist?**", route => route.fulfill({
    headers: { "Access-Control-Allow-Origin": "https://www.bilibili.com", "Access-Control-Allow-Credentials": "true" },
    json: { code: 0, data: [{ page: 1, cid: 120011 }, { page: 2, cid: 120012 }] }
  }));
  await context.route("**/x/player/playurl?**", route => {
    const params = new URL(route.request().url()).searchParams;
    const data = { dash: { video: [], audio: [{ id: 30280, bandwidth: 128000,
      baseUrl: `https://e2e.bilivideo.com/${params.get("cid")}.m4s`,
      backupUrl: [`https://e2e.bilivideo.com/backup/${params.get("cid")}.m4s`] }] } };
    const callback = params.get("callback");
    return callback ? route.fulfill({ contentType: "application/javascript", body: `${callback}(${JSON.stringify({ code: 0, data })})` })
      : route.fulfill({ json: { code: 0, data } });
  });
}

async function openDownloadFixture(browserContext, media = {}) {
  const { createServer } = await import("node:http");
  const bytes = Buffer.from("000000146674797069736f6d0000000069736f6d000000086d646174", "hex");
  let transfers = 0;
  const server = createServer((req, res) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Headers", "*");
    res.setHeader("Content-Type", "video/mp4");
    if (media[req.url]) {
      if (req.url !== "/ok") res.setHeader("Content-Type", "audio/mp4");
      return res.end(media[req.url]);
    }
    if (req.url === "/intermittent") {
      if (req.headers.range || ++transfers % 2) return res.end(bytes);
      if (transfers % 4 === 2) res.setHeader("Content-Type", "text/html");
      return res.end("<html>CDN link temporarily unavailable</html>");
    }
    if (req.url === "/blocked") res.writeHead(403);
    if (req.url === "/ok" || (req.url === "/changes" && req.headers.range)) return res.end(bytes);
    res.end("<!DOCTYPE html><title>expired</title>");
  });
  await new Promise(resolve => server.listen(0, "127.0.0.1", resolve));
  browserContext.once("close", () => server.close());
  const base = "http://localhost:" + server.address().port;
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, sentryEnabled: true } });
    globalThis.originalDownload = chrome.downloads.download.bind(chrome.downloads);
    globalThis.saved = [];
    globalThis.reports = [];
    const original = fetch;
    globalThis.fetch = async (url, init) => {
      if (String(url).includes("sentry.io")) {
        globalThis.reports.push(String(init?.body));
        return new Response("{}");
      }
      return original(url, init);
    };
    chrome.downloads.download = async ({ url, filename }) => {
      const data = await (await fetch(url)).arrayBuffer();
      globalThis.saved.push({ filename, blob: url.startsWith("blob:"), bytes: Array.from(new Uint8Array(data)) });
      throw new Error("User cancelled");
    };
  });
  await expect(worker.evaluate(async base => {
    const result = await fetch(base + "/ok", { headers: { Range: "bytes=0-511" } });
    return result.status;
  }, base)).resolves.toBe(200);
  const { page, panel } = await openVideo(browserContext, {
    configureRoutes: async () => {
      await browserContext.route(base + "/**", route => route.continue());
      await browserContext.route("**/x/player/playurl?**", route => {
        const params = new URL(route.request().url()).searchParams;
        const qn = Number(params.get("qn")) || 80;
        const data = { quality: qn, accept_quality: [80, 64], accept_description: ["1080P", "720P"],
          dash: {
            video: [{ id: 80, codecid: 7, codecs: "avc1", baseUrl: base + "/bad" },
              { id: 64, codecid: 7, codecs: "avc1", baseUrl: base + "/ok" }],
            audio: [{ id: 30280, bandwidth: 192000, baseUrl: base + "/bad" },
              { id: 30232, bandwidth: 128000, baseUrl: base + "/changes" },
              { id: 30216, bandwidth: 64000, baseUrl: base + "/blocked", backupUrl: [base + "/ok"] }]
          }
        };
        if (params.get("platform") === "html5") {
          delete data.dash;
          data.durl = [{ url: base + (qn === 80 ? "/blocked" : "/ok") }];
        }
        const callback = params.get("callback");
        return callback ? route.fulfill({ contentType: "application/javascript", body: callback + "(" + JSON.stringify({ code: 0, data }) + ")" })
          : route.fulfill({ json: { code: 0, data } });
      });
    }
  });
  await readSubtitle(panel, 1);
  return { page, panel, worker, bytes, base };
}

for (const mode of ["quality", "compat", "audio", "switch"]) test("media download exits stalled stream loading and ignores late results " + mode, async ({ browserContext }) => {
  const { page, panel, worker } = await openDownloadFixture(browserContext);
  const tabId = await worker.evaluate(async url => (await chrome.tabs.query({ url }))[0].id, page.url());
  await worker.evaluate(async tabId => {
    await chrome.scripting.executeScript({
      target: { tabId },
      func: () => {
        const original = chrome.runtime.sendMessage.bind(chrome.runtime);
        chrome.runtime.sendMessage = (msg, ...args) => {
          if (msg.action !== "GET_COMPAT_PLAYURL" || globalThis.releaseStream) return original(msg, ...args);
          return new Promise(resolve => {
            globalThis.releaseStream = () => resolve({ ok: true, streams: [], qualities: [] });
          });
        };
      }
    });
  }, tabId);
  if (mode === "quality") await page.route("**/x/player/playurl?**", route => route.abort());
  await panel.getByRole("button", { name: "导出", exact: true }).click();
  await page.locator(mode === "audio" ? '[data-action="download-audio"]' : '[data-action="download-video"]').click();
  if (mode !== "audio") await page.locator('[data-download-mode="' + (mode === "switch" ? "compat" : mode) + '"]').click();
  await expect(page.getByText(/正在拉取当前视频/)).toBeVisible();
  const retry = page.getByRole("button", { name: "重新获取", exact: true });
  if (mode === "switch") {
    await worker.evaluate(tabId => chrome.scripting.executeScript({
      target: { tabId }, func: () => {
        history.replaceState(null, "", "?p=2");
        globalThis.releaseStream();
      }
    }), tabId);
    await expect(page.getByText(/正在拉取当前视频/)).toHaveCount(0);
    await expect(page.locator(".compat-video-download-btn")).toHaveCount(0);
    expect(await worker.evaluate(() => saved)).toEqual([]);
    return;
  }
  await expect(retry).toBeVisible({ timeout: 12000 });
  await expect(page.getByText(/正在拉取当前视频/)).toHaveCount(0);
  if (mode === "quality") await page.unroute("**/x/player/playurl?**");
  await retry.click();
  const options = page.locator(mode === "quality" ? ".download-default-btn" :
    mode === "audio" ? ".compat-audio-download-btn" : ".compat-video-download-btn");
  await expect(options.nth(1)).toBeEnabled();
  await worker.evaluate(tabId => chrome.scripting.executeScript({
    target: { tabId }, func: () => globalThis.releaseStream?.()
  }), tabId);
  await expect(options.nth(1)).toBeEnabled();
  expect(await worker.evaluate(() => saved)).toEqual([]);
});

test("media download rechecks the same URL every time and never opens Save As for intermittent HTML", async ({ browserContext }) => {
  const { page, worker, base } = await openDownloadFixture(browserContext);
  const side = await openSidePanel(browserContext, page);
  const attempts = await side.evaluate(async url => {
    const results = [];
    for (let i = 0; i < 8; i++) {
      const probe = await chrome.runtime.sendMessage({ action: "PROBE_URL", payload: { url } });
      const result = await chrome.runtime.sendMessage({ action: "DOWNLOAD_STREAM", payload: { url, filename: "test.mp4" } });
      results.push([probe.status, result.unavailable ? "blocked" : result.cancelled ? "dialog" : "unknown"]);
    }
    return results;
  }, base + "/intermittent");
  expect(attempts).toEqual(Array.from({ length: 8 }, (_, i) => ["ok", i % 2 ? "blocked" : "dialog"]));
  expect(await worker.evaluate(() => [saved.length, reports])).toEqual([4, []]);
});

test("media download rejects HTML after a successful probe and uses the backup audio", async ({ browserContext }) => {
  const { page, panel, worker, bytes } = await openDownloadFixture(browserContext);
  await panel.getByRole("button", { name: "导出", exact: true }).click();
  await page.locator('[data-action="download-audio"]').click();
  const audio = page.locator(".compat-audio-download-btn");
  await expect(audio.nth(0)).toHaveText("不可用");
  await expect(audio.nth(0)).toBeDisabled();
  await expect(audio.nth(0)).toHaveCSS("background-color", "rgb(245, 245, 245)");
  await expect(audio.nth(1)).toBeEnabled();
  await audio.nth(1).click();
  await expect(audio.nth(1)).toHaveText("不可用", { timeout: 12000 });
  await expect(audio.nth(1)).toBeDisabled();
  await expect(page.locator(".download-unavailable-notice")).toBeVisible();
  expect(await worker.evaluate(() => [saved, reports])).toEqual([[], []]);
  await audio.nth(2).click();
  await expect.poll(() => worker.evaluate(() => saved)).toEqual([
    { filename: expect.stringMatching(/\.m4a$/), blob: true, bytes: Array.from(bytes) }
  ]);
});

for (const mode of ["quality", "compat", "sidepanel"]) test("media download disables only invalid options " + mode, async ({ browserContext }) => {
  const { page, panel } = await openDownloadFixture(browserContext);
  const side = mode === "sidepanel" ? await openSidePanel(browserContext, page) : null;
  await (side || panel).getByRole("button", { name: "导出", exact: true }).click();
  if (side) await side.locator('[data-menu-download="video"]').click();
  else {
    await page.locator('[data-action="download-video"]').click();
    await page.locator('[data-download-mode="' + mode + '"]').click();
  }
  const options = side ? side.locator('[data-action="download-stream"]') :
    page.locator(mode === "quality" ? ".download-default-btn" : ".compat-video-download-btn");
  await expect(options).toHaveCount(2, { timeout: 12000 });
  await expect(options.nth(1)).toBeEnabled();
  await expect(options.first()).toBeDisabled();
});

test("sidepanel DASH merges the selected audio into a single dual-track MP4", async ({ browserContext }) => {
  const media = {};
  const { page, worker } = await openDownloadFixture(browserContext, media);
  const side = await openSidePanel(browserContext, page);
  const tracks = await side.evaluate(async () => {
    const { FFmpeg } = await import("/node_modules/@ffmpeg/ffmpeg/dist/esm/index.js");
    const ffmpeg = new FFmpeg();
    await ffmpeg.load({ coreURL: chrome.runtime.getURL("node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.js") });
    try {
      const result = {};
      for (const [url, input, encoder, name] of [
        ["/ok", "color=blue:s=160x90:r=10:d=1", "libx264", "video.mp4"],
        ["/changes", "anullsrc=r=48000:cl=mono:d=1", "aac", "high.m4a"],
        ["/blocked", "anullsrc=r=32000:cl=mono:d=1", "aac", "low.m4a"]
      ]) {
        const code = await ffmpeg.exec(["-f", "lavfi", "-i", input, "-c", encoder, name]);
        if (code) throw new Error("Cannot generate " + name);
        result[url] = Array.from(await ffmpeg.readFile(name));
      }
      return result;
    } finally {
      ffmpeg.terminate();
    }
  });
  for (const [path, bytes] of Object.entries(tracks)) media[path] = Buffer.from(bytes);
  await side.locator('[data-nav="export"]').click();
  await side.locator('[data-menu-download="video"]').click();
  await expect(side.locator('[data-dash-audio-id="30232"]')).toBeChecked();
  await side.locator(".dash-audio-options summary").click();
  await side.locator('[data-dash-audio-id="30216"]').check();
  await side.locator('[data-action="download-stream"][data-kind="video"]').nth(1).click();
  await expect.poll(() => worker.evaluate(() => saved.length), { timeout: 15000 }).toBe(1);
  const [file] = await worker.evaluate(() => saved);
  expect(file.filename).toMatch(/\.mp4$/i);
  const data = Buffer.from(file.bytes);
  expect(data.includes("vide")).toBe(true);
  expect(data.includes("soun")).toBe(true);
  const audio = data.indexOf("mp4a");
  expect(audio).toBeGreaterThan(0);
  expect(data.readUInt16BE(audio + 28)).toBe(32000);
});

test("DASH shares failed merge and cancellation across embedded and sidepanel", async ({ browserContext }) => {
  const { page, panel, worker } = await openDownloadFixture(browserContext);
  await panel.getByRole("button", { name: "导出", exact: true }).click();
  await page.locator('[data-action="download-video"]').click();
  await page.locator('[data-download-mode="quality"]').click();
  await expect(page.locator(".dash-options input[type=checkbox]")).toHaveCount(0);
  await expect(page.locator('[data-dash-audio-id="30280"]')).toBeDisabled();
  await expect(page.locator('[data-dash-audio-id="30232"]')).toBeChecked();
  await page.locator(".download-default-btn").nth(1).click();
  await expect(page.locator("[data-dash-retry]:visible").first()).toBeVisible({ timeout: 12000 });
  const side = await openSidePanel(browserContext, page);
  await side.locator('[data-nav="export"]').click();
  await side.locator('[data-menu-download="video"]').click();
  await expect(side.locator('[data-dash-audio-id="30216"]')).toBeChecked();
  await expect(side.locator("[data-dash-separate]:visible").first()).toBeVisible();
  await side.locator("[data-dash-cancel]:visible").first().click();
  await expect(page.locator("[data-dash-retry]")).toHaveCount(0);
  await expect(side.locator("[data-dash-retry]")).toHaveCount(0);
  expect(await worker.evaluate(() => saved)).toEqual([]);
});

test("media download cancels a browser HTML classification at filename determination", async ({ browserContext }) => {
  const { page, worker, base } = await openDownloadFixture(browserContext);
  const side = await openSidePanel(browserContext, page);
  const cdp = await browserContext.newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "default" });
  await worker.evaluate(() => {
    const event = chrome.downloads.onDeterminingFilename;
    const register = event.addListener.bind(event);
    const unregister = event.removeListener.bind(event);
    let wrapped;
    event.addListener = callback => {
      wrapped = (item, suggest) => {
        globalThis.classifiedId = item.id;
        return callback({ ...item, filename: "unexpected.HTM", mime: "text/html" }, suggest);
      };
      register(wrapped);
    };
    event.removeListener = () => unregister(wrapped);
    chrome.downloads.download = globalThis.originalDownload;
  });
  const result = await side.evaluate(url => chrome.runtime.sendMessage({
    action: "DOWNLOAD_STREAM", payload: { url, filename: "test.mp4" }
  }), base + "/ok");
  expect(result).toMatchObject({ ok: true, success: false, unavailable: true });
  expect(await worker.evaluate(() => globalThis.classifiedId)).toBeGreaterThan(0);
  await expect.poll(() => worker.evaluate(async () => {
    const [item] = await chrome.downloads.search({ id: globalThis.classifiedId });
    return [item?.state, item?.error, item?.filename, reports.length];
  })).toEqual(["interrupted", "USER_CANCELED", "", 0]);
});

test("media download writes the verified MP4 with Chrome and suppresses invalid audio in sidepanel", async ({ browserContext }, testInfo) => {
  const { page, worker, bytes, base } = await openDownloadFixture(browserContext);
  const side = await openSidePanel(browserContext, page);
  const menu = side.locator('[data-nav="export"]');
  await menu.click();
  await side.locator('[data-menu-download="audio"]').click();
  const audio = side.locator('[data-action="download-stream"][data-kind="audio"]');
  await expect(audio.nth(1)).toBeEnabled();
  await audio.nth(1).click();
  await expect(audio.nth(1)).toHaveText(/不可用/, { timeout: 12000 });
  await expect(audio.nth(1)).toBeDisabled();
  expect(await worker.evaluate(() => [saved, reports])).toEqual([[], []]);

  const downloads = testInfo.outputPath("verified-downloads");
  const cdp = await browserContext.newCDPSession(page);
  await cdp.send("Browser.setDownloadBehavior", { behavior: "allow", downloadPath: downloads });
  await worker.evaluate(() => {
    chrome.downloads.download = async options => {
      const id = await globalThis.originalDownload({ ...options, saveAs: false });
      globalThis.saved.push({ id, filename: options.filename });
      return id;
    };
  });
  await side.locator("#side-action-menu").click({ position: { x: 4, y: 4 } });
  await menu.click();
  await side.locator('[data-menu-download="video"]').click();
  const video = side.locator('[data-action="download-stream"][data-kind="video"]');
  await expect(video.nth(1)).toBeEnabled();
  await expect(side.locator(".dash-options input[type=checkbox]")).toHaveCount(0);
  await video.nth(1).click();
  await side.locator("[data-dash-separate]:visible").first().click();
  await expect.poll(() => worker.evaluate(() => saved.length), { timeout: 12000 }).toBe(2);
  const [item] = await worker.evaluate(() => saved);
  expect(item.filename).toMatch(/\.mp4$/i);
  const { readdir } = await import("node:fs/promises");
  await expect.poll(async () => (await readdir(downloads).catch(() => [])).length).toBe(2);
  const file = (await readdir(downloads)).find(name => /\.mp4$/i.test(name));
  expect(await readFile(resolve(downloads, file))).toEqual(bytes);
  expect(await worker.evaluate(() => reports)).toEqual([]);

  await worker.evaluate(() => {
    chrome.downloads.download = async () => { throw new Error("fixture browser download failure"); };
  });
  const result = await side.evaluate(url => chrome.runtime.sendMessage({
    action: "DOWNLOAD_STREAM", payload: { url, filename: "fixture.mp4" }
  }), base + "/ok");
  expect(result.ok).toBe(false);
  await expect.poll(() => worker.evaluate(() => reports.join(""))).toContain("fixture browser download failure");
});

async function requestPlayerAudio(page, cid) {
  await page.evaluate(cid => new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open("GET", "/x/player/playurl?avid=" + window.__INITIAL_STATE__.videoData.aid + "&cid=" + cid);
    xhr.onloadend = () => xhr.status === 200 ? resolve() : reject(new Error("playurl failed"));
    xhr.send();
  }), cid);
}

for (const surface of ["embedded", "sidepanel"]) {
  test(`ignores unrelated playurl during summary generation (${surface})`, async ({ browserContext }) => {
    const { page, panel: embedded, prompts } = await openVideo(browserContext, {
      configureRoutes: () => routePlayer(browserContext),
      beforeGeneration: () => requestPlayerAudio(page, 120012)
    });
    const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
    await readSubtitle(panel, 1);
    await requestPlayerAudio(page, 120011);
    await requestSummary(panel);
    await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
    expect(prompts).toHaveLength(1);
    expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
    await page.reload();
    await readSubtitle(panel, 1);
    await panel.getByRole("button", { name: "总结", exact: true }).click();
    await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  });
}

for (const surface of ["embedded", "sidepanel"]) for (const part of [1, 2]) test(`transcribes only current audio after unrelated playurl (${surface}, P${part})`, async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  await setupLocalAsr(browserContext);
  const { page, panel: embedded, prompts } = await openVideo(browserContext, { part, beforeSubtitle: () => ({ json: { body: [] } }),
    configureRoutes: () => routePlayer(browserContext) });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  const start = panel.getByRole("button", { name: "开始在线转录", exact: true });
  await expect(start).toBeEnabled({ timeout: 12000 });
  if (part === 1) {
    await requestPlayerAudio(page, 120011);
    await requestPlayerAudio(page, 120012);
  } else {
    await page.evaluate(() => { window.__INITIAL_STATE__.videoData.pages = []; });
    await requestPlayerAudio(page, 120011);
    await expect.poll(() => page.evaluate(() => performance.getEntriesByType("resource")
      .some(entry => entry.name.includes("cid=120012") && entry.name.includes("callback=")))).toBe(true);
  }
  await start.click();
  await expect.poll(() => worker.evaluate(() => globalThis.asrCalls), { timeout: 15000 })
    .toEqual([["http://localhost:8000/v1/audio/transcriptions", "asr-test", false]]);
  await expect(panel.getByText(subtitles[part], { exact: true }).first()).toBeVisible({ timeout: 12000 });
  expect(await worker.evaluate(() => globalThis.downloadedAudio)).toBe(`https://e2e.bilivideo.com/${120010 + part}.m4s`);
  expect(await worker.evaluate(() => globalThis.uploadedPart)).toBe(part);
  await expect.poll(() => worker.evaluate(() => globalThis.cloudAudio)).toEqual([["bv1a23456789", 120010 + part, subtitles[part]]]);
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[part], { timeout: 12000 });
  expect(prompts[0]).toContain(subtitles[part].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[3 - part].normalize("NFKC"));
  const cached = await worker.evaluate(async () => (await chrome.storage.local.get("cache_bv1a23456789")).cache_bv1a23456789?.parts);
  const key = "bv1a23456789::" + (120010 + part);
  expect(cached[key].rawSubtitle[0].text).toBe(subtitles[part]);
  expect(cached["bv1a23456789::" + (120013 - part)]?.rawSubtitle).toBeFalsy();
  await page.reload();
  await readSubtitle(panel, part);
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[part]);
  expect(await worker.evaluate(() => globalThis.asrCalls.length)).toBe(1);
  expect(prompts).toHaveLength(1);
});

for (const surface of ["embedded", "sidepanel"]) for (const change of ["part", "video"]) test(`drops a late ASR response after changing ${change} (${surface})`, async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  await setupLocalAsr(browserContext);
  await worker.evaluate(() => {
    globalThis.holdAsr = new Promise(resolve => { globalThis.releaseAsr = resolve; });
  });
  const { page, panel: embedded } = await openVideo(browserContext, {
    beforeSubtitle: p => p === 1 ? { json: { body: [] } } : undefined,
    configureRoutes: () => routePlayer(browserContext)
  });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await requestPlayerAudio(page, 120011);
  await panel.getByRole("button", { name: "开始在线转录", exact: true }).click({ timeout: 12000 });
  await expect.poll(() => worker.evaluate(() => globalThis.uploadedPart), { timeout: 12000 }).toBe(1);
  try {
    await page.getByRole("button", { name: change === "part" ? "切到第 2 P" : "合集 B" }).click();
    await readSubtitle(panel, 2);
  } finally {
    await worker.evaluate(() => globalThis.releaseAsr());
  }
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[2]);
  const cache = await worker.evaluate(() => chrome.storage.local.get(["cache_bv1a23456789", "cache_bv1b23456789"]));
  const other = change === "part" ? cache.cache_bv1a23456789.parts["bv1a23456789::120012"]
    : cache.cache_bv1b23456789.parts["bv1b23456789::120022"];
  expect(other.rawSubtitle[0].text).toBe(subtitles[2]);
  expect(cache.cache_bv1a23456789?.parts?.["bv1a23456789::120011"]?.rawSubtitle).toBeFalsy();
  expect(await worker.evaluate(() => globalThis.cloudAudio)).toEqual([]);
});

for (const [provider, failure] of [["groq", "primary"], ["siliconflow", "playurl"], ["custom_asr", "all"], ["custom_asr", "stale"]]) {
  test(`checks ASR fallback: ${provider} / ${failure}`, async ({ browserContext }) => {
    await setupLocalAsr(browserContext, provider);
    const worker = browserContext.serviceWorkers()[0];
    const { page, panel } = await openVideo(browserContext, {
      beforeSubtitle: () => ({ json: { body: [] } }),
      configureRoutes: () => routePlayer(browserContext)
    });
    await panel.getByRole("button", { name: "字幕", exact: true }).click();
    const start = panel.getByRole("button", { name: "开始在线转录", exact: true });
    await expect(start).toBeEnabled({ timeout: 12000 });
    if (failure === "playurl" || failure === "stale") {
      await page.route("https://api.bilibili.com/x/player/playurl?**", route => route.abort());
    } else {
      await worker.evaluate(mode => { globalThis.failCdn = mode; }, failure);
      await page.route("https://e2e.bilivideo.com/**", route => route.fulfill({ status: 503 }));
    }
    if (failure === "stale") {
      await page.evaluate(() => {
        window.__playinfo__ = { data: { dash: { video: [], audio: [{ baseUrl: "https://e2e.bilivideo.com/120012.m4s" }] } } };
        window.postMessage({ type: "RE_EMIT_PLAYINFO" }, "*");
      });
    } else {
      await requestPlayerAudio(page, 120011);
    }
    await start.click();
    if (failure === "all" || failure === "stale") {
      await expect(panel.getByText(/无法获取 B 站视频音频|暂时无法识别当前视频/).first()).toBeVisible({ timeout: 15000 });
      expect(await worker.evaluate(() => globalThis.asrCalls)).toEqual([]);
      expect(await worker.evaluate(() => globalThis.cloudAudio)).toEqual([]);
      return;
    }
    await expect(panel.getByText(subtitles[1], { exact: true }).first()).toBeVisible({ timeout: 15000 });
    expect(await worker.evaluate(() => globalThis.uploadedPart)).toBe(1);
    const calls = await worker.evaluate(() => globalThis.asrCalls);
    expect(calls).toHaveLength(1);
    expect(calls[0][0]).toContain(provider === "groq" ? "api.groq.com" : "api.siliconflow.cn");
    if (failure === "primary") expect(await worker.evaluate(() => globalThis.downloads)).toEqual([
      "https://e2e.bilivideo.com/120011.m4s", "https://e2e.bilivideo.com/backup/120011.m4s"
    ]);
  });
}

for (const change of ["part", "video"]) test(`rejects a delayed P1 playurl after switching ${change}`, async ({ browserContext }) => {
  const { page, panel, prompts } = await openVideo(browserContext, { configureRoutes: () => routePlayer(browserContext) });
  await readSubtitle(panel, 1);
  let release;
  const held = new Promise(resolve => { release = resolve; });
  await page.route("**/x/player/playurl?avid=120001&cid=120011", async route => {
    await held;
    await route.fallback();
  });
  const started = page.waitForRequest("**/x/player/playurl?avid=120001&cid=120011");
  const oldRequest = requestPlayerAudio(page, 120011);
  await started;
  try {
    await page.getByRole("button", { name: change === "part" ? "切到第 2 P" : "合集 B" }).click();
    await readSubtitle(panel, 2);
    await requestPlayerAudio(page, change === "part" ? 120012 : 120022);
  } finally {
    release();
    await oldRequest;
  }
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[2]);
  expect(prompts[0]).toContain(subtitles[2].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[1].normalize("NFKC"));
});

test("an explicitly requested transcription starts even when the current part already has subtitles", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, asrProvider: "groq", groqApiKey: "e2e-placeholder" } });
    globalThis.asrRequests = [];
    chrome.runtime.onMessage.addListener((message) => {
      if (message.action === "GET_AUDIO_URL" || message.action === "ABORT_TRANSCRIPTION") {
        globalThis.asrRequests.push(message.action);
      }
    });
  });
  await page.evaluate(() => {
    window.postMessage({
      type: "BILI_PLAYINFO_DATA",
      info: { _bvid: "BV1a23456789", _cid: 120011, _p: "", _partCount: 2,
        audio: [{ url: "https://e2e.bilivideo.com/audio.m4s" }] }
    }, "*");
  });
  await worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    globalThis.manualAsrResult = chrome.tabs.sendMessage(tab.id, {
      action: "SIDE_PANEL_CONTENT_ACTION",
      command: "transcribe"
    });
  }, videoUrl);
  await expect.poll(() => worker.evaluate(() => globalThis.asrRequests), { timeout: 12000 }).toContain("GET_AUDIO_URL");
  await worker.evaluate(() => globalThis.manualAsrResult);
  expect(await worker.evaluate(() => globalThis.asrRequests)).toEqual(["GET_AUDIO_URL"]);
});

for (const surface of ["embedded", "sidepanel"]) {
  test(`maps Groq audio quota errors in ${surface} and clears them on part change`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(async () => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, asrProvider: "groq", groqApiKey: "e2e-placeholder" } });
    });
    const { page, panel } = await openVideo(browserContext, {
      beforeSubtitle: part => part === 1 ? { json: { body: [] } } : undefined
    });
    await worker.evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          const send = chrome.runtime.sendMessage.bind(chrome.runtime);
          let attempts = 0;
          chrome.runtime.sendMessage = async (...args) => {
            if (args[0]?.action !== "GET_AUDIO_URL") return send(...args);
            document.body.dataset.asrAttempts = String(++attempts);
            return {
              ok: false, code: "ASR_CHUNK_TRANSCRIBE_FAILED", retryAfterSec: 3,
              error: "Groq 转录失败（429）：Rate limit reached on seconds of audio per hour"
            };
          };
        }
      });
    }, videoUrl);
    const target = surface === "embedded" ? panel : await openSidePanel(browserContext, page);
    await target.getByRole("button", { name: "字幕", exact: true }).click();
    const start = target.getByRole("button", { name: "开始在线转录", exact: true });
    await expect(start).toBeEnabled({ timeout: 12000 });
    await page.evaluate(() => {
      window.postMessage({
        type: "BILI_PLAYINFO_DATA",
        info: { _bvid: "BV1a23456789", _cid: 120011, _p: "1", _partCount: 2,
          audio: [{ url: "https://e2e.bilivideo.com/audio.m4s" }] }
      }, "*");
    });
    await start.click();
    const quota = target.getByText("Groq 本小时音频额度已用尽", { exact: true });
    await expect(quota).toBeVisible({ timeout: 12000 });
    await expect(target.getByText(/Rate limit reached|ASR_CHUNK_TRANSCRIBE_FAILED/)).toHaveCount(0);
    await expect(target.getByRole("button", { name: /请等待 \d+ 秒/ })).toBeDisabled();
    await expect(target.getByRole("button", { name: "重试转录", exact: true })).toBeEnabled({ timeout: 8000 });
    await target.getByRole("button", { name: "重试转录", exact: true }).click();
    await expect(page.locator("body")).toHaveAttribute("data-asr-attempts", "2");
    await expect(quota).toBeVisible();
    await target.getByRole("button", { name: "转录设置", exact: true }).click();
    await expect(target.locator('[data-settings-section="asr"]')).toBeVisible();
    await page.getByRole("button", { name: "切到第 2 P" }).click();
    await readSubtitle(target, 2);
    await expect(quota).toHaveCount(0);
  });
}

for (const scenario of ["late player info", "failed refresh", "part switched"]) {
  test(`recovers video identity without starting transcription on the wrong part (${scenario})`, async ({ browserContext }) => {
    const nextPart = Promise.withResolvers();
    const { page, panel } = await openVideo(browserContext, {
      beforeSubtitle: async (part) => {
        if (scenario === "part switched" && part === 2) await nextPart.promise;
      }
    });
    await readSubtitle(panel, 1);
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(async (url) => {
      const { settings } = await chrome.storage.local.get("settings");
      await chrome.storage.local.set({ settings: { ...settings, asrProvider: "groq", groqApiKey: "e2e-placeholder" } });
      globalThis.recoveredAsrRequests = [];
      chrome.runtime.onMessage.addListener((message) => {
        if (message.action === "GET_AUDIO_URL") globalThis.recoveredAsrRequests.push(message.payload.cid);
      });
      const [tab] = await chrome.tabs.query({ url });
      globalThis.pendingAsr = chrome.tabs.sendMessage(tab.id, {
        action: "SIDE_PANEL_CONTENT_ACTION", command: "transcribe"
      });
    }, videoUrl);
    await expect(panel.getByText("正在重新识别当前视频…", { exact: true }).first()).toBeVisible();
    if (scenario === "failed refresh") {
      await expect(panel.getByText("暂时无法识别当前视频", { exact: true })).toBeVisible({ timeout: 12000 });
      await expect(panel.getByRole("button", { name: "重新识别", exact: true })).toBeDisabled();
      expect(await worker.evaluate(() => globalThis.recoveredAsrRequests)).toEqual([]);
      const refresh = panel.getByRole("button", { name: "刷新页面", exact: true });
      await expect(refresh).toBeEnabled();
      await Promise.all([page.waitForEvent("framenavigated", frame => frame === page.mainFrame()), refresh.click()]);
      return;
    }
    if (scenario === "part switched") {
      try {
        await page.getByRole("button", { name: "切到第 2 P" }).click();
        await expect(panel.getByText("已切换视频，正在读取当前字幕…", { exact: true }).first()).toBeVisible();
      } finally {
        nextPart.resolve();
      }
    }
    await page.evaluate(() => {
      window.postMessage({
        type: "BILI_PLAYINFO_DATA",
        info: { _bvid: "BV1a23456789", _cid: 120011, _p: "1", _partCount: 2,
          audio: [{ url: "https://e2e.bilivideo.com/audio.m4s" }] }
      }, "*");
    });
    await worker.evaluate(() => globalThis.pendingAsr);
    if (scenario === "part switched") {
      await readSubtitle(panel, 2);
      expect(await worker.evaluate(() => globalThis.recoveredAsrRequests)).toEqual([]);
    } else {
      expect(await worker.evaluate(() => globalThis.recoveredAsrRequests)).toEqual([120011]);
    }
  });
}

test("automatically resumes an official subtitle read once the current part is identified", async ({ browserContext }) => {
  let subtitleReady = false;
  const { page, panel } = await openVideo(browserContext, {
    beforeSubtitle: () => subtitleReady ? undefined : "abort",
    async configureRoutes() {
      await browserContext.route(videoUrl, (route) => route.fulfill({
        contentType: "text/html; charset=utf-8",
        body: videoPage.replace("cid: 120011", "cid: 0")
      }));
    }
  });
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async (url) => {
    const [tab] = await chrome.tabs.query({ url });
    globalThis.pendingSubtitleRetry = chrome.tabs.sendMessage(tab.id, {
      action: "SIDE_PANEL_CONTENT_ACTION", command: "retry-subtitle-load"
    });
  }, videoUrl);
  await expect(panel.getByText("正在重新识别当前视频…", { exact: true }).first()).toBeVisible();
  subtitleReady = true;
  await page.evaluate(() => {
    window.postMessage({
      type: "BILI_PLAYINFO_DATA",
      info: { _bvid: "BV1a23456789", _cid: 120011, _p: "1", _partCount: 2 }
    }, "*");
  });
  await worker.evaluate(() => globalThis.pendingSubtitleRetry);
  await readSubtitle(panel, 1);
});

async function copyFeedbackScreenshot(page) {
  await page.evaluate(async () => {
    const canvas = document.createElement("canvas");
    canvas.getContext("2d").fillText("Clipboard screenshot", 10, 20);
    const png = await new Promise((resolve) => canvas.toBlob(resolve, "image/png"));
    await navigator.clipboard.write([new ClipboardItem({ "image/png": png })]);
  });
}

for (const surface of ["embedded", "sidepanel"]) test(`submits a single feedback description with an automatic title and a pasted screenshot (${surface})`, async ({ browserContext }) => {
  let submitted;
  const uploads = [];
  const { page, panel: embedded } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route((url) => url.pathname === "/rest/v1/feedback", (route) => {
        if (route.request().method() === "POST") submitted = route.request().postDataJSON();
        return route.request().method() === "GET"
          ? route.fulfill({ json: submitted ? [submitted] : [] })
          : route.fulfill({ status: 204 });
      });
      await browserContext.route("**/functions/v1/feedback-thread", (route) => {
        const upload = route.request().postDataJSON();
        uploads.push(upload);
        return route.fulfill({ json: { uploaded: upload.images.length } });
      });
    }
  });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  if (surface === "embedded") await browserContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(videoUrl).origin });
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const description = panel.getByRole("textbox", { name: "问题描述" });
  await expect(panel.locator("#feedback-title")).toHaveCount(0);
  const nickname = panel.getByRole("textbox", { name: "花名（选填）" });
  await expect(nickname).toHaveAttribute("maxlength", "24");
  await expect(panel.locator("#feedback-credit-hint")).toHaveText("填写有机会出现在每次发版的鸣谢中哦～");
  await nickname.fill('  小鸟 & "星星"  ');
  await panel.locator("#feedback-include-logs").uncheck();
  const content = "播放时官方字幕偶尔消失，刷新后又重新出现，重复切换分集可以复现\n第二行是完整的复现步骤。";
  if (surface === "embedded") {
    await page.evaluate((value) => navigator.clipboard.writeText(value), content);
    await description.press("Control+V");
    await expect(description).toHaveValue(content);
    await copyFeedbackScreenshot(page);
    await description.press("Control+V");
  } else {
    await description.fill(content);
    await description.evaluate(async input => {
      const canvas = document.createElement("canvas");
      canvas.getContext("2d").fillText("Side panel", 10, 20);
      const image = await new Promise(resolve => canvas.toBlob(resolve));
      const clipboardData = new DataTransfer();
      clipboardData.items.add(new File([image], "screenshot.png", { type: "image/png" }));
      input.dispatchEvent(new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }));
    });
  }
  await expect(panel.getByRole("img", { name: "待发送截图 1" })).toBeVisible();
  await expect(description).toHaveValue(content);
  expect(uploads).toHaveLength(0);
  await panel.getByRole("button", { name: "提交反馈" }).click();
  await expect.poll(() => uploads.length).toBe(1);
  expect(submitted.content).toBe(content);
  expect(submitted.metadata.credit_nickname).toBe('小鸟 & "星星"');
  expect(submitted.logs).toBeNull();
  await expect(nickname).toHaveValue("");
  expect(submitted.title).toBe(Array.from(content.split("\n")[0]).slice(0, 27).join("") + "…");
  expect(uploads[0].feedbackId).toBe(submitted.id);
  expect(uploads[0].images).toHaveLength(1);
});

for (const surface of ["embedded", "sidepanel"]) test(`omits blank feedback credit nicknames (${surface})`, async ({ browserContext }) => {
  let submitted;
  const { page, panel: embedded } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route(url => url.pathname === "/rest/v1/feedback", route => {
        if (route.request().method() === "POST") submitted = route.request().postDataJSON();
        return route.fulfill({ json: [] });
      });
    }
  });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  await panel.locator("#feedback-nickname").fill("   ");
  await panel.locator("#feedback-content").fill("不署名的反馈");
  await panel.getByRole("button", { name: "提交反馈" }).click();
  await expect.poll(() => submitted?.content).toBe("不署名的反馈");
  expect(submitted.metadata).not.toHaveProperty("credit_nickname");
});

test("isolates embedded typing from player shortcuts and restores them outside the panel", async ({ browserContext }) => {
  const { page, panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await page.evaluate(() => {
    window.playerKeys = [];
    for (const type of ["keydown", "keypress", "keyup"]) {
      document.addEventListener(type, event => {
        if (event.target !== document) window.playerKeys.push([type, event.key]);
      }, true);
    }
  });
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const nickname = panel.locator("#feedback-nickname");
  await nickname.pressSequentially("td");
  await expect(nickname).toHaveValue("td");
  const description = panel.locator("#feedback-content");
  await description.pressSequentially("test");
  await description.press("ArrowLeft");
  await description.press("Space");
  await expect(description).toHaveValue("tes t");
  await description.press("Control+a");
  await page.keyboard.insertText("中文反馈");
  await description.press("Enter");
  await expect(description).toHaveValue("中文反馈\n");
  const key = panel.locator('input[type="password"]:visible').first();
  await key.press("End");
  await key.pressSequentially("f");
  await expect(key).toHaveValue(/f$/);
  await panel.getByRole("button", { name: "聊天", exact: true }).click();
  const chat = panel.locator("#chat-input");
  await chat.pressSequentially("test f");
  await chat.dispatchEvent("keydown", { key: "Enter", isComposing: true, composed: true, bubbles: true });
  await expect(chat).toHaveValue("test f");
  await chat.press("Enter");
  await expect.poll(() => prompts.filter(prompt => prompt.includes("test f")).length).toBe(1);
  expect(await page.evaluate(() => window.playerKeys)).toEqual([]);
  await page.getByRole("button", { name: "播放", exact: true }).click();
  await page.keyboard.press("f");
  expect(await page.evaluate(() => window.playerKeys)).toEqual([["keydown", "f"], ["keypress", "f"], ["keyup", "f"]]);
});

test("keeps the video controls usable and can reopen a feedback thread while its first read is pending", async ({ browserContext }) => {
  const feedback = { id: "04cb2784-c1cb-4578-ae06-b8e6a67948b0", title: "字幕反馈", content: "字幕无法移动" };
  const firstRead = Promise.withResolvers();
  let readCount = 0;
  const { page, panel } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route((url) => url.pathname === "/rest/v1/feedback",
        (route) => route.fulfill({ json: [feedback] }));
      await browserContext.route("**/functions/v1/feedback-thread", async (route) => {
        if (++readCount === 1) await firstRead.promise;
        return route.fulfill({ json: { feedback, messages: [], attachments: [] } });
      });
    }
  });
  const play = page.getByRole("button", { name: "播放", exact: true });
  await play.evaluate((button) => button.addEventListener("click", () => { button.dataset.played = "true"; }));
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  await panel.evaluate((host) => {
    host.parentElement.style.contain = "paint";
    host.parentElement.style.transform = "translateZ(0)";
    host.parentElement.style.overflow = "hidden";
    host.parentElement.style.pointerEvents = "none";
  });
  const opener = panel.getByRole("button", { name: "查看对话" });
  const dialog = panel.getByRole("dialog", { name: "反馈对话" });
  try {
    await opener.click();
    await expect(dialog.getByText("正在读取对话…")).toBeVisible();
    await expect.poll(() => readCount).toBe(1);
    const popup = await dialog.boundingBox();
    expect(Math.abs(popup.x + popup.width / 2 - page.viewportSize().width / 2)).toBeLessThan(1);
    await expect(dialog).not.toHaveAttribute("aria-modal", "true");
    expect(await dialog.evaluate((element) => element.matches(":modal"))).toBe(false);
    await play.click();
    await expect(play).toHaveAttribute("data-played", "true");
    await dialog.getByRole("button", { name: "关闭", exact: true }).click();
    await expect(dialog).toBeHidden();

    await opener.click();
    await expect(dialog.getByText(feedback.content, { exact: true })).toBeVisible();
    expect(readCount).toBe(2);
    const editor = dialog.getByRole("textbox", { name: "跟进内容" });
    await editor.click({ timeout: 3000 });
    await expect(editor).toBeFocused();
    await page.evaluate(() => {
      window.replyKeys = [];
      document.addEventListener("keydown", event => {
        if (event.target !== document) window.replyKeys.push(event.key);
      }, true);
    });
    await page.keyboard.type("Audio still missing");
    await expect(editor).toHaveValue("Audio still missing");
    expect(await page.evaluate(() => window.replyKeys)).toEqual([]);
    await page.keyboard.press("Escape");
    await expect(dialog).toBeHidden();
  } finally {
    firstRead.resolve();
  }
});

test("replies in the existing feedback thread and uploads three compressed screenshots", async ({ browserContext }) => {
  const feedbackId = "98827372-7875-4587-a847-d065f6a9db6d";
  const replyId = "b2450596-8872-4de8-a7fb-91ba82d305c0";
  const feedback = { id: feedbackId, title: "字幕反馈", content: "自动字幕偶尔消失", status: "need_more_info", created_at: "2026-12-13T09:30:00Z" };
  const messages = [{ id: replyId, author: "admin", content: "方便补充截图吗？", created_at: "2026-12-13T10:30:00Z" }];
  const attachments = [{ id: "b2450596-8872-4de8-a7fb-91ba82d305c1", message_id: null, state: "ready" }];
  const allowSend = Promise.withResolvers();
  const uploads = [];
  const { page, panel } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route((url) => url.pathname === "/rest/v1/feedback", (route) => route.request().method() === "GET"
        ? route.fulfill({ json: [{ ...feedback, reply: messages[0].content }] })
        : route.fulfill({ status: 204 }));
      await browserContext.route("**/functions/v1/feedback-thread", async (route) => {
        const input = route.request().postDataJSON();
        expect(input.feedbackId).toBe(feedbackId);
        if (input.action === "post") {
          await allowSend.promise;
          messages.push({ id: input.messageId, author: "user", content: input.content, reply_to: input.replyTo, created_at: "2026-12-13T11:30:00Z" });
          return route.fulfill({ json: { messageId: input.messageId } });
        }
        if (input.action === "upload") {
          uploads.push(input);
          return route.fulfill({ json: { uploaded: input.images.length } });
        }
        return route.fulfill({ json: { feedback, messages, attachments } });
      });
    }
  });
  await browserContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(videoUrl).origin });
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const threadButton = panel.getByRole("button", { name: "查看对话" });
  await expect(threadButton).toBeVisible();
  await threadButton.click();
  const dialog = panel.getByRole("dialog", { name: "反馈对话" });
  const original = dialog.getByRole("group", { name: "我的消息" });
  const developer = dialog.getByRole("group", { name: "开发者回复" });
  await expect(original.locator("time")).toHaveAttribute("datetime", "2026-12-13T09:30:00.000Z");
  await expect(developer.locator("time")).toHaveAttribute("datetime", "2026-12-13T10:30:00.000Z");
  const chat = await dialog.locator(".feedback-thread-messages").boundingBox();
  const rightBubble = await original.boundingBox();
  const leftBubble = await developer.boundingBox();
  expect(rightBubble.x + rightBubble.width).toBeCloseTo(chat.x + chat.width);
  expect(leftBubble.x).toBeCloseTo(chat.x);
  const attachment = await original.getByRole("button", { name: "查看图片 1" }).boundingBox();
  const messageText = await original.getByText(feedback.content).boundingBox();
  expect(attachment.x).toBeCloseTo(messageText.x);
  await dialog.getByRole("button", { name: "回复这条" }).click();
  await expect(dialog.getByText("回复开发者 · 方便补充截图吗？")).toBeVisible();
  const png = await page.evaluate(() => {
    const canvas = document.createElement("canvas");
    canvas.getContext("2d").fillText("BiliTato", 10, 20);
    return canvas.toDataURL().split(",")[1];
  });
  const images = Array.from({ length: 4 }, (_, index) => ({
    name: `screenshot-${index}.png`, mimeType: "image/png", buffer: Buffer.from(png, "base64")
  }));
  const input = dialog.locator('input[type="file"]');
  await input.setInputFiles(images);
  await expect(dialog.getByRole("status")).toHaveText("每条消息最多添加 3 张图片");
  await input.setInputFiles(images.slice(0, 3));
  await expect(dialog.getByText("3/3")).toBeVisible();
  await dialog.getByRole("button", { name: "移除截图 2" }).click();
  await expect(dialog.getByText("2/3")).toBeVisible();
  await expect(dialog.locator(".feedback-image-preview img")).toHaveCount(2);
  const editor = dialog.getByRole("textbox", { name: "跟进内容" });
  await editor.click();
  await page.keyboard.type("Still missing after updating");
  await copyFeedbackScreenshot(page);
  await editor.press("Control+V");
  await expect(dialog.locator(".feedback-image-preview img")).toHaveCount(3);
  try {
    await dialog.getByRole("button", { name: "发送跟进" }).click();
    await expect(dialog.getByRole("button", { name: "发送中…" })).toBeDisabled();
  } finally {
    allowSend.resolve();
  }
  await expect(dialog.getByText("Still missing after updating")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "已发送" })).toBeVisible();
  await expect(dialog.getByRole("status")).toBeEmpty();
  await expect(dialog.getByRole("button", { name: "发送跟进" })).toBeEnabled();
  expect(messages[1].reply_to).toBe(replyId);
  expect(uploads[0].messageId).toBe(messages[1].id);
  expect(uploads[0].images).toHaveLength(3);
  for (const image of uploads[0].images) {
    const bytes = Buffer.from(image, "base64");
    expect(bytes.toString("ascii", 8, 12)).toBe("WEBP");
    expect(bytes.length).toBeLessThanOrEqual(200 * 1024);
  }
});

for (const fallback of [false, true]) test(`shows the current chapter above the progress bar without hovering (${fallback ? "fallback" : "native"})`, async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext);
  if (fallback) {
    await browserContext.serviceWorkers()[0].evaluate(async url => {
      const [tab] = await chrome.tabs.query({ url });
      await chrome.scripting.executeScript({
        target: { tabId: tab.id },
        func: () => {
          delete HTMLElement.prototype.showPopover;
          delete HTMLElement.prototype.hidePopover;
          const query = document.querySelector.bind(document);
          document.querySelector = selector => {
            if (selector.includes(":popover-open")) throw new SyntaxError("unsupported selector");
            return query(selector);
          };
        }
      });
    }, page.url());
  }
  await loadSilentMedia(page);
  await page.evaluate(() => {
    const track = document.createElement("div");
    track.className = "bpx-player-progress-schedule";
    track.style.cssText = "height: 8px; background: #999";
    document.querySelector(".bpx-player-control-bottom").prepend(track);
    track.addEventListener("click", () => { track.dataset.clicked = "true"; });
  });
  await readSubtitle(panel, 1);
  await requestSummary(panel);
  const track = page.locator(".bpx-player-progress-schedule");
  const label = track.locator(".segment-progress-label");
  await expect(track.locator(".segment-marker")).toBeVisible();
  await expect(label).toBeVisible();
  await expect(label).toHaveText("测试章节");
  const labelBox = await label.boundingBox();
  const trackBox = await track.boundingBox();
  expect(labelBox.y + labelBox.height).toBeLessThan(trackBox.y);
  await label.click();
  const list = page.locator("#segments-float-window");
  await expect(list).toBeVisible();
  if (fallback) await expect(list).toHaveClass(/is-fallback-open/);
  await expect(track).not.toHaveAttribute("data-clicked", "true");
  await page.keyboard.press("Escape");
  await expect(list).toBeHidden();
  await track.evaluate(node => {
    const popup = document.createElement("div");
    popup.className = "bpx-player-progress-preview";
    popup.style.cssText = "position:absolute;bottom:22px;left:20px;width:160px;height:90px;pointer-events:none";
    node.append(popup);
  });
  await track.hover({ position: { x: 100, y: 4 } });
  await expect(track.locator(".segment-marker.is-preview")).toHaveCount(1);
  const previewBox = await track.locator(".bpx-player-progress-preview").boundingBox();
  await expect.poll(async () => {
    const rect = await label.boundingBox();
    return rect.y + rect.height;
  }).toBeLessThan(previewBox.y);
  await track.hover({ position: { x: 430, y: 4 } });
  await expect(label).toBeHidden();
  await track.click({ position: { x: 100, y: 4 } });
  await expect(track).toHaveAttribute("data-clicked", "true");
  await page.mouse.move(0, 0);
  await page.locator("video").evaluate((video) => { video.currentTime = 8; });
  await expect(label).toBeHidden();
  await page.locator("video").evaluate((video) => { video.currentTime = 1; });
  await expect(label).toBeVisible();
  await label.click();
  await expect(list).toBeVisible();
  await track.evaluate(node => node.classList.add("bpx-player-progress-schedule-segment"));
  await expect(track.locator(".segment-marker-layer")).toHaveCount(0);
  await expect(list).toBeHidden();
  await expect(panel.getByRole("button", { name: /测试章节/ })).toBeVisible();
  await track.evaluate(node => node.classList.remove("bpx-player-progress-schedule-segment"));
  await expect(label).toBeVisible();
  await track.evaluate(node => {
    const native = document.createElement("span");
    native.className = "bpx-player-ctrl-viewpoint-text";
    native.textContent = "原生章节";
    node.parentElement.append(native);
  });
  await expect(track.locator(".segment-marker-layer")).toHaveCount(0);
  await page.locator(".bpx-player-ctrl-viewpoint-text").evaluate(node => node.remove());
  await expect(label).toBeVisible();
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  await panel.getByRole("navigation", { name: "设置分组" }).getByRole("button", { name: "显示" }).click();
  const worker = browserContext.serviceWorkers()[0];
  for (const mode of ["hover", "off", "controls"]) {
    await panel.locator("#settings-segment-title-mode").selectOption(mode);
    await expect.poll(() => worker.evaluate(async () =>
      (await chrome.storage.local.get("settings")).settings.segmentTitleMode
    )).toBe(mode);
    if (mode === "hover") {
      await expect(label).toBeHidden();
      await track.hover({ position: { x: 100, y: 4 } });
      await expect(label).toBeVisible();
      await page.mouse.move(0, 0);
    } else if (mode === "off") {
      await expect(track.locator(".segment-marker-layer")).toHaveCount(0);
    } else {
      await expect(label).toBeVisible();
    }
  }
});

test("uses the native wide player gap once and restores embedded position on exit", async ({ browserContext }) => {
  const { page } = await openVideo(browserContext);
  const root = page.locator("#__bili_ai_plugin_root__");
  await root.evaluate(host => {
    const box = document.createElement("div");
    box.id = "danmukuBox";
    host.after(box);
  });
  for (const margin of [675, 806, 841, 0]) {
    await page.evaluate(value => {
      document.querySelector("#danmukuBox").style.marginTop = value + "px";
      window.dispatchEvent(new Event("resize"));
    }, margin);
    await expect.poll(() => root.evaluate(host => parseFloat(host.style.top) || 0)).toBe(margin);
    await expect(page.locator("#danmukuBox")).toHaveCSS("margin-top", margin + "px");
  }
});

test("hides the wide button in web fullscreen and restores it on exit", async ({ browserContext }) => {
  const { page } = await openVideo(browserContext);
  const button = page.locator("#__bili_ai_wide_side_panel_button__");
  await page.evaluate(() => {
    const right = document.querySelector(".right-container");
    right.id = "danmukuBox";
    right.style.marginTop = "120px";
    document.querySelector("#bilibili-player").style.width = "700px";
  });
  await expect(button).toBeVisible();
  await page.evaluate(() => document.body.classList.add("player-mode-web"));
  await expect(button).toBeHidden();
  await page.evaluate(() => document.body.classList.remove("player-mode-web"));
  await expect(button).toBeVisible();
});

for (const mode of ["expanded", "collapsed", "disabled"]) {
  test(`opens the wide-screen side panel only on the permitted path (${mode})`, async ({ browserContext }) => {
    const worker = browserContext.serviceWorkers()[0];
    await worker.evaluate(() => {
      globalThis.widePanelRequests = [];
      chrome.runtime.onMessage.addListener((message) => {
        if (message.action === "OPEN_SIDE_PANEL") globalThis.widePanelRequests.push(message.reason);
      });
      chrome.sidePanel.open = () => Promise.reject(new Error("Side panel unavailable in fixture"));
    });
    const { page, panel } = await openVideo(browserContext);
    await page.evaluate(() => {
      const player = document.querySelector("#bilibili-player");
      const wideButton = document.createElement("button");
      wideButton.textContent = "宽屏";
      wideButton.className = "bpx-player-ctrl-wide";
      wideButton.onclick = () => {
        document.querySelector(".right-container").id = "danmukuBox";
        document.querySelector("#danmukuBox").style.marginTop = "120px";
      };
      player.append(wideButton);
    });

    if (mode === "collapsed") {
      await panel.getByText("Bilitato B站视频小助手", { exact: true }).click();
      await expect(panel.locator(".ai-summary-plugin-box")).toHaveClass(/is-collapsed/);
    } else if (mode === "disabled") {
      await panel.getByRole("button", { name: "设置", exact: true }).click();
      await panel.getByLabel("宽屏时自动打开侧边栏").selectOption("false");
      await expect.poll(() => worker.evaluate(async () => {
        const { settings } = await chrome.storage.local.get("settings");
        return settings.autoOpenSidePanelInWideMode;
      })).toBe(false);
    }

    await page.getByRole("button", { name: "宽屏", exact: true }).click();
    if (mode !== "expanded") {
      await page.getByRole("button", { name: "打开 Bilitato 侧边栏" }).click();
    }

    await expect.poll(() => worker.evaluate(() => globalThis.widePanelRequests)).toEqual(
      mode === "expanded" ? ["wide_mode_toggle"] : ["wide_mode_button"]
    );
  });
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

test("retries saving the current displayed subtitles before generating a summary", async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  const cacheKey = `cache_${new URL(videoUrl).pathname.split("/").at(-1).toLowerCase()}`;
  await worker.evaluate((key) => {
    const set = chrome.storage.local.set.bind(chrome.storage.local);
    globalThis.rejectedSubtitleWrites = 0;
    globalThis.acceptSubtitleWrites = false;
    chrome.storage.local.set = (items, ...args) => {
      if (items[key]?.rawSubtitle?.length && !globalThis.acceptSubtitleWrites) {
        globalThis.rejectedSubtitleWrites += 1;
        return Promise.reject(new Error("Test: subtitle storage temporarily unavailable"));
      }
      return set(items, ...args);
    };
  }, cacheKey);
  const response = Promise.withResolvers();
  const { page, panel, prompts } = await openVideo(browserContext, { beforeSubtitle: () => response.promise });
  response.resolve();
  await readSubtitle(panel, 1);
  await expect.poll(() => worker.evaluate(() => globalThis.rejectedSubtitleWrites)).toBeGreaterThanOrEqual(3);
  await expect.poll(() => worker.evaluate(async (key) => Boolean((await chrome.storage.local.get(key))[key]?.rawSubtitle?.length), cacheKey)).toBe(false);
  await panel.getByRole("button", { name: "导出", exact: true }).click();
  const download = page.waitForEvent("download", { timeout: 5000 });
  await page.getByRole("button", { name: "导出字幕 (SRT)", exact: true }).click();
  expect(await readFile(await (await download).path(), "utf8")).toBe(
    `1\n00:00:00,000 --> 00:00:05,000\n${subtitles[1]}\n`
  );
  await panel.getByRole("button", { name: "总结", exact: true }).click();
  const generate = panel.getByRole("button", { name: "生成总结和分段", exact: true });
  await expect(generate).toBeEnabled();
  expect(prompts).toHaveLength(0);
  await worker.evaluate(() => { globalThis.acceptSubtitleWrites = true; });
  await generate.click();
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
});

test("retries truncated verification once without thinking for DeepSeek Flash", async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  await worker.evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: { ...settings, provider: "deepseek", model: "deepseek-flash",
      providerModels: { deepseek: "deepseek-flash" } } });
  });
  const requests = [];
  const overview = "测试验真结果";
  const { panel } = await openVideo(browserContext, {
    async configureRoutes() {
      await browserContext.route("https://api.deepseek.com/**/chat/completions", (route) => {
        requests.push(route.request().postDataJSON());
        const choice = requests.length === 1
          ? { message: { content: "", reasoning_content: "推理用完了输出预算" }, finish_reason: "length" }
          : { message: { content: JSON.stringify({ overall_score: 85, overview, claims: [] }) }, finish_reason: "stop" };
        return route.fulfill({ json: { choices: [choice] } });
      });
    }
  });
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "验真", exact: true }).click();
  await panel.getByRole("button", { name: "开始验真", exact: true }).click();
  await expect(panel.getByText(overview, { exact: true })).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[0].thinking?.type).not.toBe("disabled");
  expect(requests[1].thinking).toEqual({ type: "disabled" });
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
  await expect(panel.getByRole("button", { name: "生成总结和分段", exact: true })).toBeEnabled();
});

test("automatically reads the new part when its official subtitle track appears late", async ({ browserContext }) => {
  const { page, panel } = await openVideo(browserContext, { partTwoMenuDelay: 1000 });
  await readSubtitle(panel, 1);

  await page.getByRole("button", { name: "切到第 2 P" }).click();
  await expect(page).toHaveURL(/\?p=2$/);

  await expect(panel.getByText(subtitles[2], { exact: true })).toBeVisible({ timeout: 8000 });
  await expect(panel.getByText(subtitles[1], { exact: true })).toHaveCount(0);
});

for (const surface of ["embedded", "sidepanel"]) test(`keeps C's subtitle and summary after A → B → C when B returns late (${surface})`, async ({ browserContext }) => {
  const bRequested = Promise.withResolvers();
  const bResponse = Promise.withResolvers();
  const { page, panel: embedded, prompts } = await openVideo(browserContext, { beforeSubtitle: (part) => {
    if (part !== 2) return;
    bRequested.resolve();
    return bResponse.promise;
  } });
  const panel = surface === "embedded" ? embedded : await openSidePanel(browserContext, page);
  await readSubtitle(panel, 1);

  await page.getByRole("button", { name: "合集 B", exact: true }).click();
  try {
    await bRequested.promise;
    await page.getByRole("button", { name: "合集 C", exact: true }).click();
    await expect(page).toHaveURL(/BV1c23456789$/);
  } finally {
    bResponse.resolve();
  }

  await readSubtitle(panel, 3);
  await expect(panel.locator(".cc-text")).toHaveText([subtitles[3]]);
  await requestSummary(panel);
  await expect(panel.locator(".summary-result-text")).toHaveText(summaries[3]);
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(subtitles[3].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[1].normalize("NFKC"));
  expect(prompts[0]).not.toContain(subtitles[2].normalize("NFKC"));
});

test("isolates cached subtitles when navigating between different videos in a collection", async ({ browserContext }) => {
  const bRequested = Promise.withResolvers();
  const bResponse = Promise.withResolvers();
  const { page, panel } = await openVideo(browserContext, { beforeSubtitle: (part) => {
    if (part !== 2) return;
    bRequested.resolve();
    return bResponse.promise;
  } });
  await readSubtitle(panel, 1);
  const worker = browserContext.serviceWorkers()[0];
  const cacheKey = `cache_${new URL(videoUrl).pathname.split("/").at(-1).toLowerCase()}`;
  await expect.poll(() => worker.evaluate(async (key) => Boolean((await chrome.storage.local.get(key))[key]), cacheKey)).toBe(true);

  await page.getByRole("button", { name: "合集 B", exact: true }).click();
  try {
    await bRequested.promise;
    await expect(panel.getByText(subtitles[1], { exact: true })).toHaveCount(0);
  } finally {
    bResponse.resolve();
  }
  await readSubtitle(panel, 2);

  await page.getByRole("button", { name: "合集 A", exact: true }).click();
  await readSubtitle(panel, 1);
  await expect(panel.locator(".cc-text")).toHaveText([subtitles[1]]);
});

for (const { label, failure } of [
  { label: "empty response", failure: { json: { body: [] } } },
  { label: "HTTP 403", failure: { status: 403, json: { message: "Forbidden" } } },
  { label: "network failure", failure: "abort" }
]) {
  test(`recovers official subtitles and summary after a first request with ${label}`, async ({ browserContext }) => {
    let requests = 0;
    const { page, panel, prompts } = await openVideo(browserContext, { beforeSubtitle: () => {
      requests += 1;
      return requests === 1 ? failure : undefined;
    } });
    await expect.poll(() => requests).toBe(1);
    await expect(panel.getByText(/未检测到字幕/).first()).toBeVisible({ timeout: 12000 });
    await expect(panel.locator(".cc-text")).toHaveCount(0);

    await page.getByRole("button", { name: "字幕设置", exact: true }).click();
    await page.getByRole("button", { name: "中文", exact: true }).click();
    await readSubtitle(panel, 1);
    await requestSummary(panel);
    await expect(panel.locator(".summary-result-text")).toHaveText(summaries[1]);
    expect(prompts[0]).toContain(subtitles[1].normalize("NFKC"));
  });
}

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

test("sidepanel regression: restores an unsent question after disconnect and sends it once on retry", async ({ browserContext }) => {
  const { page, panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const side = await openSidePanel(browserContext, page);
  await side.getByRole("button", { name: "聊天", exact: true }).click();
  await browserContext.serviceWorkers()[0].evaluate(() => {
    chrome.runtime.onConnect.addListener(port => {
      if (port.name === "unavailable-chat") port.onMessage.addListener(() => port.disconnect());
    });
  });
  await side.evaluate(() => {
    const connect = chrome.runtime.connect.bind(chrome.runtime);
    chrome.runtime.connect = options => {
      if (options.name !== "chat-stream") return connect(options);
      chrome.runtime.connect = connect;
      return connect({ name: "unavailable-chat" });
    };
  });
  const question = "这段视频讲的是哪种水果？";
  const input = side.locator("#chat-input");
  const send = side.getByRole("button", { name: "发送", exact: true });
  await input.fill(question);
  await send.click();
  await expect(input).toHaveValue(question);
  await expect(send).toBeEnabled();
  expect(prompts).toHaveLength(0);
  await send.click();
  await expect(side.locator(".chat-item.assistant")).toHaveText(summaries[1]);
  await expect(input).toHaveValue("");
  expect(prompts).toHaveLength(1);
  expect(prompts[0]).toContain(question.normalize("NFKC"));
});

async function disconnectFirstChatPort(worker) {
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
}

for (const edited of [false, true]) test(`sidepanel regression: late answer after disconnect ${edited ? "preserves new input" : "clears the restored question"}`, async ({ browserContext }) => {
  const answer = Promise.withResolvers();
  const { page, panel, prompts } = await openVideo(browserContext, {
    configureRoutes: () => browserContext.route("https://api.openai.com/v1/chat/completions", async route => {
      await answer.promise;
      await route.fallback();
    })
  });
  await readSubtitle(panel, 1);
  const side = await openSidePanel(browserContext, page);
  await disconnectFirstChatPort(browserContext.serviceWorkers()[0]);
  await side.getByRole("button", { name: "聊天", exact: true }).click();
  const input = side.locator("#chat-input");
  const question = "帮我翻译成英文稿";
  const next = "下一条尚未发送的问题";
  try {
    await side.getByRole("button", { name: question, exact: true }).click();
    await expect(input).toHaveValue(question);
    if (edited) await input.fill(next);
  } finally {
    answer.resolve();
  }
  await expect(side.locator(".chat-item.assistant")).toHaveText(summaries[1]);
  await expect(input).toHaveValue(edited ? next : "");
  await side.evaluate(() => refreshState());
  await expect(input).toHaveValue(edited ? next : "");
  expect(prompts).toHaveLength(1);
});

test("exits chat loading and retries the original question after the background port disconnects (embedded)", async ({ browserContext }) => {
  const question = "帮我翻译成英文稿";
  const { panel, prompts } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  await disconnectFirstChatPort(browserContext.serviceWorkers()[0]);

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

test("splits actual AAC, merges overlap and rejects incomplete ASR sessions", async ({ browserContext }) => {
  test.setTimeout(90000);
  const worker = browserContext.serviceWorkers()[0];
  const audio = await browserContext.newPage();
  await audio.goto(new URL("/offscreen.html", worker.url()).href);
  const bytes = await audio.evaluate(async () => {
    const { FFmpeg } = await import("./node_modules/@ffmpeg/ffmpeg/dist/esm/index.js");
    const ffmpeg = new FFmpeg();
    await ffmpeg.load({ coreURL: chrome.runtime.getURL("node_modules/@ffmpeg/core/dist/esm/ffmpeg-core.js") });
    try {
      const code = await ffmpeg.exec(["-f", "lavfi", "-i", "sine=frequency=440:sample_rate=16000:duration=110", "-c:a", "aac", "-b:a", "48k", "fixture.m4a"]);
      if (code) throw new Error("Cannot create AAC fixture");
      const data = await ffmpeg.readFile("fixture.m4a");
      return Array.from({ length: Math.ceil(data.length / 16384) }, (_, i) =>
        btoa(String.fromCharCode(...data.subarray(i * 16384, (i + 1) * 16384))));
    } finally {
      ffmpeg.terminate();
    }
  });
  const send = (action, payload) => worker.evaluate(([action, payload]) =>
    chrome.runtime.sendMessage({ action: "OFFSCREEN_CHUNK_AUDIO_" + action, payload }), [action, payload]);
  const expectedBytes = bytes.reduce((sum, chunk) => sum + Buffer.from(chunk, "base64").length, 0);
  const { result: upload } = await send("UPLOAD_START", { expectedBytes, maxAudioBytes: Math.floor(expectedBytes * 0.85),
    provider: "custom_asr", mimeType: "audio/mp4" });
  expect(upload?.uploadId).toBeTruthy();
  for (const dataBase64 of bytes) expect((await send("UPLOAD_APPEND", { ...upload, dataBase64 })).ok).toBe(true);
  const prepared = await send("UPLOAD_FINISH", upload);
  expect(prepared, JSON.stringify(prepared)).toMatchObject({ ok: true, result: { chunkCount: 2 } });
  const { sessionId } = prepared.result;
  const payload = { sessionId, provider: "custom_asr", model: "test", baseUrl: "http://localhost:8000/v1" };
  for (const fail of [false, true]) {
    await audio.evaluate(fail => {
      let index = 0;
      globalThis.fetch = async (_url, options) => {
        const file = options.body.get("file");
        if (!file.size || file.type !== "audio/mp4") throw new Error("Missing AAC");
        return Response.json({ text: !index++ ? "第一段。重叠句。" : fail ? "" : "重叠句。第二段。" });
      };
    }, fail);
    const response = await send("TRANSCRIBE_ALL", payload);
    if (fail) {
      expect(response).toMatchObject({ ok: false, code: "ASR_CHUNK_TRANSCRIBE_EMPTY" });
      expect(response.result).toBeUndefined();
    } else {
      expect(response.ok).toBe(true);
      expect(response.result.rows.map(row => row.text).join("")).toBe("第一段。重叠句。第二段。");
    }
  }
  const { page, panel } = await openVideo(browserContext);
  await readSubtitle(panel, 1);
  const scope = await worker.evaluate(async url => {
    const [tab] = await chrome.tabs.query({ url });
    const { bvid, tid, cid, navigationId } = await chrome.tabs.sendMessage(tab.id, {
      action: "SIDE_PANEL_CONTENT_ACTION", command: "get-video-identity"
    });
    return { tabId: tab.id, bvid, tid, cid, navigationId };
  }, videoUrl);
  expect(scope.cid).toBe(120011);
  await audio.evaluate(() => {
    globalThis.sentChunks = 0;
    globalThis.fetch = async () => {
      globalThis.sentChunks++;
      await new Promise(resolve => { globalThis.finishFirst = resolve; });
      return Response.json({ text: "第一段。" });
    };
  });
  const pending = send("TRANSCRIBE_ALL", { ...payload, ...scope });
  await expect.poll(() => audio.evaluate(() => globalThis.sentChunks)).toBe(1);
  await page.getByRole("button", { name: "切到第 2 P" }).click();
  await readSubtitle(panel, 2);
  await audio.evaluate(() => globalThis.finishFirst());
  expect(await pending).toMatchObject({ ok: false, code: "ABORTED" });
  expect(await audio.evaluate(() => globalThis.sentChunks)).toBe(1);
  await send("RELEASE", { sessionId });
  expect(await send("TRANSCRIBE_ALL", payload)).toMatchObject({ ok: false, code: "ASR_CHUNKING_SESSION_MISSING" });
});

for (const missing of ["sparse", "timeout"]) test(`never substitutes P3 for an unverified P2 (${missing})`, async ({ browserContext }) => {
  await setupLocalAsr(browserContext);
  const worker = browserContext.serviceWorkers()[0];
  const { page, panel } = await openVideo(browserContext, {
    part: 2, beforeSubtitle: () => ({ json: { body: [] } }), configureRoutes: () => routePlayer(browserContext)
  });
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  const start = panel.getByRole("button", { name: "开始在线转录", exact: true });
  await expect(start).toBeEnabled({ timeout: 12000 });
  const pages = [{ page: 1, cid: 120011 }, { page: 3, cid: 120013 }];
  await page.evaluate(pages => { window.__INITIAL_STATE__.videoData.pages = pages; }, pages);
  const pending = Promise.withResolvers();
  let lookups = 0;
  await page.route("**/x/player/pagelist?**", async route => {
    lookups++;
    if (missing === "timeout") await pending.promise;
    await route.fulfill({ headers: { "Access-Control-Allow-Origin": "https://www.bilibili.com",
      "Access-Control-Allow-Credentials": "true" }, json: { code: 0, data: pages } }).catch(() => {});
  });
  try {
    await requestPlayerAudio(page, 120013);
    await expect.poll(() => lookups).toBeGreaterThan(0);
    await start.click();
    await expect(panel.getByText("暂时无法识别当前视频", { exact: true }).first()).toBeVisible({ timeout: 12000 });
    expect(await worker.evaluate(() => [globalThis.downloads, globalThis.asrCalls, globalThis.cloudAudio])).toEqual([[], [], []]);
  } finally {
    pending.resolve();
  }
});

test("does not upload a delayed download after the original video tab closes", async ({ browserContext }) => {
  const worker = browserContext.serviceWorkers()[0];
  await setupLocalAsr(browserContext);
  const { page, panel } = await openVideo(browserContext, {
    beforeSubtitle: () => ({ json: { body: [] } }), configureRoutes: () => routePlayer(browserContext)
  });
  await worker.evaluate(() => {
    const original = globalThis.fetch;
    globalThis.fetch = async (url, options) => {
      if (String(url).includes("e2e.bilivideo.com")) {
        await new Promise(resolve => { globalThis.releaseAudio = resolve; });
      }
      if (String(url).includes("/usage_events") && typeof options?.body === "string" && options.body.includes("task_cancelled")) {
        globalThis.cancelled = true;
      }
      return original(url, options);
    };
  });
  await panel.getByRole("button", { name: "字幕", exact: true }).click();
  await requestPlayerAudio(page, 120011);
  await panel.getByRole("button", { name: "开始在线转录", exact: true }).click({ timeout: 12000 });
  await expect.poll(() => worker.evaluate(() => !!globalThis.releaseAudio)).toBe(true);
  await page.close();
  await worker.evaluate(() => globalThis.releaseAudio());
  await expect.poll(() => worker.evaluate(() => globalThis.cancelled)).toBe(true);
  expect(await worker.evaluate(() => [globalThis.asrCalls, globalThis.cloudAudio])).toEqual([[], []]);
});
