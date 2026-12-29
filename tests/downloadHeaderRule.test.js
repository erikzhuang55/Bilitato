import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";

const backgroundSource = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const contentSource = readFileSync(new URL("../content.js", import.meta.url), "utf8");
const injectSource = readFileSync(new URL("../inject.js", import.meta.url), "utf8");
const staticRules = JSON.parse(readFileSync(new URL("../rules.json", import.meta.url), "utf8"));
const ruleSource = backgroundSource.slice(
  backgroundSource.indexOf("function buildExactMediaUrlRegex"),
  backgroundSource.indexOf("async function probeDownloadContentType")
);
const temporaryRuleSource = backgroundSource.slice(
  backgroundSource.indexOf("async function createTemporaryMediaHeaderRule"),
  backgroundSource.indexOf("async function removeTemporaryMediaHeaderRule")
);
const asrFetchSource = backgroundSource.slice(
  backgroundSource.indexOf("static async fetchAudioResourceWithFallback"),
  backgroundSource.indexOf("static async ensureGroqConnectivity")
);
const downloadMessageSource = backgroundSource.slice(
  backgroundSource.indexOf('if (msg.action === "DOWNLOAD_STREAM")'),
  backgroundSource.indexOf('if (msg.action === "PROBE_URL")')
);

function downloadWorker(stored = {}, item = { state: "in_progress" }) {
  const tabMessage = vi.fn().mockResolvedValue(undefined);
  const panelMessage = vi.fn().mockResolvedValue(undefined);
  const removeRule = vi.fn().mockResolvedValue(undefined);
  const download = vi.fn().mockResolvedValue(77);
  const search = vi.fn().mockResolvedValue([item]);
  const key = "activeDownloadHeaderRules";
  const context = {
    chrome: {
      runtime: { getURL: path => "chrome-extension://test/" + path, sendMessage: panelMessage },
      tabs: { sendMessage: tabMessage },
      downloads: { download, search },
      storage: { session: {
        get: async () => ({ [key]: stored }),
        set: async data => { stored = data[key]; }
      } }
    },
    DOWNLOAD_HEADER_RULE_STORAGE_KEY: key,
    removeTemporaryMediaHeaderRule: removeRule,
    mutateDownloadHeaderRules: task => task(),
    logDownload: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    getResolvedSettings: async () => ({}),
    getUrlMeta: () => ({ host: "test.bilivideo.com" }),
    getFileExtension: () => "mp4",
    probeUrlStatusForTab: async () => "ok",
    createTemporaryMediaHeaderRule: async () => 911002,
    probeDownloadContentType: async () => ({ isHtml: false, status: 200 })
  };
  const handlers = backgroundSource.slice(backgroundSource.indexOf("function downloadInterruptionMessage"),
    backgroundSource.indexOf("chrome.downloads.onChanged.addListener"));
  const lifecycle = backgroundSource.slice(backgroundSource.indexOf("async function readStoredDownloadHeaderRules"),
    backgroundSource.indexOf("async function probeDownloadContentType"));
  const worker = Function(...Object.keys(context), `
    const downloadBindings = new Map();
    let downloadHeaderRulesHydrated = false;
    ${handlers}
    ${lifecycle}
    async function start(msg, sender) { ${downloadMessageSource} }
    return { start, changed: handleOwnedDownloadChanged };
  `)(...Object.values(context));
  const start = (sender = { tab: { id: 8 } }) => worker.start({
    action: "DOWNLOAD_STREAM", tabId: 23, payload: { url: "https://test.bilivideo.com/video", routeKey: "video|2" }
  }, sender);
  return { start, changed: worker.changed, tabMessage, panelMessage, removeRule, download, stored: () => stored };
}

const interrupted = reason => ({ id: 77, state: { current: "interrupted" }, error: { current: reason } });

