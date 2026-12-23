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

async function openVideo(context, { beforeSubtitle, partTwoMenuDelay = 0, watchLater = false, configureRoutes } = {}) {
  const prompts = [];
  const generationRequests = [];
  const targetUrl = new URL(watchLater ? watchLaterUrl : videoUrl);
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
      const part = Object.keys(subtitles).find((key) => prompt.includes(subtitles[key].normalize("NFKC")));
      if (!part) return route.fulfill({ status: 400, json: { error: { message: "Expected fixture subtitles" } } });
      if (!request.stream) {
        const segments = JSON.stringify([{ start: 0, end: 5, label: "测试章节" }]);
        return route.fulfill({ json: { choices: [{ message: { content: isSegments ? segments : summaries[part] }, finish_reason: "stop" }] } });
      }
      const chunk = JSON.stringify({ choices: [{ delta: { content: summaries[part] }, finish_reason: null }] });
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
  });
}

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
  expect(generationRequests).toEqual([]);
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
    await advanced.locator("summary").click();
    await advanced.locator("[data-custom-header-add]").click();
    await advanced.locator("[data-custom-header-name]").fill("x-opencode-session");
    const value = advanced.locator("[data-custom-header-value]");
    await expect(value).toHaveAttribute("type", "password");
    await value.fill("{{sessionId}}");
    const saved = () => worker.evaluate(async () => (await chrome.storage.local.get("settings")).settings.customHeaders);
    await expect.poll(saved).toEqual([{ name: "x-opencode-session", value: "{{sessionId}}" }]);
    await advanced.locator("input[id$='-base-url']").fill("https://other.example/v1");
    await advanced.locator("input[id$='-base-url']").blur();
    await expect(value).toHaveCount(0);
    await expect.poll(saved).toEqual([]);
  });
}

test("reuses the custom session header for two chat turns on the same part", async ({ browserContext }) => {
  await browserContext.serviceWorkers()[0].evaluate(async () => {
    const { settings } = await chrome.storage.local.get("settings");
    await chrome.storage.local.set({ settings: {
      ...settings, provider: "custom", customBaseUrl: "https://api.openai.com/v1",
      customHeadersOrigin: "https://api.openai.com", customModel: "test-model",
      customHeaders: [{ name: "x-opencode-session", value: "{{sessionId}}" }]
    } });
  });
  const ids = [];
  const { panel } = await openVideo(browserContext, { configureRoutes: async () => {
    await browserContext.route("https://api.openai.com/v1/chat/completions", route => {
      ids.push(route.request().headers()["x-opencode-session"]);
      const chunk = JSON.stringify({ choices: [{ delta: { content: "answer" + ids.length } }] });
      return route.fulfill({ contentType: "text/event-stream", body: `data: ${chunk}\n\ndata: [DONE]\n\n` });
    });
  } });
  await readSubtitle(panel, 1);
  await panel.getByRole("button", { name: "聊天", exact: true }).click();
  for (const turn of [1, 2]) {
    await panel.locator("#chat-input").fill("question" + turn);
    await panel.locator('[data-action="chat-send"]').click();
    await expect(panel.locator(".chat-item.assistant").last()).toHaveText("answer" + turn);
  }
  expect(ids[0]).toMatch(/^[a-f0-9-]{36}$/);
  expect(ids[1]).toBe(ids[0]);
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

test("keeps the embedded prompt and its selection when settings refresh during editing", async ({ browserContext }) => {
  const { panel } = await openVideo(browserContext);
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const promptMode = panel.locator('[data-target-select="settings-prompt-mode"]');
  await promptMode.locator(".custom-select-trigger").click();
  await promptMode.locator('[data-value="custom"]').click();
  const prompt = panel.locator("#settings-prompt-summary");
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

test("submits a single feedback description with an automatic title and a pasted screenshot", async ({ browserContext }) => {
  let submitted;
  const uploads = [];
  const { page, panel } = await openVideo(browserContext, {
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
  await browserContext.grantPermissions(["clipboard-read", "clipboard-write"], { origin: new URL(videoUrl).origin });
  await panel.getByRole("button", { name: "设置", exact: true }).click();
  const description = panel.getByRole("textbox", { name: "问题描述" });
  await expect(panel.locator("#feedback-title")).toHaveCount(0);
  const content = "播放时官方字幕偶尔消失，刷新后又重新出现，重复切换分集可以复现\n第二行是完整的复现步骤。";
  await page.evaluate((value) => navigator.clipboard.writeText(value), content);
  await description.press("Control+V");
  await expect(description).toHaveValue(content);
  await copyFeedbackScreenshot(page);
  await description.press("Control+V");
  await expect(panel.getByRole("img", { name: "待发送截图 1" })).toBeVisible();
  await expect(description).toHaveValue(content);
  expect(uploads).toHaveLength(0);
  await panel.getByRole("button", { name: "提交反馈" }).click();
  await expect.poll(() => uploads.length).toBe(1);
  expect(submitted.content).toBe(content);
  expect(submitted.title).toBe(Array.from(content.split("\n")[0]).slice(0, 27).join("") + "…");
  expect(uploads[0].feedbackId).toBe(submitted.id);
  expect(uploads[0].images).toHaveLength(1);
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
    await page.keyboard.type("Audio still missing");
    await expect(editor).toHaveValue("Audio still missing");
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

test("keeps C's subtitle and summary after A → B → C when B returns late", async ({ browserContext }) => {
  const bRequested = Promise.withResolvers();
  const bResponse = Promise.withResolvers();
  const { page, panel, prompts } = await openVideo(browserContext, { beforeSubtitle: (part) => {
    if (part !== 2) return;
    bRequested.resolve();
    return bResponse.promise;
  } });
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
