import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const helper = source.match(/async function recoverAsrAudioIdentity\([^)]*\) \{[\s\S]*?\n\}/)?.[0];
const scope = { bvid: "bv1video", cid: 202, tid: "2", navigationId: "nav-two" };
const initialMismatch = { audio_cid: 101 };
const currentRoute = {
    ok: true, bvid: "bv1video", rawBvid: "BV1Video", cid: 202, tid: "2",
    navigationId: "nav-two", playerCid: 202, playerBvid: "bv1video", playerPart: "2"
};

function setup(options = {}) {
    const sendMessage = options.sendMessage || vi.fn().mockResolvedValue(currentRoute);
    const resolveBiliPagelistIdentityInPage = options.resolvePagelist || vi.fn().mockResolvedValue({ cid: 202 });
    const fetchBiliPlayUrlForTab = options.fetchPlayurl || vi.fn().mockResolvedValue({ valid: true });
    const recordIdentityRecovery = vi.fn().mockResolvedValue(undefined);
    const context = {
        chrome: { tabs: { sendMessage } },
        normalizeBvid: value => String(value || "").toLowerCase(),
        resolveBiliPagelistIdentityInPage,
        fetchBiliPlayUrlForTab,
        recordIdentityRecovery,
        buildCompatAudioPayload: data => ({ streams: data.valid ? [{ url: "test-audio" }] : [] })
    };
    const recovery = Function(...Object.keys(context), `${helper}; return recoverAsrAudioIdentity;`)(...Object.values(context));
    return {
        recover: (signal = new AbortController().signal, deadline = undefined) =>
            recovery(1, scope, initialMismatch, signal, deadline),
        sendMessage, resolveBiliPagelistIdentityInPage, fetchBiliPlayUrlForTab, recordIdentityRecovery
    };
}

async function runWithTimers(operation) {
    const result = operation();
    await vi.runAllTimersAsync();
    return result;
}

describe("ASR audio identity recovery", () => {
    beforeEach(() => vi.useFakeTimers());
    afterEach(() => vi.useRealTimers());

    it("uses the independently verified part to recover a stale backend page identity", async () => {
        const ctx = setup();
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe("STALE_PAGE_STATE_RECOVERED");
        expect(result.media).toMatchObject({ pageBvid: scope.bvid, cid: scope.cid, tid: scope.tid, url: "test-audio" });
        expect(ctx.resolveBiliPagelistIdentityInPage).toHaveBeenCalledWith(1, "BV1Video", "2");
        expect(ctx.fetchBiliPlayUrlForTab).toHaveBeenCalledOnce();
        expect(ctx.fetchBiliPlayUrlForTab).toHaveBeenCalledWith(1, expect.objectContaining({ cid: 202, rawBvid: "BV1Video" }), expect.anything());
        expect(ctx.recordIdentityRecovery).toHaveBeenCalledOnce();
    });

    it.each([35, 300])("rechecks on player update or fallback after %i ms", async (elapsed) => {
        const lagged = { ...currentRoute, playerCid: 101, playerPart: "1" };
        const sendMessage = vi.fn()
            .mockResolvedValueOnce(lagged).mockResolvedValueOnce(lagged)
            .mockImplementationOnce(() => new Promise(resolve => setTimeout(() => resolve(currentRoute), elapsed)))
            .mockResolvedValue(currentRoute);
        const ctx = setup({ sendMessage });
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe("PLAYER_SYNC_RECOVERED");
        expect(result.detail.attempts).toBe(2);
        expect(sendMessage.mock.calls[2][1]).toMatchObject({ waitMs: 300, navigationId: "nav-two", cid: 202 });
        expect(result.detail.elapsedMs).toBe(elapsed);
        expect(ctx.resolveBiliPagelistIdentityInPage).toHaveBeenCalledOnce();
        expect(ctx.fetchBiliPlayUrlForTab).toHaveBeenCalledOnce();
    });

    it.each([
        ["PART_CHANGED", { ...currentRoute, tid: "3", navigationId: "nav-three" }],
        ["VIDEO_CHANGED", { ...currentRoute, bvid: "bv1other", navigationId: "nav-three" }],
        ["NAVIGATION_CANCELLED", { ...currentRoute, navigationId: "nav-back-to-two" }]
    ])("cancels old tasks when a route changes (%s)", async (code, route) => {
        const ctx = setup({ sendMessage: vi.fn().mockResolvedValue(route) });
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe(code);
        expect(result.media).toBeNull();
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
        expect(ctx.recordIdentityRecovery).toHaveBeenCalledOnce();
    });

    it("rejects a stale requested CID and never rebinds its task to a different part", async () => {
        const ctx = setup({ resolvePagelist: vi.fn().mockResolvedValue({ cid: 303 }) });
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe("IDENTITY_CONFLICT");
        expect(result.media).toBeNull();
        expect(result.detail.pagelistCid).toBe(303);
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
    });

    it("does not use an audio response if navigation changed while it was being extracted", async () => {
        const sendMessage = vi.fn()
            .mockResolvedValueOnce(currentRoute).mockResolvedValueOnce(currentRoute)
            .mockResolvedValue({ ...currentRoute, tid: "3", navigationId: "nav-three" });
        const ctx = setup({ sendMessage });
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe("PART_CHANGED");
        expect(result.media).toBeNull();
        expect(ctx.fetchBiliPlayUrlForTab).toHaveBeenCalledOnce();
    });

    it("honors the frontend deadline when the pagelist request never responds", async () => {
        const ctx = setup({ resolvePagelist: vi.fn().mockImplementation(() => new Promise(() => {})) });
        const result = await runWithTimers(() => ctx.recover(undefined, Date.now() + 1200));
        expect(result.result).toBe("IDENTITY_TIMEOUT");
        expect(result.detail.elapsedMs).toBe(1200);
        expect(result.media).toBeNull();
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
    });

    it("fails closed when the route cannot be verified", async () => {
        const ctx = setup({ sendMessage: vi.fn().mockResolvedValue(null) });
        const result = await runWithTimers(() => ctx.recover());
        expect(result.result).toBe("IDENTITY_UNKNOWN");
        expect(result.detail.elapsedMs).toBeLessThanOrEqual(7000);
        expect(ctx.resolveBiliPagelistIdentityInPage).not.toHaveBeenCalled();
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
    });
});