describe("browser download outcomes", () => {
  it("reports a late 403 once to its originating tab, even after the worker sleeps", async () => {
    const first = downloadWorker();
    await first.start();
    expect(first.tabMessage).not.toHaveBeenCalled();
    const worker = downloadWorker(first.stored());
    await Promise.all([worker.changed(interrupted("SERVER_FORBIDDEN")), worker.changed(interrupted("SERVER_FORBIDDEN"))]);
    expect(worker.tabMessage).toHaveBeenCalledTimes(1);
    expect(worker.tabMessage).toHaveBeenCalledWith(8, expect.objectContaining({
      action: "DOWNLOAD_INTERRUPTED", routeKey: "video|2", text: expect.stringContaining("服务器拒绝")
    }));
    expect(worker.panelMessage).not.toHaveBeenCalled();
    expect(worker.removeRule).toHaveBeenCalledTimes(1);
    expect(worker.stored()).toEqual({});
  });

  it("handles an interruption before binding, without opening a second save dialog", async () => {
    const worker = downloadWorker({}, { state: "interrupted", error: "SERVER_FORBIDDEN" });
    await worker.changed(interrupted("SERVER_FORBIDDEN"));
    await worker.start({ url: "chrome-extension://test/sidepanel.html" });
    await worker.changed(interrupted("SERVER_FORBIDDEN"));
    expect(worker.download).toHaveBeenCalledTimes(1);
    expect(worker.panelMessage).toHaveBeenCalledTimes(1);
    expect(worker.panelMessage).toHaveBeenCalledWith(expect.objectContaining({ tabId: 23, routeKey: "video|2" }));
    expect(worker.tabMessage).not.toHaveBeenCalled();
    expect(worker.stored()).toEqual({});
  });

  it("cleans up a cancelled save dialog without reporting a failure", async () => {
    const worker = downloadWorker();
    worker.download.mockRejectedValueOnce(new Error("User cancelled"));
    await expect(worker.start()).resolves.toMatchObject({ cancelled: true });
    expect(worker.removeRule).toHaveBeenCalledTimes(1);
    expect(worker.tabMessage).not.toHaveBeenCalled();
  });

  it.each([{ state: "complete" }, { state: "interrupted", error: "USER_CANCELED" }])("silently releases $state / $error", async item => {
    const worker = downloadWorker({}, item);
    await worker.start();
    expect(worker.removeRule).toHaveBeenCalledTimes(1);
    expect(worker.tabMessage).not.toHaveBeenCalled();
    expect(worker.stored()).toEqual({});
  });

  it("suppresses a late toast when navigation changes the active part", () => {
    const handler = contentSource.slice(contentSource.indexOf("function onBackgroundMessage(message)"),
      contentSource.indexOf('if (action === "SUBTITLE_TRANSLATION_PROGRESS")', contentSource.indexOf("function onBackgroundMessage(message)")));
    const showToast = vi.fn();
    const receive = Function("showToast", "getSubtitleNavigationId", `${handler} } return onBackgroundMessage;`)(showToast, () => "video|2");
    const message = { action: "DOWNLOAD_INTERRUPTED", text: "下载被服务器拒绝" };
    receive({ ...message, routeKey: "video|1" });
    expect(showToast).not.toHaveBeenCalled();
    receive({ ...message, routeKey: "video|2" });
    expect(showToast).toHaveBeenCalledTimes(1);
  });
});

