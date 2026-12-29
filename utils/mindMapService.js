import { generateMindMap } from "./mindMapEngine.js";

const prefix = "mindmap_";

function findNode(tree, id) {
    if (tree.id === id) return tree;
    for (const child of tree.children) {
        const found = findNode(child, id);
        if (found) return found;
    }
}

function display(version) {
    if (!version) return null;
    const map = structuredClone(version.tree);
    for (const [id, patch] of Object.entries(version.edits)) {
        Object.assign(findNode(map, id), patch);
    }
    return map;
}

function protectedMap(record) {
    return [record.current, record.previous].some(version => version && Object.keys(version.edits).length);
}

export function createMindMapService({ storage, identity, verify, source, request }) {
    const jobs = new Map();
    const failures = new Map();
    let pending = Promise.resolve();

    function serialize(action) {
        const result = pending.then(action);
        pending = result.catch(() => {});
        return result;
    }

    function notify(part) {
        const { bvid, cid, tid } = part;
        return storage.set({ bilitato_map_changed: { bvid, cid, tid, at: Date.now(), id: crypto.randomUUID() } });
    }

    async function write(key, part, data) {
        if (data) {
            data.revision = crypto.randomUUID();
            await storage.set({ [key]: data });
        } else {
            await storage.remove(key);
        }
        await notify(part);
    }

    async function renderState(key, data, part) {
        const job = jobs.get(key);
        const visible = data.preview || data.current;
        const stale = visible && visible.hash !== (await source(part)).fingerprint;
        return {
            map: display(data.current), preview: display(data.preview), edited: !!Object.keys(data.current?.edits || {}).length,
            rawBvid: data.rawBvid, hasPrevious: !!data.previous, revision: data.revision || "", busy: !!job,
            startedAt: job?.startedAt, batch: job?.batch,
            progress: job?.progress || "", error: failures.get(key)?.error || "", stale: !!stale
        };
    }

    async function generate(key, part, job, tabId) {
        const { signal } = job.controller;
        try {
            const { rows, untimed, fingerprint } = await source(part);
            if (!fingerprint) throw new Error("无法校验字幕，请刷新后重试。");
            const last = failures.get(key);
            const checkpoint = last?.hash === fingerprint ? last.checkpoint : new Map();
            job.hash = fingerprint;
            job.checkpoint = checkpoint;
            failures.delete(key);
            const progress = (message, batch) => { job.progress = message; job.batch = batch; };
            const tree = await generateMindMap({
                rows, untimed, checkpoint, signal, progress,
                request: async (prompt, budget) => {
                    await verify(tabId, part);
                    signal.throwIfAborted();
                    return request(prompt, signal, tabId, part, budget, progress);
                }
            });
            await serialize(async () => {
                if (jobs.get(key) !== job) return;
                const rawBvid = await verify(tabId, part);
                if ((await source(part)).fingerprint !== fingerprint) throw new Error("当前字幕已更新，请重新生成导图。");
                const record = (await storage.get(key))[key] || {};
                record.rawBvid = rawBvid;
                signal.throwIfAborted();
                const version = { tree, edits: {}, hash: fingerprint };
                if (record.current) record.preview = version;
                else record.current = version;
                await write(key, part, record);
                jobs.delete(key);
            });
        } catch (error) {
            if (jobs.get(key) !== job) return;
            jobs.delete(key);
            if (!signal.aborted) {
                failures.set(key, { hash: job.hash, checkpoint: job.checkpoint, error: error.message || "生成失败，请重试。" });
                if (failures.size > 4) failures.delete(failures.keys().next().value);
            }
            await notify(part);
        }
    }

    async function handle(tabId, payload = {}) {
        const part = identity(payload);
        if (!part.bvid || !part.cid) throw new Error("正在识别当前分 P，请稍候再试");
        const key = prefix + part.bvid + "_" + part.cid;
        const op = payload.op;
        if (op === "get") return renderState(key, (await storage.get(key))[key] || {}, part);
        return serialize(async () => {
            const data = (await storage.get(key))[key] || {};
            const active = jobs.get(key);
            const state = () => renderState(key, data, part);
            if (op === "cancel") {
                active?.controller.abort();
                jobs.delete(key);
                failures.delete(key);
                await notify(part);
                return state();
            }
            if (op === "generate" || op === "auto") {
                if (active || data.preview || (op === "auto" && (protectedMap(data) || data.current))) return state();
                await verify(tabId, part);
                const job = { controller: new AbortController(), progress: "正在读取字幕…", startedAt: Date.now() };
                jobs.set(key, job);
                void generate(key, part, job, tabId).catch(console.error);
                await notify(part);
                return state();
            }
            if (active) throw new Error("导图生成中，请稍后再试。");
            if (payload.revision !== (data.revision || "")) throw new Error("导图已在其他窗口更新，请刷新后重试。");
            if (op === "delete") {
                failures.delete(key);
                await write(key, part, null);
                return renderState(key, {}, part);
            }
            if (!data.current) throw new Error("导图已失效，请重新生成。");
            if (op === "edit" || op === "reset") {
                const nodeId = String(payload.nodeId ?? payload.id ?? "");
                const node = nodeId && findNode(data.current.tree, nodeId);
                if (!node) throw new Error("未找到知识点");
                const title = String(payload.title ?? node.title).trim();
                const description = String(payload.description ?? node.description).trim();
                if (!title || title.length > 120 || description.length > 2000) throw new Error("请检查标题和解释的长度");
                if (op === "reset" || (node.title === title && node.description === description)) {
                    delete data.current.edits[nodeId];
                } else {
                    data.current.edits[nodeId] = { title, description };
                }
            } else if (op === "accept" && data.preview) {
                data.previous = data.current;
                data.current = data.preview;
                delete data.preview;
            } else if (op === "discard" && data.preview) {
                delete data.preview;
            } else if (op === "restore" && data.previous) {
                [data.current, data.previous] = [data.previous, data.current];
            } else throw new Error("操作已失效，请刷新后重试。");
            failures.delete(key);
            await write(key, part, data);
            return state();
        });
    }

    function clear(bvid) {
        return serialize(async () => {
            const matches = key => key.startsWith(prefix + (bvid ? bvid + "_" : ""));
            for (const [key, job] of jobs) {
                if (!matches(key)) continue;
                job.controller.abort();
                jobs.delete(key);
            }
            for (const key of failures.keys()) if (matches(key)) failures.delete(key);
            const all = await storage.get(null);
            const keys = Object.keys(all).filter(key => matches(key) && !protectedMap(all[key]));
            if (keys.length) await storage.remove(keys);
            await notify({ bvid });
        });
    }

    return { handle, clear };
}
