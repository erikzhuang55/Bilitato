import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import SubtitleProcessor from "../utils/subtitleProcessor.js";
import { customSessionSettings } from "../utils/providerAdapter.js";
import "../content/contentUtils.js";
import "../content/contentErrorMessages.js";
import "../content/partCache.js";

const backgroundSource = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const contentSource = readFileSync(new URL("../content.js", import.meta.url), "utf8");
const injectSource = readFileSync(new URL("../inject.js", import.meta.url), "utf8");

function readStandaloneFunction(source, name) {
  const match = source.match(new RegExp(`function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  if (!match) throw new Error(`Missing function: ${name}`);
  return Function(`"use strict"; ${match[0]}; return ${name};`)();
}

function readFunctionWithContext(source, name, context) {
  const match = source.match(new RegExp(`(?:async )?function ${name}\\([^)]*\\) \\{[\\s\\S]*?\\n\\}`));
  if (!match) throw new Error(`Missing function: ${name}`);
  const keys = Object.keys(context);
  return Function(...keys, `"use strict"; ${match[0]}; return ${name};`)(...keys.map((key) => context[key]));
}

const getSummaryFormat = readStandaloneFunction(backgroundSource, "getSummaryFormat");
const scopeSummaryPatch = readStandaloneFunction(backgroundSource, "scopeSummaryPatch");
function readContentCacheSelector(context) {
  return readFunctionWithContext(contentSource, "selectCacheDirectoryPart", {
    selectRawCachePart: readFunctionWithContext(contentSource, "selectRawCachePart", context),
    currentSummaryFormat: () => "classic"
  });
}

describe("cloud subtitle hydration", () => {
  it("keeps locally captured subtitles that arrive during the cloud read", async () => {
    const fetched = Promise.withResolvers();
    const started = Promise.withResolvers();
    let cache = { bvid: "bv1video", cid: 42 };
    const captured = [{ text: "刚转录的字幕" }];
    const hydrate = readFunctionWithContext(backgroundSource, "hydrateCloudCacheIfNeeded", {
      resolvePartContext: (bvid, context) => ({ bvid, ...context }),
      getCache: async () => cache,
      selectCachePart: (latest) => latest,
      getSummaryFormat,
      selectSummaryPart: readFunctionWithContext(backgroundSource, "selectSummaryPart", {
        getSummaryFormat, selectCachePart: (latest) => latest
      }),
      isSupabaseEnabled: () => true,
      shouldSkipCloudCacheRead: async () => false,
      hasTaskResult: readStandaloneFunction(backgroundSource, "hasTaskResult"),
      logPartScopeDiagnostic: () => {},
      buildPartScopeCacheMeta: () => ({}),
      fetchCloudVideoCacheRow: () => {
        started.resolve();
        return fetched.promise;
      },
      buildCloudPatchFromRow: (row, tasks) => ({
        ...(tasks.includes("subtitle") ? { rawSubtitle: row.raw_subtitle } : {}),
        ...(tasks.includes("summary") ? { summary: row.summary } : {})
      }),
      mergeCacheByBvid: async (_, buildPatch) => {
        const patch = typeof buildPatch === "function" ? buildPatch(cache) : buildPatch;
        if (!patch) return false;
        cache = { ...cache, ...patch };
        return cache;
      },
      buildTaskSourcePatch: () => ({}),
      logCache: { info: () => {} },
      normalizeBvid: (bvid) => bvid
    });

    const request = hydrate(cache.bvid, ["subtitle", "summary"], {}, { cid: 42 });
    await started.promise;
    cache = { ...cache, rawSubtitle: captured };
    fetched.resolve({ cid: 42, raw_subtitle: [{ text: "云端旧字幕" }], summary: "已有总结" });

    await expect(request).resolves.toMatchObject({
      hydratedTasks: ["summary"],
      cache: { rawSubtitle: captured, summary: "已有总结" }
    });
  });

  it("rebuilds missing processed subtitles while preserving stored results", () => {
    const isNoTimestampSubtitleSource = readStandaloneFunction(backgroundSource, "isNoTimestampSubtitleSource");
    const buildProcessedSubtitle = readFunctionWithContext(backgroundSource, "buildProcessedSubtitle", {
      isNoTimestampSubtitleSource,
      SubtitleProcessor
    });
    const normalizeRawSubtitle = readFunctionWithContext(backgroundSource, "normalizeRawSubtitle", {
      stripEmojiFromText: readStandaloneFunction(backgroundSource, "stripEmojiFromText")
    });
    const buildCloudPatchFromRow = readFunctionWithContext(backgroundSource, "buildCloudPatchFromRow", {
      normalizeRawSubtitle,
      buildProcessedSubtitle,
      makeSubtitleHash: JSON.stringify
    });
    const raw = [{ start: 1, end: 2, text: "第一句。" }, { start: 3, end: 4, text: "第二句！" }];
    const read = (subtitle_source, raw_subtitle, processed_subtitle) => buildCloudPatchFromRow({
      subtitle_source, raw_subtitle, processed_subtitle
    }, ["subtitle"]);

    const timed = read("groq", raw, null);
    expect(timed.rawSubtitle).toEqual(raw);
    expect(timed.processedSubtitle).toEqual([{ start: 1, end: 4, text: "[0:01] 第一句。 [0:03] 第二句!" }]);
    expect(timed.processedHash).toBe(JSON.stringify(timed.processedSubtitle));
    expect(read("siliconflow", raw, []).processedSubtitle).toEqual(raw);
    expect(read("groq", null, raw).processedSubtitle).toEqual(raw);
    expect(read("groq", null, null)).not.toHaveProperty("processedSubtitle");
  });

  it("sends an explicit empty array for redundant processed subtitles on insert and overwrite", () => {
    const buildSupabaseVideoPatch = readFunctionWithContext(backgroundSource, "buildSupabaseVideoPatch", {
      normalizeBvid: (value) => value.toLowerCase(),
      resolvePartContext: () => ({ cid: 123 }),
      getTaskModelName: () => "test-model",
      normalizeRawSubtitle: readFunctionWithContext(backgroundSource, "normalizeRawSubtitle", {
        stripEmojiFromText: readStandaloneFunction(backgroundSource, "stripEmojiFromText")
      }),
      isNoTimestampSubtitleSource: readStandaloneFunction(backgroundSource, "isNoTimestampSubtitleSource")
    });
    const raw = [{ start: 0, end: null, text: "原始字幕" }];
    const write = (subtitleSource, processedSubtitle) => buildSupabaseVideoPatch("BV1VIDEO", {}, {
      rawSubtitle: raw, processedSubtitle, subtitleSource
    });

    for (const source of ["siliconflow", "funasr", "mimo"]) {
      expect(write(source, raw)).toMatchObject({ raw_subtitle: raw, processed_subtitle: [] });
    }
    const different = [{ ...raw[0], text: "不同的处理版" }];
    expect(write("siliconflow", different).processed_subtitle).toEqual(different);
    expect(write("groq", raw).processed_subtitle).toEqual(raw);
  });
});

describe("captured subtitle delivery", () => {
  function createDelivery(sendMessage) {
    const noop = () => {};
    const payload = {
      bvid: "bv1video", p: 2, navigationId: "nav-2", captureId: "capture-2",
      subtitle: [{ text: "第二 P" }]
    };
    const appState = { pendingSubtitle: payload, injectBvid: payload.bvid };
    const acknowledgements = [];
    let navigationId = payload.navigationId;
    let cid = 0;
    const forward = readFunctionWithContext(contentSource, "forwardSubtitlePayload", {
      appState,
      chrome: { runtime: { sendMessage } },
      window: { postMessage: (message) => acknowledgements.push(message) },
      getCurrentSubtitleRouteKey: () => "bv1video|2",
      getSubtitleNavigationId: () => navigationId,
      getCurrentRouteCid: () => cid,
      getRoutePartId: () => "2",
      getCurrentRoutePartCount: () => 2,
      normalizeBvidCase: (value) => String(value || "").toLowerCase(),
      acceptConfirmedRouteCid: (_, value) => { cid = value; },
      getSubtitleDiagnosticRowsMeta: () => ({}),
      logSubtitleDiagnostic: noop,
      pushSubtitleTimeline: noop,
      logContent: { info: noop, error: noop },
      reportContentError: noop,
      sleep: async () => {},
      syncCacheFromBackground: async () => {}
    });
    const flush = readFunctionWithContext(contentSource, "flushPendingSubtitleIfReady", {
      appState,
      forwardSubtitlePayload: forward,
      getSubtitleNavigationId: () => navigationId,
      getCurrentRouteCid: () => cid,
      resolveCurrentBvid: () => payload.bvid,
      pushSubtitleTimeline: noop,
      renderContent: noop
    });
    return {
      payload, appState, acknowledgements, forward, flush,
      confirmCid: (value) => { cid = value; },
      navigate: (value) => { navigationId = value; }
    };
  }

  it("submits retained rows when CID arrives and retries two temporary storage failures", async () => {
    const messages = [];
    const delivery = createDelivery(async ({ payload }) => {
      messages.push(payload);
      if (messages.length === 1) return { ok: true, status: "pending_identity" };
      if (messages.length < 4) return { ok: true, status: "failed" };
      return { ok: true, status: "stored", cid: 42, partCount: 2 };
    });

    await expect(delivery.forward(delivery.payload, "inject")).resolves.toBe(false);
    expect(delivery.appState.pendingSubtitle).toBe(delivery.payload);
    expect(delivery.acknowledgements).toEqual([]);
    expect(delivery.flush()).toBe(false);
    delivery.confirmCid(42);
    expect(delivery.flush()).toBe(true);
    expect(delivery.flush()).toBe(false);
    await expect(delivery.appState.subtitleCacheSyncPending).resolves.toBe(true);
    expect(messages.map(({ cid }) => cid)).toEqual([0, 42, 42, 42]);
    expect(delivery.appState.pendingSubtitle).toBeNull();
    expect(delivery.acknowledgements).toEqual([
      { type: "BILI_SUBTITLE_STORED", routeKey: "bv1video::p2", captureId: "capture-2" }
    ]);
  });

  it("ignores an old stored receipt after navigating away and back to the same part", async () => {
    const reply = Promise.withResolvers();
    const delivery = createDelivery(() => reply.promise);
    const saving = delivery.forward(delivery.payload, "inject");
    delivery.navigate("nav-4");
    const replacement = { ...delivery.payload, navigationId: "nav-4", captureId: "capture-4" };
    delivery.appState.pendingSubtitle = replacement;
    reply.resolve({ ok: true, status: "stored", cid: 42 });
    await expect(saving).resolves.toBe(false);
    expect(delivery.appState.pendingSubtitle).toBe(replacement);
    expect(delivery.acknowledgements).toEqual([]);
  });

  it("keeps the captured rows available for manual retry after three failed attempts", async () => {
    let attempts = 0;
    const delivery = createDelivery(async () => {
      attempts += 1;
      return attempts <= 3 ? { ok: true, status: "failed" } : { ok: true, status: "stored", cid: 42 };
    });
    delivery.confirmCid(42);
    await expect(delivery.forward(delivery.payload, "inject")).resolves.toBe(false);
    expect(attempts).toBe(3);
    expect(delivery.appState.pendingSubtitle).toBe(delivery.payload);
    expect(delivery.flush()).toBe(false);
    expect(delivery.flush({ manual: true })).toBe(true);
    await expect(delivery.appState.subtitleCacheSyncPending).resolves.toBe(true);
    expect(attempts).toBe(4);
  });

  it("keeps the old rows and ends the loading state when retranscription fails", async () => {
    const oldCache = { cid: 42, rawSubtitle: [{ text: "旧字幕" }] };
    const appState = { injectBvid: "bv1video", cache: oldCache, tabState: { subtitleSource: "groq" } };
    const statuses = [];
    const messages = [];
    const noop = () => {};
    const regenerate = readFunctionWithContext(contentSource, "handleRegenerateGroqSubtitle", {
      appState,
      getSubtitleNavigationId: () => "nav-2",
      normalizeBvidCase: (value) => value.toLowerCase(),
      isTranscriptionRunning: () => false,
      confirmVideoForSubtitleAction: async () => ({ bvid: "bv1video", cid: 42, playInfo: { audio: [{ url: "test" }] } }),
      patchTranscriptionState: ({ phase }) => statuses.push(phase),
      resetTranscriptionState: () => statuses.push("idle"),
      renderContent: noop,
      getTidFromUrl: () => "2",
      cleanBilibiliTitle: (title) => title,
      document: { title: "测试" },
      location: { href: "" },
      getBvidFromUrl: () => "bv1video",
      summarizeMediaLocator: () => ({}),
      logContent: { info: noop },
      chrome: { runtime: { sendMessage: async (message) => {
        messages.push(message);
        return { ok: false, code: "HTTP_401", error: "转录失败" };
      } } },
      updateProgress: noop,
      clearPanelError: noop,
      showTranscriptionError: readFunctionWithContext(contentSource, "showTranscriptionError", {
        appState, showToast: noop,
        isAsrIdentityError: readFunctionWithContext(contentSource, "isAsrIdentityError", {}),
        mapAsrErrorToView: globalThis.BilitatoContentErrorMessages.mapAsrErrorToView
      })
    });
    await regenerate();
    expect(messages.map(({ action }) => action)).toEqual(["GET_AUDIO_URL"]);
    expect(appState.cache).toBe(oldCache);
    expect(appState.panelErrors.CC.title).toContain("Groq API Key");
    expect(appState.regeneratingSubtitle).toBe("");
    expect(statuses).toEqual(["running", "idle"]);
  });
});

it("uses the original subtitle version if the active part and cache change while summary starts", async () => {
  const bvid = "bv1video";
  const initial = { bvid, cid: 42, rawHash: "p1-original", updatedAt: 1, rawSubtitle: [{ text: "P1 原始字幕" }] };
  const started = Promise.withResolvers();
  const continueSummary = Promise.withResolvers();
  const writes = [];
  const inputs = [];
  const noop = () => {};
  let latest = initial;
  const run = readFunctionWithContext(backgroundSource, "runSingleTask", {
    customSessionSettings,
    getSummaryFormat,
    resolvePartContext: (_, context) => ({ bvid, ...context, partKey: `${bvid}::${context.cid}` }),
    getCache: async () => structuredClone(latest),
    getPartCacheForContext: (cache) => cache,
    logPartScopeDiagnostic: noop,
    buildPartScopeCacheMeta: () => ({}),
    createUsageTaskId: () => "summary-test",
    scheduleAutomaticMap: noop,
    logBackground: { info: noop },
    reportClientUsageEvent: ({ eventName }) => {
      if (eventName !== "task_started") return;
      started.resolve();
      return continueSummary.promise;
    },
    runWithDedup: (_, request) => request(),
    requestTaskResult: (_, __, ___, { cid, subtitleSnapshot }) => {
      inputs.push({ cid, subtitleSnapshot });
      return "第一 P 总结";
    },
    mergeCacheByBvid: (_, patch) => writes.push(patch),
    buildTaskSourcePatch: () => ({}),
    promotePendingSinglePartCacheForTab: noop,
    getSettingsForTaskResult: (settings) => settings,
    queueBackgroundOperation: noop,
    buildTaskRecoveryMetadata: () => ({})
  });
  const task = run(1, bvid, "summary", true, {}, { cid: 42, tid: "1" });
  await started.promise;
  latest = { bvid, cid: 43, updatedAt: 2, rawSubtitle: [{ text: "P2 字幕" }] };
  continueSummary.resolve();
  await expect(task).resolves.toBe("第一 P 总结");
  expect(inputs).toMatchObject([{ cid: 42, subtitleSnapshot: { ...initial, summaryFormat: "classic" } }]);
  expect(writes).toMatchObject([{ cid: 42, summary: "第一 P 总结" }]);
});

describe("CID-scoped AI cache with legacy subtitle flow", () => {
  it("leaves a missing-subtitle summary retryable instead of showing endless progress", async () => {
    const bvid = "bv1video";
    const cid = 42;
    const partKey = `${bvid}::${cid}`;
    const identity = { bvid, cid, partKey };
    const missingSubtitle = Object.assign(new Error("无字幕可供分析"), { code: "MISSING_SUBTITLE" });
    const attempts = [];
    const noop = () => {};
    const execute = readFunctionWithContext(backgroundSource, "executeTasksForTab", {
      getSummaryFormat,
      getTabState: async () => ({ activeBvid: bvid, activeCid: cid }),
      normalizeBvid: (value) => value,
      resolvePartContext: () => identity,
      logPartScopeDiagnostic: noop,
      hydrateCloudCacheIfNeeded: noop,
      setTaskStatus: (_, tasks, status) => attempts.push({ tasks, status }),
      setTaskStatusMap: (_, statusMap, _message, errors, context) => {
        attempts.push({ statusMap, code: errors.summary.code, partKey: context.partKey });
      },
      resolveStatusByError: () => "error",
      runSummarySegmentsTasks: async () => { throw missingSubtitle; }
    });

    await expect(execute(1, ["summary", "segments"], true, identity, bvid, {})).rejects.toBe(missingSubtitle);
    expect(attempts.at(-1)).toEqual({
      statusMap: { summary: "error", segments: "error" },
      code: "MISSING_SUBTITLE",
      partKey
    });
  });

  it.each(["same part", "switched part", "newer capture", "late success", "late failure"])("handles an embedded summary requested during subtitle persistence with %s", async (scenario) => {
    const bvid = "bv1gwpu61e4e";
    const cid = 42742385718;
    const writes = Promise.withResolvers();
    const response = Promise.withResolvers();
    const requestSent = Promise.withResolvers();
    const appState = {
      cache: null,
      subtitleCacheSyncPending: writes.promise,
      visibleProgressCompletedTaskIds: new Set(),
      sessionGeneratedTasks: new Set()
    };
    const sends = [];
    const alerts = [];
    const finished = [];
    const progressCompletions = [];
    const noop = () => {};
    let routeKey = `${bvid}|1`;
    let localPending = false;
    const cachedSubtitle = { bvid, cid, tid: "16", rawSubtitle: [{ text: "转录字幕" }] };
    const createVideoCachePartKey = (video, partCid) => `${video}::${partCid}`;
    const readScope = readFunctionWithContext(backgroundSource, "selectCachePart", {
      createVideoCachePartKey, cloneData: structuredClone
    });
    const matches = globalThis.BilitatoPartCache.matchesPart;
    const run = readFunctionWithContext(contentSource, "runTasks", {
      appState,
      hasLocalPendingTasks: () => localPending,
      setLocalPendingTasks: (_, pending) => { localPending = pending; },
      resolveCurrentBvid: () => bvid,
      getSubtitleNavigationId: () => routeKey,
      readVideoIdentity: () => ({ bvid, cid, navigationId: routeKey, tid: "1" }),
      getVerifiedSubtitleCidForCurrentRoute: () => cid,
      getCurrentRouteCid: () => cid,
      reportAsrSummaryPageStage: noop,
      getCurrentSubtitleRouteKey: () => routeKey,
      getCurrentRouteVideoKey: () => routeKey,
      sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
      needsSubtitleForTasks: () => true,
      getCurrentSubtitleDependencyState: () => ({ status: !appState.subtitleCacheSyncPending && appState.cache ? "ready" : "pending" }),
      showToast: (message) => alerts.push(message),
      setPanelError: (_, error) => alerts.push(error.message),
      renderContent: noop,
      hasUsableSubtitleCache: () => !!appState.cache?.rawSubtitle?.length,
      isTranscriptionRunning: () => false,
      buildTasksProgressTaskId: () => "summary",
      clearPanelError: noop,
      startAsymptoticPseudoProgress: noop,
      resolveVideoDurationMeta: () => null,
      resolveCid: () => cid,
      getTidFromUrl: globalThis.BilitatoContentUtils.getTidFromUrl,
      getCurrentRoutePartCount: () => 1,
      normalizeBvidCase: (value) => value.toLowerCase(),
      location: { href: "https://www.bilibili.com/video/BV1gwpU61E4e/?t=16" },
      logPartScopeDiagnostic: noop,
      logContent: { error: noop, info: noop },
      finishAsymptoticPseudoProgress: (...args) => progressCompletions.push(args),
      expandPanelAfterSummaryCompletion: () => finished.push(true),
      chrome: { runtime: { sendMessage: async (message) => {
        sends.push(message);
        const persisted = readScope({ bvid, parts: { [createVideoCachePartKey(bvid, cid)]: cachedSubtitle } }, message.taskContext);
        requestSent.resolve();
        if (scenario === "late success" || scenario === "late failure") return response.promise;
        return { ok: true, taskResults: { summary: matches(persisted, message.taskContext) && !!persisted?.rawSubtitle?.length } };
      } } }
    });

    const request = run(["summary"]);
    expect(sends).toHaveLength(0);
    if (scenario === "switched part") routeKey = `${bvid}|2`;
    if (scenario === "newer capture") {
      const newerWrite = Promise.withResolvers();
      appState.subtitleCacheSyncPending = newerWrite.promise;
      writes.resolve(true);
      await writes.promise;
      expect(sends).toHaveLength(0);
      appState.cache = cachedSubtitle;
      appState.subtitleCacheSyncPending = false;
      newerWrite.resolve(true);
    }
    appState.cache = cachedSubtitle;
    appState.subtitleCacheSyncPending = false;
    writes.resolve(true);
    if (scenario === "late success" || scenario === "late failure") {
      await requestSent.promise;
      routeKey = `${bvid}|2`;
      if (scenario === "late success") response.resolve({ ok: true, taskResults: { summary: true } });
      else response.reject(new Error("旧分 P 的模型请求失败"));
      await request;

      expect(sends).toMatchObject([{ action: "RUN_TASKS", bvid, taskContext: { cid } }]);
      expect({ alerts, finished, progressCompletions, localPending }).toEqual({
        alerts: [], finished: [], progressCompletions: [], localPending: true
      });
      return;
    }
    await request;

    expect(alerts).toEqual([]);
    if (scenario === "switched part") {
      expect(sends).toEqual([]);
      expect(finished).toEqual([]);
    } else {
      expect(sends).toMatchObject([{ action: "RUN_TASKS", bvid, taskContext: { cid, tid: "" } }]);
      expect(finished).toEqual([true]);
    }
  });

  it("uses the confirmed CID when an older subtitle cache contains a playback timestamp as its tid", () => {
    const matches = globalThis.BilitatoPartCache.matchesPart;
    expect(matches({ cid: 42742385718, tid: "16" }, { cid: 42742385718, tid: "1" })).toBe(true);
    expect(matches({ cid: 42742385718, tid: "16" }, { cid: 43947655454, tid: "16" })).toBe(false);
    expect(matches({ tid: "2" }, { tid: "3" })).toBe(false);
  });

  it("does not use a previous CID from the same BVID after a part change", () => {
    const appState = {
      injectBvid: "bv1video",
      injectCid: 42,
      injectCidRouteKey: "bv1video|1",
      tabState: { activeBvid: "bv1video", activeCid: 42, activeTid: "1" },
      playInfo: { _bvid: "bv1video", _cid: 42, _p: 1 }
    };
    const readCid = readFunctionWithContext(contentSource, "getCurrentRouteCid", {
      appState,
      location: { href: "https://www.bilibili.com/video/BV1video/?p=2" },
      getBvidFromUrl: () => "BV1video",
      normalizeBvidCase: (value) => String(value || "").toLowerCase(),
      normalizeComparablePartId: readStandaloneFunction(contentSource, "normalizeComparablePartId"),
      getRoutePartId: () => "2",
      getCurrentSubtitleRouteKey: () => "bv1video|2"
    });
    expect(readCid()).toBe(0);
    appState.tabState = { activeBvid: "bv1video", activeCid: 43, activeTid: "2" };
    expect(readCid()).toBe(43);
  });

  it("reads legacy root subtitles only for their own confirmed CID", () => {
    const backgroundRead = readFunctionWithContext(backgroundSource, "selectCachePart", {
      createVideoCachePartKey: (bvid, cid) => `${bvid}::${cid}`,
      cloneData: structuredClone
    });
    const contentRead = readContentCacheSelector({
      normalizeBvidCase: (value) => String(value || "").toLowerCase(),
      getRoutePartId: () => "",
      getCurrentRoutePartCount: () => 0,
      hasSubtitleInCache: (cache) => !!cache.rawSubtitle?.length
    });
    const root = { bvid: "bv1video", cid: 42, rawSubtitle: [{ text: "字幕" }], parts: {} };
    expect(backgroundRead(root, { cid: 42 })?.rawSubtitle).toEqual(root.rawSubtitle);
    expect(contentRead(root, root.bvid, 42)?.rawSubtitle).toEqual(root.rawSubtitle);
    expect(backgroundRead(root, { cid: 43 })).toBeNull();
    expect(contentRead(root, root.bvid, 43)).toBeNull();
    const unrelated = {
      ...root,
      subtitleLanguage: "zh",
      subtitleSource: "official",
      parts: { "bv1video::43": { cid: 43, summary: "P2 总结" } }
    };
    for (const selected of [backgroundRead(unrelated, { cid: 43 }), contentRead(unrelated, root.bvid, 43)]) {
      expect(selected).toMatchObject({ cid: 43, summary: "P2 总结" });
      for (const field of ["rawSubtitle", "subtitleLanguage", "subtitleSource"]) expect(selected).not.toHaveProperty(field);
    }
  });

  it("renders old tid=16 rows using the current P1 route", () => {
    const cache = { bvid: "bv1video", cid: 42, tid: "16", rawSubtitle: [{ text: "第一 P" }] };
    const appState = { tabState: {} };
    const calls = [];
    const apply = readFunctionWithContext(contentSource, "applyCacheSubtitleState", {
      appState,
      subtitleUiCoordinator: {},
      getSubtitleDiagnosticRowsMeta: () => ({}),
      logSubtitleDiagnostic: () => {},
      normalizeBvidCase: (value) => value.toLowerCase(),
      getRoutePartId: () => "1",
      isCacheForCurrentRouteVideo: (candidate) =>
        globalThis.BilitatoPartCache.matchesPart(candidate, { bvid: cache.bvid, cid: 42, tid: "1" }),
      hasUsableSubtitleCache: () => true,
      isAsrSubtitleSourceValue: () => false,
      markSubtitleUiReady: (_, bvid, p) => calls.push({ bvid, p }),
      getRawSubtitleRowsFromCache: (candidate) => candidate.rawSubtitle,
      commitSubtitleRows: (rows, { bvid, p, cid }) => calls.push({ bvid, p, cid, rows })
    });
    apply(cache, cache.bvid);
    expect(calls).toEqual([
      { bvid: cache.bvid, p: "1" },
      { bvid: cache.bvid, p: "1", cid: 42, rows: cache.rawSubtitle }
    ]);
    expect(appState.tabState.activeTid).toBe("1");
  });

  it("does not relabel P1 rows when a subtitle metadata patch switches the root to P2", async () => {
    const bvid = "bv1video";
    const p1 = { bvid, cid: 42, rawSubtitle: [{ text: "第一 P" }], subtitleLanguage: "en" };
    const directory = { ...p1, parts: { [`${bvid}::42`]: p1, [`${bvid}::43`]: { bvid, cid: 43 } } };
    const noop = () => {};
    const merge = readFunctionWithContext(backgroundSource, "mergeCacheByBvid", {
      scopeSummaryPatch,
      normalizeBvid: (value) => value.toLowerCase(),
      getCache: async () => directory,
      cloneData: structuredClone,
      cacheWriteLocks: new Map(),
      cacheMemory: new Map(),
      normalizeVideoCacheDirectory: (value) => value,
      resolvePartContext: (_, { cid }) => ({ partKey: `${bvid}::${cid}` }),
      TOP_LEVEL_SUBTITLE_CACHE_FIELDS: ["cid", "rawSubtitle", "subtitleSource", "subtitleLanguage"],
      VIDEO_CACHE_SCHEMA_VERSION: 3,
      getPartCacheFields: structuredClone,
      isEqualJSON: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      logCache: { debug: noop, info: noop },
      logBackground: { debug: noop },
      logCacheDirectorySnapshot: noop,
      chrome: { storage: { local: { set: async () => {} } } }
    });

    const merged = await merge(bvid, { cid: 43, subtitleSource: "official" });
    expect(merged).toMatchObject({ cid: 43, subtitleSource: "official" });
    expect(merged).not.toHaveProperty("rawSubtitle");
    expect(merged).not.toHaveProperty("subtitleLanguage");
    expect(merged.parts[`${bvid}::42`]).toEqual(p1);
  });

  it("keeps the newer captured subtitles when a pending single part is promoted during a write", async () => {
    const bvid = "bv1video";
    const pendingKey = `${bvid}::single-pending`;
    const partKey = `${bvid}::42`;
    const rows = [{ text: "新抓取的字幕" }];
    let directory = {
      bvid,
      parts: { [pendingKey]: { bvid, cid: 0, rawSubtitle: [{ text: "旧字幕" }] } }
    };
    const written = Promise.withResolvers();
    const finishWrite = Promise.withResolvers();
    const noop = () => {};
    const cloneData = structuredClone;
    const normalizeBvid = (value) => String(value || "").toLowerCase();
    const createVideoCachePartKey = (id, cid) => `${id}::${cid}`;
    const getCache = async () => cloneData(directory);
    const merge = readFunctionWithContext(backgroundSource, "mergeCacheByBvid", {
      scopeSummaryPatch,
      normalizeBvid,
      getCache,
      cloneData,
      cacheWriteLocks: new Map(),
      cacheMemory: new Map(),
      normalizeVideoCacheDirectory: (value) => value,
      resolvePartContext: (_, context) => ({
        pendingSinglePart: false,
        partKey: context.cid ? partKey : ""
      }),
      TOP_LEVEL_SUBTITLE_CACHE_FIELDS: ["cid", "rawSubtitle"],
      VIDEO_CACHE_SCHEMA_VERSION: 3,
      getPartCacheFields: cloneData,
      createSubtitleCacheKey: ({ language }) => `${partKey}::${language}`,
      isEqualJSON: (left, right) => JSON.stringify(left) === JSON.stringify(right),
      logCache: { debug: noop, info: noop },
      logBackground: { debug: noop },
      logCacheDirectorySnapshot: noop,
      chrome: { storage: { local: { set: async (values) => {
        written.resolve();
        await finishWrite.promise;
        directory = cloneData(values[`cache_${bvid}`]);
      } } } }
    });
    const promote = readFunctionWithContext(backgroundSource, "promotePendingSinglePartCache", {
      normalizeBvid, getCache, createVideoCachePartKey, cloneData, mergeCacheByBvid: merge,
      SINGLE_PART_PENDING_SUFFIX: "single-pending",
      DERIVED_PART_CACHE_FIELDS: []
    });

    const capture = merge(bvid, { cid: 42, rawSubtitle: rows });
    await written.promise;
    const promotion = promote(bvid, 42);
    finishWrite.resolve();
    await Promise.all([capture, promotion]);

    expect(directory.parts[partKey]?.rawSubtitle).toEqual(rows);
    expect(directory.parts).not.toHaveProperty(pendingKey);
  });

  it("preserves current subtitles on a storage miss, without keeping the cache after switching parts", async () => {
    const current = { bvid: "bv1video", cid: 42, rawSubtitle: [{ text: "当前字幕" }] };
    const appState = { tabState: { activeBvid: current.bvid }, cache: current };
    const syncs = new Map();
    const noop = () => {};
    let routeCid = 42;
    let routeTid = "1";
    const sync = readFunctionWithContext(contentSource, "syncActiveCacheByBvid", {
      appState,
      subtitleCacheSyncInFlight: syncs,
      normalizeBvidCase: (value) => String(value || "").toLowerCase(),
      getSubtitleNavigationId: () => `bv1video|${routeTid}`,
      getCurrentRouteCid: () => routeCid,
      getCurrentRoutePartCount: () => 2,
      getVerifiedSubtitleCidForCurrentRoute: () => 0,
      getRoutePartId: () => routeTid,
      chrome: { storage: { local: { get: async () => ({}) } } },
      selectCacheDirectoryPart: () => null,
      isCacheForCurrentRouteVideo: (cache) => cache?.cid === routeCid,
      hasSubtitleInCache: (cache) => !!cache?.rawSubtitle?.length,
      hasUsableSubtitleCache: () => false,
      logContent: { info: noop, warn: noop },
      logPartScopeDiagnostic: noop,
      applyCacheSubtitleState: noop,
      renderContent: noop
    });

    await expect(sync(current.bvid)).resolves.toBe(true);
    expect(appState.cache).toBe(current);
    expect(syncs.size).toBe(0);
    routeCid = 43;
    routeTid = "2";
    await expect(sync(current.bvid)).resolves.toBe(false);
    expect(appState.cache).toBeNull();
  });

  it("keeps subtitles at the top while AI results remain in CID parts", () => {
    expect(backgroundSource).toContain("const VIDEO_CACHE_SCHEMA_VERSION = 3");
    expect(backgroundSource).toContain("const TOP_LEVEL_SUBTITLE_CACHE_FIELDS");
    expect(backgroundSource).toContain("...rootSubtitlePatch");
    expect(backgroundSource).toContain('throw new Error("写入分 P 缓存时缺少 cid")');
  });

  it("selects the active CID before content consumes a storage change", () => {
    expect(contentSource).toContain("function selectCacheDirectoryPart(");
    expect(contentSource).toMatch(/cache: selectCacheDirectoryPart\([\s\S]*?getCurrentRouteCid\(\)/);
    expect(contentSource).toContain("const pendingPartKey = `${bvid.toLowerCase()}::single-pending`");
    expect(contentSource).toContain("if (allowPendingSinglePart && pendingPart");
    expect(contentSource).toContain('reason: "route_cid_pending"');
    expect(contentSource).toContain('console.log("[CACHE_DIRECTORY]"');
  });

  it("only allows a missing route CID for a confirmed single-part video", () => {
    expect(backgroundSource).toContain("Number(context?.partCount || 0) !== 1");
    expect(backgroundSource).toContain("function isPendingSinglePartContext");
    expect(backgroundSource).toContain("promotePendingSinglePartCache");
    expect(backgroundSource).toContain("Object.values(cache.parts)");
    expect(backgroundSource).toContain("allowPendingSinglePartCid");
    expect(backgroundSource).toContain('reason: "route_cid_pending"');
    expect(contentSource).toContain("return getCurrentRouteCid();");
    const matches = globalThis.BilitatoPartCache.matchesPart;
    expect(matches({ cid: 42 }, { partCount: 2 })).toBe(false);
    expect(matches({ cid: 42 }, { partCount: 1, tid: "1" })).toBe(true);
    expect(contentSource).toContain("allowPendingSinglePartCid");
  });

  it("uses confirmed single-part cache metadata while route CID is still unresolved", () => {
    const selectCacheDirectoryPart = readContentCacheSelector({
      normalizeBvidCase: (value) => String(value || "").toLowerCase(),
      getRoutePartId: () => "",
      getCurrentRoutePartCount: () => 0
    });
    const cache = {
      bvid: "BV1SINGLE",
      cid: 123,
      partCount: 1,
      parts: {
        "bv1single::123": {
          cid: 123,
          partCount: 1,
          rawSubtitle: [{ text: "单 P 字幕" }]
        }
      }
    };

    expect(selectCacheDirectoryPart(cache, "BV1SINGLE", 0)?.rawSubtitle).toHaveLength(1);

    cache.partCount = 2;
    expect(selectCacheDirectoryPart(cache, "BV1SINGLE", 0)).toBeNull();
  });

  it("recovers CID and part count from Bilibili pagelist metadata", () => {
    const selectBiliPagelistIdentity = readStandaloneFunction(backgroundSource, "selectBiliPagelistIdentity");
    const pages = [
      { page: 1, cid: 101 },
      { page: 2, cid: 202 },
    ];

    expect(selectBiliPagelistIdentity([{ page: 1, cid: 101 }, { page: 3, cid: 303 }], 2)).toEqual({ cid: 0, partCount: 2 });
    expect(selectBiliPagelistIdentity([{ page: 3, cid: 303 }], 3)).toEqual({ cid: 303, partCount: 1 });
    expect(selectBiliPagelistIdentity(pages, 2)).toEqual({ cid: 202, partCount: 2 });
    expect(selectBiliPagelistIdentity([{ page: 1, cid: 303 }], 1)).toEqual({ cid: 303, partCount: 1 });
    expect(backgroundSource).toContain("async function resolveSubtitleCaptureIdentity(");
    expect(backgroundSource).toContain("https://api.bilibili.com/x/player/pagelist?bvid=");
    expect(backgroundSource).toContain("async function resolveBiliPagelistIdentityInPage(");
    expect(backgroundSource).toContain('source: "pagelist_page"');
    expect(contentSource).toContain("rawBvid: String(getBvidFromUrl(location.href)");
    expect(contentSource).toContain("isSubtitleUiLoading() || appState.subtitleCacheSyncPending");
  });

  it("captures CID from Bilibili subtitle metadata before the subtitle body arrives", () => {
    expect(injectSource).toContain("function getSubtitleMetadataIdentity(rawUrl)");
    expect(injectSource).toContain('/\\/x\\/v2\\/subtitle\\/web\\/view$/i.test(parsed.pathname)');
    expect(injectSource).toContain('parsed.searchParams.get("oid")');
    expect(injectSource).toContain('parsed.searchParams.get("pid")');
    expect(injectSource).toContain("rememberSubtitleMetadataIdentity(url, requestMeta)");
    expect(injectSource).toContain("rememberSubtitleMetadataIdentity(rawUrl, this.__biliRequestMeta)");
    expect(injectSource).toContain('emitLog("subtitle_identity_observed"');
    expect(injectSource).toContain("subtitleIdentityMatchesRoute");
    expect(injectSource).toContain("Number(latestSubtitleIdentity?.aid || 0) > 0");
    expect(injectSource).toContain("Number(latestSubtitleIdentity.aid) === currentAid");
    expect(injectSource).toContain("Number(latestSubtitleIdentity.cid) === referenceCid");
    expect(injectSource).toContain("keepCurrentSubtitleIdentity");
    expect(injectSource.indexOf("subtitleIdentityMatchesRoute ? Number(latestSubtitleIdentity?.cid)"))
      .toBeLessThan(injectSource.indexOf("|| referenceCid;"));
    expect(backgroundSource).toContain("if (currentCid > 0) {");
  });

  it("does not trust a subtitle metadata CID until its AID and route CID agree", () => {
    const identityBlockStart = injectSource.indexOf("const subtitleIdentityMatchesRoute =");
    const identityBlockEnd = injectSource.indexOf("const cid =", identityBlockStart);
    const identityBlock = injectSource.slice(identityBlockStart, identityBlockEnd);

    expect(identityBlock).toContain("latestSubtitleIdentity?.verified === true");
    expect(identityBlock).toContain("Number(latestSubtitleIdentity.aid) === currentAid");
    expect(identityBlock).toContain("Number(latestSubtitleIdentity.cid) === referenceCid");
    expect(injectSource).toContain("const verified = aidMatches && cidMatches");
    expect(injectSource).toContain("aid: identity.aid");
  });

  it("reconciles a detected subtitle CID into the task cache after storage arrived first", () => {
    expect(contentSource).toContain("function getVerifiedSubtitleCidForCurrentRoute(");
    expect(contentSource).toContain("getCurrentRouteCid() || getVerifiedSubtitleCidForCurrentRoute(target)");
    expect(contentSource).toContain("syncActiveCacheByBvid(incomingBvid).catch(() => {})");
  });

  it("keeps captured rows pending until there is a confirmed CID", async () => {
    const capture = readFunctionWithContext(backgroundSource, "handleSubtitleCaptured", {
      normalizeBvid: (value) => String(value || "").toLowerCase(),
      resolveSubtitleCaptureIdentity: async () => ({ cid: 0, partCount: 2 }),
      logBackground: { info: () => {} }
    });
    await expect(capture(1, {
      bvid: "BV1video", p: 2, navigationId: "nav-2", subtitle: [{ text: "P2" }]
    })).resolves.toEqual({ status: "pending_identity", cid: 0, partCount: 2 });
  });

  it("logs subtitle reads, applied rows, skips, and discarded cache identities", () => {
    expect(backgroundSource).toContain('logBackground.info("subtitle_read_received"');
    expect(backgroundSource).toContain('logBackground.info("subtitle_read_stored"');
    expect(backgroundSource).toContain('logBackground.info("subtitle_sync_sent"');
    expect(contentSource).toContain('logContent.info("subtitle_rows_applied"');
    expect(contentSource).toContain('logContent.info("subtitle_rows_skipped"');
    expect(contentSource).toContain('logContent.warn("subtitle_rows_discarded"');
    expect(contentSource).toContain('logContent.warn("subtitle_cache_sync_discarded"');
    expect(contentSource).toContain('logContent.warn("subtitle_sync_discarded"');
  });

  it("restarts subtitle timing and DOM observation on inject route switches", () => {
    const routeSwitchStart = contentSource.indexOf('if (msgType === "BILI_ROUTE_SWITCH")');
    const routeSwitchEnd = contentSource.indexOf('if (msgType !== "BILI_SUBTITLE_DATA") return;', routeSwitchStart);
    const routeSwitchBlock = contentSource.slice(routeSwitchStart, routeSwitchEnd);

    expect(routeSwitchBlock).toContain("appState.injectBvidChangedAt = Date.now()");
    expect(routeSwitchBlock).toContain("beginSubtitleObservation(routeBvid)");
  });

  it("treats an omitted p parameter and p=1 as the same route part", () => {
    const normalizeComparablePartId = readStandaloneFunction(contentSource, "normalizeComparablePartId");
    expect(normalizeComparablePartId("")).toBe("1");
    expect(normalizeComparablePartId(null)).toBe("1");
    expect(normalizeComparablePartId("1")).toBe("1");
    expect(normalizeComparablePartId("01")).toBe("1");
    expect(normalizeComparablePartId("2")).toBe("2");
    expect(contentSource).toContain("&& routeTid === tabStateTid");
    expect(contentSource).toContain("`${bvid.toLowerCase()}|${normalizeComparablePartId(p)}`");
  });

  it("preserves current subtitles while the route CID is still unresolved", () => {
    expect(contentSource).toContain("const canPreserveCurrentSubtitleCache = !acceptedCache");
    expect(contentSource).toContain("&& !(routeCid > 0)");
    expect(contentSource).toContain("&& normalizeBvidCase(appState.cache?.bvid || \"\") === target");
    expect(contentSource).toContain("&& hasSubtitleInCache(appState.cache)");
    expect(contentSource).toContain('logPartScopeDiagnostic("cache_preserved_while_cid_pending"');
  });

  it("keeps verified ready subtitles when a same-route reset arrives late", () => {
    const normalizeComparablePartId = readStandaloneFunction(contentSource, "normalizeComparablePartId");
    const coordinator = {
      phase: "ready",
      routeKey: "bv1test|3",
      rowsRouteKey: "bv1test|3",
      rows: [{ text: "当前分 P 字幕" }],
      rowsCid: 300
    };
    const shouldPreserve = readFunctionWithContext(contentSource, "shouldPreserveReadySubtitleForRoute", {
      normalizeComparablePartId,
      subtitleUiCoordinator: coordinator,
      logSubtitleDiagnostic() {}
    });

    expect(shouldPreserve("BV1TEST", "3", 300)).toBe(true);
    expect(shouldPreserve("BV1TEST", "2", 300)).toBe(false);
    expect(shouldPreserve("BV1TEST", "3", 200)).toBe(false);
    coordinator.phase = "probing";
    expect(shouldPreserve("BV1TEST", "3", 300)).toBe(false);
    expect(contentSource).toContain("function shouldPreserveReadySubtitleForRoute(bvid, p, cid = 0)");
    expect(contentSource).toContain('subtitleUiCoordinator.phase === "ready"');
    expect(contentSource).toContain("subtitleUiCoordinator.rowsRouteKey === routeKey");
    expect(contentSource).toContain("if (targetCid > 0 && rowsCid !== targetCid) return false");
    expect(contentSource).toContain('logSubtitleDiagnostic("route_reset_preserved"');
    expect(contentSource).toContain("resetAllState({ preserveReadySubtitle })");
    expect(contentSource).toContain("if (!preserveReadySubtitle) clearCCListImmediately()");
  });

  it("keeps subtitle variants in the legacy top-level cache", () => {
    expect(backgroundSource).toContain("rootSubtitlePatch.subtitleVariants = variants");
    expect(backgroundSource).toContain("subtitleVariants: rootSubtitlePatch.subtitleVariants || current.subtitleVariants || {}");
  });
});