describe("Bilibili media header rule", () => {
  it("sets Referer without rewriting the immutable request Origin", () => {
    expect(ruleSource).toContain('{ header: "Referer", operation: "set", value: "https://www.bilibili.com/" }');
    expect(ruleSource).not.toMatch(/header:\s*["']Origin["']/i);
    expect(staticRules.flatMap((rule) => rule.action?.requestHeaders || []))
      .not.toEqual(expect.arrayContaining([
        expect.objectContaining({ header: "Origin" })
      ]));
  });

  it("matches only the complete media URL without initiator domain filters", () => {
    expect(staticRules).toEqual([]);
    expect(temporaryRuleSource).toContain("regexFilter: buildExactMediaUrlRegex(targetUrl)");
    expect(temporaryRuleSource).toContain("isUrlFilterCaseSensitive: true");
    expect(temporaryRuleSource).not.toContain("initiatorDomains");
    expect(temporaryRuleSource).not.toContain("urlFilter");
    expect(backgroundSource).toContain("cleanupLegacyDownloadHeaderRule()");
  });

  it("uses and removes an exact temporary rule around ASR audio fetching", () => {
    expect(asrFetchSource).toContain("headerRuleId = await createTemporaryMediaHeaderRule(url)");
    expect(asrFetchSource).toContain('removeTemporaryMediaHeaderRule(headerRuleId, { reason: "asr_fetch_finished" })');
  });

  it("uses the original extension fetch before the page fallback", () => {
    const extensionFetch = asrFetchSource.indexOf("this.fetchResourceToBlob(url");
    const pageFetch = asrFetchSource.indexOf("this.fetchResourceToBlobFromTab(url");
    expect(extensionFetch).toBeGreaterThan(-1);
    expect(pageFetch).toBeGreaterThan(extensionFetch);
    expect(asrFetchSource).toContain('fallback: "page_fetch"');
  });

  it("rejects HTML responses in the real download context", () => {
    expect(downloadMessageSource).toContain("await probeDownloadContentType(url)");
    expect(downloadMessageSource).toContain("responseMeta.isHtml");
    expect(downloadMessageSource).toContain('DOWNLOAD_URL_EXPIRED');
  });

  it("lets Chrome uniquify the requested filename without intercepting unrelated downloads", () => {
    expect(backgroundSource).not.toContain("chrome.downloads.onDeterminingFilename?.addListener");
    expect(downloadMessageSource).toContain('conflictAction: "uniquify"');
    expect(backgroundSource).toContain("const binding = downloadBindings.get(delta.id)");
    expect(backgroundSource).toContain("if (!binding) return;");
  });

  it("binds each download to its own rule and removes it after completion or interruption", () => {
    expect(downloadMessageSource).toContain("headerRuleId = await createTemporaryMediaHeaderRule(url)");
    expect(downloadMessageSource).toContain("await rememberDownloadHeaderRule(downloadId, headerRuleId,");
    expect(downloadMessageSource).toContain('removeTemporaryMediaHeaderRule(headerRuleId, { reason: "download_start_failed" })');
    expect(backgroundSource).toContain("await releaseDownloadHeaderRule(delta.id, ruleId)");
    expect(backgroundSource).toContain("DOWNLOAD_HEADER_RULE_STORAGE_KEY");
    expect(ruleSource).toContain("mutateDownloadHeaderRules");
  });

  it("requests fresh DASH signatures before preparing downloads", () => {
    expect(injectSource).toContain("async function refreshDashPlayInfo(confirmedCid = 0)");
    expect(injectSource).toContain('fnval: "4048"');
    expect(injectSource).toContain('jsonp: "jsonp"');
    expect(injectSource).toContain("window[callbackName] = (value) => finish(null, value)");
    expect(injectSource).toContain("data: playinfoRefreshActive ? null : resolvePlayInfo()");
    expect(injectSource).toContain('_source: "fresh_playurl"');
    expect(contentSource).toContain("refreshPlayInfoNow(7000, { force: true })");
    expect(contentSource).toContain("if (forceRefresh || !hasUsableStream)");
    expect(contentSource).toContain('String(info?._source || "") === "fresh_playurl"');
    expect(contentSource).toContain("Number(info?._ts || 0) >= startWait");
  });

  it("prefers direct-download CDN fallbacks over mirrorcosov HTML responses", () => {
    expect(contentSource).toContain("function getDirectDownloadHostPriority(url)");
    expect(contentSource).toContain('host.endsWith("akamaized.net") || host.includes("mirrorakam")');
    expect(contentSource).toContain('host.includes("mirrorcosov")');
    expect(contentSource).toContain('status === "unknown" && !unknownCandidate');
    expect(downloadMessageSource).toContain('if (status === "expired")');
  });
});
