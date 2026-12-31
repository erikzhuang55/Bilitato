import { readFileSync } from "node:fs";
import { describe, expect, it, vi } from "vitest";
import { normalizePromptSettings } from "../utils/promptBuilder.js";
import "../content/partCache.js";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const section = (from, to) => source.slice(source.indexOf(from), source.indexOf(to, source.indexOf(from)));
const bvid = "bv1example";
const identity = { bvid, cid: 10, tid: "1", partCount: 2 };
const settings = (format, mode = "guided") => ({
  model: "test",
  promptSettings: normalizePromptSettings({ mode, guided: { format, detail: "detailed" } })
});

function setup() {
  const directory = {
    bvid, schemaVersion: 2, parts: {
      [bvid + "::10"]: { ...identity, summary: "经典", summaryCacheSource: "cloud", segments: ["分段"] },
      [bvid + "::20"]: { ...identity, cid: 20, summary: "第二分 P" }
    }
  };
  const tabState = { activeBvid: bvid, activeCid: 10, activeTid: "1", activePartCount: 2 };
  let current = settings("classic");
  const log = { info: vi.fn(), debug: vi.fn(), error: vi.fn() };
  const context = {
    chrome: { storage: { local: { set: vi.fn() } } },
    cacheMemory: new Map([[bvid, directory]]), cacheWriteLocks: new Map(), taskStateWriteLocks: new Map(),
    VIDEO_CACHE_SCHEMA_VERSION: 2, SINGLE_PART_PENDING_SUFFIX: "single-pending",
    getCache: async () => context.cacheMemory.get(bvid),
    getTabState: async () => tabState, updateTabState: async (_, patch) => Object.assign(tabState, patch),
    getResolvedSettings: async () => current, getPromptSettingsFromSync: async () => current.promptSettings,
    mergeSettings: async (patch) => (current = { ...current, ...patch }),
    getCloudCacheReadPrefs: vi.fn(), fetchCloudVideoCacheRow: vi.fn(), saveVideoCacheRow: vi.fn(),
    shouldSkipCloudCacheRead: async () => false, isSupabaseEnabled: () => true,
    logBackground: log, logCache: log, logPartScopeDiagnostic: vi.fn(),
    buildPartScopeCacheMeta: vi.fn(), logCacheDirectorySnapshot: vi.fn(),
    inFlight: new Map(), customSessionSettings: value => value, createUsageTaskId: () => "summary-test",
    reportClientUsageEvent: vi.fn(), queueBackgroundOperation: vi.fn(), scheduleAutomaticMap: vi.fn(),
    requestTaskResult: vi.fn(async (_, __, config) => config.promptSettings.guided.format + " 结果"),
    buildTaskRecoveryMetadata: vi.fn(),
    promotePendingSinglePartCacheForTab: vi.fn(), runTasksForTab: vi.fn()
  };
  const code = [
    section("function getSummaryFormat(", "function buildUsageErrorPayload("),
    section("function normalizeBvid(", "function makeSubtitleHash("),
    section("function runWithDedup(", "function appendMetrics("),
    section("async function runSingleTask(", "async function runSummarySegmentsTasks("),
    section("function getSettingsForTaskResult(", "async function reportTaskInitialFailure("),
    section("function buildTaskSourcePatch(", "function buildCloudPartFilter("),
    section("async function setTaskStatusMap(", "async function runSummarySegmentsInQuality("),
    section("const DERIVED_PART_CACHE_FIELDS", "function compareSemver("),
    section("function normalizeSummaryDraft(", "function reportDailyFeatureUsage("),
    section("function scopeSummaryPatch(", "function normalizeSettings("),
    section("function hasTaskResult(", "function buildCloudSelectColumns("),
    section("async function hydrateCloudCacheIfNeeded(", "async function saveVideoCacheRow("),
    section("async function persistCloudFeaturePatch(", "async function getOrCreateAnonymousUserId("),
    'async function handleMessage(msg, sender = {}) { const tabId = msg.tabId || sender.tab?.id;',
    section('if (msg.action === "SET_SUMMARY_FORMAT")', 'if (msg.action === "RUN_SEGMENTS_RETRY_TEST")'),
    "}"
  ].join("\n");
  const api = new Function(...Object.keys(context), code + `
    return { handleMessage, mergeCacheByBvid, hydrateCloudCacheIfNeeded, persistCloudFeaturePatch,
      applySummarySegmentsResults, setTaskStatus, buildDerivedCacheClearPatch, buildUsageEventMetadata, runSingleTask };
  `)(...Object.values(context));
  return { ...context, ...api, tabState };
}

