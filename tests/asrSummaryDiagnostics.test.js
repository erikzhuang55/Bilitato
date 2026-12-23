import { afterEach, expect, it, vi } from "vitest";
import { createAsrSummaryDiagnostics } from "../utils/asrSummaryDiagnostics.js";

const route = { bvid: "bv1a23456789", cid: 42, navigationId: "navigation-1" };

function fakeSessionStorage() {
    const values = new Map();
    return {
        async get(key) {
            return { [key]: structuredClone(values.get(key)) };
        },
        async set(entries) {
            for (const [key, value] of Object.entries(entries)) values.set(key, structuredClone(value));
        },
        async remove(key) {
            values.delete(key);
        }
    };
}

afterEach(() => vi.useRealTimers());

it("keeps only recent recovery outcomes for the feedback video across worker restarts", async () => {
    vi.useFakeTimers();
    const storage = fakeSessionStorage();
    const diagnostics = createAsrSummaryDiagnostics(storage);
    for (let cid = 1; cid <= 10; cid++) {
        await diagnostics.recordRecovery(1, { bvid: route.bvid, cid, result: "PART_CHANGED" });
    }
    await diagnostics.recordRecovery(1, { bvid: "bvother", result: "IDENTITY_TIMEOUT" });
    const restored = createAsrSummaryDiagnostics(storage);
    expect((await restored.readRecovery(1, route.bvid)).map(row => row.cid)).toEqual([4, 5, 6, 7, 8, 9, 10]);
    expect(await restored.readRecovery(2, route.bvid)).toEqual([]);
    vi.advanceTimersByTime(30 * 60_000);
    expect(await restored.readRecovery(1, route.bvid)).toEqual([]);
    await restored.recordRecovery(1, { bvid: route.bvid, result: "IDENTITY_CONFLICT" });
    await restored.remove(1);
    expect(await restored.readRecovery(1, route.bvid)).toEqual([]);
});

it("keeps multiple stages under one ID after the background worker restarts", async () => {
    const storage = fakeSessionStorage();
    const writer = createAsrSummaryDiagnostics(storage);
    const id = await writer.start(1, route, "siliconflow", "FunAudioLLM/SenseVoiceSmall");
    await Promise.all([
        writer.record(1, { ...route, id }, "asr_returned", { rows: 62 }),
        writer.record(1, { ...route, id }, "cache_write", { cacheCid: 42, cachedRows: 62 })
    ]);
    const restarted = createAsrSummaryDiagnostics(storage);
    await restarted.record(1, { ...route, navigationId: "reloaded-navigation" }, "summary_payload", { subtitleChars: 1500 });

    expect(await restarted.read(1, route)).toMatchObject({
        id,
        events: [
            { stage: "asr_started" },
            { stage: "asr_returned", rows: 62 },
            { stage: "cache_write", cacheCid: 42, cachedRows: 62 },
            { stage: "summary_payload", subtitleChars: 1500 }
        ]
    });
});

it("does not associate a different part, tab, or superseded ASR run with the latest trace", async () => {
    const diagnostics = createAsrSummaryDiagnostics();
    const oldId = await diagnostics.start(1, route, "groq", "whisper-large-v3-turbo");
    const newId = await diagnostics.start(1, route, "groq", "whisper-large-v3-turbo");

    expect(await diagnostics.record(1, { ...route, id: oldId }, "page_sync")).toBeNull();
    expect(await diagnostics.record(1, { ...route, cid: 43 }, "summary_received")).toBeNull();
    expect(await diagnostics.record(1, { ...route, cid: 0, navigationId: "navigation-2" }, "summary_gate")).toBeNull();
    expect(await diagnostics.read(2, route)).toBeNull();
    expect(await diagnostics.read(1, route)).toMatchObject({ id: newId, events: [{ stage: "asr_started" }] });
});

it("does not attach an old run to a new feedback submission", async () => {
    vi.useFakeTimers();
    const diagnostics = createAsrSummaryDiagnostics();
    await diagnostics.start(1, route, "groq", "whisper-large-v3-turbo");
    vi.setSystemTime(Date.now() + 31 * 60 * 1000);

    expect(await diagnostics.read(1, route)).toBeNull();
});
