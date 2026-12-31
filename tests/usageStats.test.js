import { describe, it, expect, vi } from "vitest";
import "../content/usageStats.js";

const { record, period, dateKey, save, key } = globalThis.BilitatoUsage;
const at = new Date(2026, 11, 31, 23, 59).getTime();
const usage = { prompt_tokens: 40, completion_tokens: 10 };

describe("local usage", () => {
    it("keeps lifetime totals across year boundaries and trims daily rows", () => {
        let stats;
        for (let i = 0; i < 40; i++) stats = record(stats, { at: at + i * 86400000, task: "summary_segments_merged", usage });
        const now = at + 39 * 86400000;
        expect(dateKey(at, 1)).toBe("2027-01-01");
        expect(Object.keys(stats.days)).toHaveLength(30);
        for (const n of [1, 7, 30, 0]) {
            const { sum } = period(stats, n, now);
            expect(sum.calls).toBe(n || 40);
            expect(sum.byTask.summary_segments_merged).toBe(50 * (n || 40));
        }
        expect(period(stats, 1, now + 60000).sum.calls).toBe(0);
    });
    it("separates missing usage, total-only responses and audio minutes", () => {
        const stats = record(null, { at, task: "chat" });
        record(stats, { at, task: "translation", usage: { total_tokens: 300 } });
        record(stats, { at, task: "asr", seconds: 120 });
        expect(stats.total).toMatchObject({ tokens: 300, calls: 2, seconds: 120, unknown: 1, missingSplit: 1, transcriptions: 1 });
    });
    it("serializes simultaneous requests without retaining source content", async () => {
        let data = {};
        vi.stubGlobal("chrome", { storage: { local: {
            get: async () => structuredClone(data), set: async value => { data = value; }
        } } });
        try {
            await Promise.all(Array.from({ length: 8 }, () => save({ task: "chat", usage, text: "secret" })));
            expect(data[key].total).toMatchObject({ calls: 8, tokens: 400, input: 320, output: 80 });
            expect(JSON.stringify(data)).not.toContain("secret");
        } finally {
            vi.unstubAllGlobals();
        }
    });
});
