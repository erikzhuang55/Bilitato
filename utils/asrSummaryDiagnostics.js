const MAX_AGE_MS = 30 * 60 * 1000;
const ASR_STAGES = new Set(["asr_started", "asr_returned", "cache_write", "asr_failed"]);
const CODE_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;

export function asrDiagnosticCode(value, fallback = "") {
    return typeof value === "string" && CODE_PATTERN.test(value) ? value : fallback;
}

export function createAsrSummaryDiagnostics(storage) {
    const current = new Map();
    const pending = new Map();
    const storageKey = tabId => `asrSummaryDiagnostic_${tabId}`;
    const recoveryKey = tabId => `videoIdentityRecovery_${tabId}`;
    async function recentRecovery(tabId) {
        const key = recoveryKey(tabId);
        const stored = await storage.get(key);
        return (stored[key] || []).filter(event => Date.now() - event.at < MAX_AGE_MS);
    }

    function queue(tabId, operation) {
        if (!tabId) return Promise.resolve(null);
        const next = (pending.get(tabId) || Promise.resolve())
            .then(operation)
            .catch(() => null);
        pending.set(tabId, next);
        void next.then(() => {
            if (pending.get(tabId) === next) pending.delete(tabId);
        });
        return next;
    }

    async function load(tabId) {
        if (!current.has(tabId)) {
            const key = storageKey(tabId);
            const stored = await storage?.get(key).catch(() => null);
            current.set(tabId, stored?.[key] || null);
        }
        const trace = current.get(tabId);
        return trace && Date.now() - trace.startedAt < MAX_AGE_MS ? trace : null;
    }

    async function save(tabId, trace) {
        current.set(tabId, trace);
        await storage?.set({ [storageKey(tabId)]: trace }).catch(() => {});
        return trace.id;
    }

    function matches(trace, { bvid, cid, navigationId, id }) {
        if (!trace || trace.bvid !== bvid || (id && trace.id !== id)) return false;
        return Number(cid) > 0
            ? trace.cid === Number(cid)
            : !!navigationId && trace.navigationId === navigationId;
    }

    return {
        recordRecovery(tabId, detail) {
            return queue(tabId, async () => {
                const events = await recentRecovery(tabId);
                events.push({ ...detail, at: Date.now() });
                await storage.set({ [recoveryKey(tabId)]: events.slice(-8) });
            });
        },
        readRecovery(tabId, bvid) {
            return queue(tabId, async () => (await recentRecovery(tabId)).filter(event => event.bvid === bvid));
        },
        start(tabId, { bvid, cid, navigationId }, provider, model) {
            if (!bvid || !Number.isSafeInteger(cid) || cid <= 0) return Promise.resolve(null);
            return queue(tabId, () => {
                const startedAt = Date.now();
                return save(tabId, {
                    id: crypto.randomUUID(),
                    bvid,
                    cid: Number(cid),
                    navigationId,
                    startedAt,
                    events: [{ stage: "asr_started", at: startedAt, provider, model }]
                });
            });
        },
        record(tabId, identity, stage, detail = {}) {
            return queue(tabId, async () => {
                const trace = await load(tabId);
                if (!matches(trace, identity)) return null;
                const events = [...trace.events, { stage, at: Date.now(), ...detail }];
                const tail = events.filter(event => !ASR_STAGES.has(event.stage)).slice(-16);
                return save(tabId, {
                    ...trace,
                    events: events.filter(event => ASR_STAGES.has(event.stage) || tail.includes(event))
                });
            });
        },
        read(tabId, identity) {
            return queue(tabId, async () => {
                const trace = await load(tabId);
                if (!matches(trace, identity)) return null;
                const { id, bvid, cid, events } = trace;
                return { id, bvid, cid, events };
            });
        },
        remove(tabId) {
            return queue(tabId, async () => {
                current.delete(tabId);
                await storage?.remove(storageKey(tabId));
                await storage?.remove(recoveryKey(tabId));
            });
        }
    };
}