describe("summary format cache", () => {
  it("switches without invoking AI or cloud, preserves settings and isolates parts", async () => {
    const api = setup();
    const choose = format => api.handleMessage({ ...identity, tabId: 1, action: "SET_SUMMARY_FORMAT", format });
    const first = await choose("qa");
    expect(first.tabState.summaryChoice.format).toBe("qa");
    expect((await api.getResolvedSettings()).promptSettings.guided).toMatchObject({ format: "classic", detail: "detailed" });
    expect(first.cache).toMatchObject({ summary: "", summaryCacheSource: "", segments: ["分段"] });
    await api.mergeCacheByBvid(bvid, { ...identity, summaryFormat: "qa", summary: "问答", summaryCacheSource: "local" });
    expect((await choose("notes")).cache.summary).toBe("");
    expect((await choose("classic")).cache.summary).toBe("经典");
    expect((await choose("qa")).cache.summary).toBe("问答");
    expect((await api.handleMessage({ action: "GET_CACHE", tabId: 1, skipCloud: true })).cache.summary).toBe("问答");
    expect((await api.handleMessage({ action: "GET_CACHE", bvid, cid: 20, skipCloud: true })).cache.summary).toBe("第二分 P");
    expect(api.fetchCloudVideoCacheRow).not.toHaveBeenCalled();
    expect(api.runTasksForTab).not.toHaveBeenCalled();
    await expect(choose("invalid")).rejects.toThrow("不支持的总结方式");
  });

  it("reuses a cached summary only for the selected format and preserves existing segments", async () => {
    const api = setup();
    const run = format => api.runSingleTask(1, bvid, "summary", false, settings(format), identity);
    expect(await run("classic")).toBe("经典");
    expect(await run("qa")).toBe("qa 结果");
    expect(await run("qa")).toBe("qa 结果");
    expect(await run("notes")).toBe("notes 结果");
    expect(await run("classic")).toBe("经典");
    expect(api.requestTaskResult).toHaveBeenCalledTimes(2);
    expect((await api.getCache(bvid)).parts[bvid + "::10"].segments).toEqual(["分段"]);
  });

  it("archives a late paired result under the initiating format without completing the newer task", async () => {
    const api = setup();
    const qa = { ...identity, summaryFormat: "qa" };
    const notes = { ...identity, summaryFormat: "notes" };
    await api.setTaskStatus(1, ["summary"], "processing", "", qa);
    await api.setTaskStatus(1, ["summary"], "processing", "", notes);
    await api.applySummarySegmentsResults(1, bvid, { summary: { ok: true, data: "旧任务" } }, { taskContext: qa });
    expect(api.tabState.summaryTaskFormat).toBe("notes");
    expect(api.tabState.taskStatus.summary).toBe("processing");
    await api.applySummarySegmentsResults(1, bvid, { summary: { ok: true, data: "新任务" } }, { taskContext: notes });
    expect(api.tabState.taskStatus.summary).toBe("done");
    const directory = await api.getCache(bvid);
    const part = directory.parts[bvid + "::10"];
    expect(part.summary).toBe("经典");
    expect(part.summaryVariants).toMatchObject({ qa: { summary: "旧任务" }, notes: { summary: "新任务" } });
    expect(api.buildDerivedCacheClearPatch(directory).parts[bvid + "::10"].summaryVariants).toEqual({});
  });

  it.each(["qa", "notes", "custom"])("keeps %s summaries off the shared cloud cache and tags task events", async format => {
    const api = setup();
    const config = settings(format, format === "custom" ? "custom" : "guided");
    const result = await api.hydrateCloudCacheIfNeeded(bvid, ["summary"], config, identity);
    expect(result.cache.summary).toBe("");
    expect(api.fetchCloudVideoCacheRow).not.toHaveBeenCalled();
    const summary = "正文".repeat(100);
    expect(await api.persistCloudFeaturePatch(bvid, config, { summary }, identity)).toBe(false);
    await api.persistCloudFeaturePatch(bvid, config, { summary, segments: [1, 2, 3] }, identity);
    expect(api.saveVideoCacheRow.mock.calls[0][2]).toMatchObject({ segments: [1, 2, 3] });
    expect(api.saveVideoCacheRow.mock.calls[0][2]).not.toHaveProperty("summary");
    expect(api.buildUsageEventMetadata({ eventName: "task_success", featureName: "summary_segments_merged" }, config))
      .toMatchObject({ summary_format: format, summary_detail: "detailed" });
  });
});
