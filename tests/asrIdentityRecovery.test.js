import { readFileSync } from "node:fs";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const helper = source.match(/async function recoverAsrAudioIdentity\([^)]*\) \{[\s\S]*?\n\}/)?.[0];
const extractAudioSource = source.match(/    static async extractAudioSourceFromTab\([\s\S]*?\n    \}/)?.[0];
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

describe("initial ASR audio selection", () => {
    function setupSelection(identity) {
        const fetchBiliPlayUrlForTab = vi.fn().mockResolvedValue({ audio: true });
        const getCurrentBiliVideoIdentity = vi.fn().mockResolvedValue(identity);
        const context = {
            getCurrentBiliVideoIdentity, fetchBiliPlayUrlForTab,
            buildCompatAudioPayload: data => ({ streams: data.audio ? [{ url: "test-audio" }] : [] }),
            normalizeBvid: value => String(value || "").toLowerCase(),
            logASR: { warn: vi.fn() },
            createAppError: (code, message) => Object.assign(new Error(message), { code }),
            attachSentryContext: (error, sentryContext) => Object.assign(error, { sentryContext })
        };
        const provider = Function(...Object.keys(context), `return class { ${extractAudioSource} }`)(...Object.values(context));
        return { select: extra => provider.extractAudioSourceFromTab(1, { ...scope, ...extra }), fetchBiliPlayUrlForTab };
    }

    it("reports playback codes without logging signed fallback addresses and keeps verified fallback working", async () => {
        const ctx = setupSelection(currentRoute);
        ctx.fetchBiliPlayUrlForTab.mockRejectedValue(Object.assign(new Error("private"), {
            code: "DOWNLOAD_PLAYURL_API_FAILED", biliCode: -404
        }));
        const audioUrl = "https://example.org/audio?token=private";
        await expect(ctx.select({ audioUrl, audioCid: 101 })).rejects.toMatchObject({
            code: "ASR_AUDIO_FETCH_FAILED",
            sentryContext: { audio_source_stage: "playback", audio_bili_code: -404, audio_fallback: "cid_mismatch" }
        });
        await expect(ctx.select({ audioUrl, audioCid: 202 })).resolves.toMatchObject({ url: audioUrl });
    });

    it("distinguishes an empty audio list from a playback request error", async () => {
        const ctx = setupSelection(currentRoute);
        ctx.fetchBiliPlayUrlForTab.mockResolvedValue({ dash: { audio: [] } });
        await expect(ctx.select()).rejects.toMatchObject({
            sentryContext: { audio_source_stage: "streams", audio_has_dash: true, audio_stream_count: 0, audio_fallback: "missing" }
        });
    });

    it("reports stale page identity before requesting a playurl for the previous part", async () => {
        const ctx = setupSelection({ bvid: scope.bvid, cid: 101, page: 1 });
        await expect(ctx.select()).rejects.toMatchObject({
            code: "PART_IDENTITY_MISMATCH",
            sentryContext: { audio_cid: 101 }
        });
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
    });

    it("does not fetch audio for a different video", async () => {
        const ctx = setupSelection({ bvid: "bv1other", cid: scope.cid });
        await expect(ctx.select()).rejects.toMatchObject({ code: "ASR_AUDIO_SOURCE_BVID_MISMATCH" });
        expect(ctx.fetchBiliPlayUrlForTab).not.toHaveBeenCalled();
    });

    it("fetches the requested part when the background identity is current", async () => {
        const identity = { bvid: scope.bvid, cid: scope.cid, page: 2 };
        const ctx = setupSelection(identity);
        await expect(ctx.select()).resolves.toMatchObject({ cid: 202, tid: "2", url: "test-audio" });
        expect(ctx.fetchBiliPlayUrlForTab).toHaveBeenCalledOnce();
        expect(ctx.fetchBiliPlayUrlForTab.mock.calls[0].slice(0, 2)).toEqual([1, identity]);
    });
});

describe("ASR preparation", () => {
    function prepare(asrProvider = "groq") {
        const audio = Promise.withResolvers();
        const check = Promise.withResolvers();
        const operationController = new AbortController();
        const provider = {
            extractAudioSourceFromTab: vi.fn(() => audio.promise),
            ensureGroqConnectivity: vi.fn(() => check.promise)
        };
        const context = {
            asrProvider, operationController, scope, bvid: scope.bvid, cid: scope.cid,
            tabId: 1, payload: scope, asrApiKey: "test", asrBaseUrl: "https://example.com",
            normalizeBvid: value => value, createUserAbortedError: () => new Error("cancelled")
        };
        const block = source.slice(source.indexOf("const selectAudio = async () =>"),
            source.indexOf("const activeIdentity = await getTabState(tabId)", source.indexOf("const selectAudio = async () =>")));
        const run = Function(...Object.keys(context), `return (async () => { let media; ${block} return media; })();`);
        const result = run.call(provider, ...Object.values(context));
        return { audio, check, provider, result, signal: operationController.signal };
    }

    it("starts both Groq checks immediately and waits for authorization", async () => {
        const { audio, check, provider, result } = prepare();
        expect(provider.extractAudioSourceFromTab).toHaveBeenCalledOnce();
        expect(provider.ensureGroqConnectivity).toHaveBeenCalledOnce();
        audio.resolve({ url: "test", cid: scope.cid });
        const ready = vi.fn();
        result.then(ready);
        await new Promise(resolve => setTimeout(resolve, 0));
        expect(ready).not.toHaveBeenCalled();
        check.resolve(200);
        await expect(result).resolves.toMatchObject({ cid: scope.cid });
    });

    it.each(["audio", "check"])("cancels the sibling and keeps the original %s failure", async failed => {
        const task = prepare();
        const error = new Error(failed);
        task[failed].reject(error);
        await expect(task.result).rejects.toBe(error);
        expect(task.signal.aborted).toBe(true);
        task[failed === "check" ? "audio" : "check"].resolve();
    });

    it.each(["mimo", "siliconflow"])("skips Groq checks for %s", async providerName => {
        const { provider, result, audio } = prepare(providerName);
        audio.resolve({ url: "test", cid: scope.cid });
        await expect(result).resolves.toMatchObject({ cid: scope.cid });
        expect(provider.ensureGroqConnectivity).not.toHaveBeenCalled();
    });
});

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
