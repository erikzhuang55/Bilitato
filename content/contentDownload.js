(function () {
    const utils = globalThis.BilitatoContentUtils || {};

    function normalizeIncomingPlayInfo(info) {
        if (!info || typeof info !== "object") return null;
        const next = {
            ...info,
            video: Array.isArray(info.video) ? info.video : [],
            audio: Array.isArray(info.audio) ? info.audio : []
        };

        if (!next.audio.length) {
            const dashAudio = Array.isArray(info?.dash?.audio) ? info.dash.audio : [];
            next.audio = dashAudio
                .map((item) => ({
                    id: item?.id || 0,
                    desc: item?.id ? `Audio ${item.id}` : "Audio",
                    url: item?.url || item?.baseUrl || item?.base_url || "",
                    urls: Array.isArray(item?.urls) ? item.urls : [item?.url || item?.baseUrl || item?.base_url || ""].filter(Boolean),
                    bandwidth: Number(item?.bandwidth || 0)
                }))
                .filter((item) => item.url);
        }

        return next;
    }

    function hasUsablePlayInfoForBvid(info, bvid) {
        const normalizeBvidCase = utils.normalizeBvidCase || ((value) => String(value || "").trim().toLowerCase());
        const expectedBvid = normalizeBvidCase(bvid || "");
        const normalized = normalizeIncomingPlayInfo(info);
        if (!normalized || !expectedBvid) return false;
        if (normalizeBvidCase(normalized._bvid || "") !== expectedBvid) return false;
        return (
            (Array.isArray(normalized.audio) && normalized.audio.length > 0) ||
            (Array.isArray(normalized.video) && normalized.video.length > 0)
        );
    }

    function sanitizeDownloadFileName(value) {
        return String(value || "download").trim().replace(/[\\/:*?"<>|]/g, "_") || "download";
    }

    function downloadTextFile(fileName, content, mimeType) {
        const blob = new Blob([content], { type: mimeType || "text/plain;charset=utf-8" });
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.href = url;
        anchor.download = fileName;
        document.body.appendChild(anchor);
        anchor.click();
        anchor.remove();
        URL.revokeObjectURL(url);
    }

    function dashKey(scope, quality, codec) {
        return [scope, quality, codec].join("|");
    }

    function describeAudio(track) {
        const label = String(track.desc || "音频");
        const rate = Math.round(Number(track.bandwidth || 0) / 1000);
        return rate && !label.includes("kbps") ? label + " · " + rate + "kbps" : label;
    }

    function createDashDownloads({ root, scope, send, notify }) {
        const jobs = new Map();
        let preferences = {};
        let loadedScope = "";
        const active = task => task && ["preparing", "downloading", "merging", "saving", "merge_failed"].includes(task.stage);
        const currentJobs = () => [...jobs.values()].filter(task => task.key.startsWith(scope() + "|"));
        const activeJob = () => currentJobs().find(active);
        const getTask = key => jobs.get(key);
        const resetUnavailable = key => { if (jobs.get(key)?.stage === "unavailable") jobs.delete(key); };
        function selection() {
            if (preferences.scope !== scope()) preferences = { scope: scope(), audioId: null };
            return preferences;
        }

        function progress(task) {
            const { stage, video, audio, percent, speed, note } = task;
            const known = Number.isFinite(percent);
            const amount = known ? Math.min(100, Math.max(0, Math.floor(percent))) : 0;
            const label = {
                preparing: "准备中…", downloading: known ? amount + "%" : "下载中…",
                merging: known ? "合并 " + amount + "%" : "合并中…", saving: "请选择保存位置",
                complete: "✓ 已完成", cancelled: "已取消", failed: "重新下载",
                unavailable: "不可用", merge_failed: "合并失败"
            }[stage];
            const size = bytes => (Number(bytes || 0) / 1048576).toFixed(1) + " MB";
            const detail = (name, track) => track && name + " " + size(track.loaded) + (track.total ? " / " + size(track.total) : "");
            const remaining = speed && video?.total && (!audio || audio.total)
                ? Math.ceil((video.total - video.loaded + (audio ? audio.total - audio.loaded : 0)) / speed) : 0;
            const title = [label, detail("视频", video), detail("音频", audio),
                speed > 0 && "速度 " + size(speed) + "/s", remaining > 0 && "预计剩余 " + remaining + " 秒",
                note, task.error].filter(Boolean).join("\n");
            return { label, title, amount, known };
        }

        function paint() {
            const host = root();
            if (!host) return;
            const running = activeJob();
            const nav = host.querySelector('[data-nav="export"]');
            let ring = nav?.querySelector(".dash-progress-ring");
            if (!running) ring?.remove();
            else if (nav) {
                if (!ring) {
                    ring = document.createElement("span");
                    ring.className = "dash-progress-ring";
                    nav.append(ring);
                }
                const { amount, known, title } = progress(running);
                ring.classList.toggle("indeterminate", !known);
                ring.style.setProperty("--dash-percent", amount + "%");
                ring.title = title;
            }
            for (const btn of host.querySelectorAll("[data-dash-key]")) {
                const task = jobs.get(btn.dataset.dashKey);
                const busy = active(task);
                const blocked = btn.dataset.dashReady !== "true" || task?.stage === "unavailable";
                const status = task && progress(task);
                btn.disabled = blocked || busy || !!running;
                btn.classList.toggle("dash-progress", !!busy);
                btn.classList.toggle("indeterminate", !!busy && !status.known);
                btn.style.setProperty("--dash-percent", (status?.amount || 0) + "%");
                btn.textContent = busy || task?.stage === "complete" || task?.stage === "failed"
                    ? status.label : blocked && task?.stage === "unavailable" ? "不可用" : btn.dataset.dashLabel;
                btn.title = status?.title || btn.dataset.dashTitle || "";
                const actions = btn.nextElementSibling;
                if (actions?.classList.contains("dash-actions")) renderActions(actions, task);
            }
            for (const entry of host.querySelectorAll(".dash-current-task")) {
                const task = running || currentJobs().find(item => item.stage === "failed");
                entry.hidden = !task;
                if (!task) continue;
                const status = progress(task);
                const label = entry.querySelector("span");
                label.textContent = task.key.split("|").slice(-2).join(" · ") + "  " + status.label;
                label.title = status.title;
                renderActions(entry.querySelector(".dash-actions"), task);
            }
            for (const control of host.querySelectorAll("[data-dash-audio-id]")) {
                control.disabled = !!running || control.dataset.unavailable === "true";
            }
        }

        function renderActions(container, task) {
            const stage = task?.stage || "";
            if (container.dataset.stage === stage && container.dataset.jobId === task?.jobId) return;
            container.dataset.stage = stage;
            container.dataset.jobId = task?.jobId || "";
            container.replaceChildren();
            if (!active(task)) return;
            const add = (text, action, name) => {
                const button = document.createElement("button");
                button.type = "button";
                button.textContent = text;
                button.dataset[name] = "";
                button.setAttribute("aria-label", name === "dashCancel" ? "取消下载" : text);
                button.onclick = async event => {
                    event.stopPropagation();
                    if (!task.jobId) {
                        update({ ...task, stage: "cancelled" });
                        return;
                    }
                    button.disabled = true;
                    try {
                        const response = await send(action, { jobId: task.jobId });
                        if (!response?.ok) notify(response?.error || "操作失败，请重试");
                    } catch (error) {
                        notify(error.message || "操作失败，请重试");
                    } finally {
                        button.disabled = false;
                    }
                };
                container.append(button);
            };
            if (stage === "merge_failed") {
                add("重试合并", "RETRY_DOWNLOAD_MERGE", "dashRetry");
                add("分别保存", "SAVE_DOWNLOAD_SEPARATELY", "dashSeparate");
            }
            if (stage !== "saving") add("×", "CANCEL_DOWNLOAD", "dashCancel");
        }

        function update(task) {
            if (!task?.key) return;
            const previous = jobs.get(task.key);
            jobs.set(task.key, task);
            if (task.key.startsWith(scope() + "|")) {
                if (task.note && task.note !== previous?.note) notify(task.note);
                if (task.error && task.error !== previous?.error) notify(task.error);
                paint();
            }
            if (["complete", "cancelled"].includes(task.stage)) {
                setTimeout(() => {
                    if (jobs.get(task.key) === task) {
                        jobs.delete(task.key);
                        paint();
                    }
                }, 3500);
            }
        }

        async function restore() {
            const currentScope = scope();
            if (!currentScope || currentScope === loadedScope) return;
            loadedScope = currentScope;
            const initial = new Map(jobs);
            try {
                const response = await send("GET_DOWNLOAD_TASKS");
                if (scope() !== currentScope) return;
                for (const task of response?.tasks || []) {
                    if (jobs.get(task.key) === initial.get(task.key)) update(task);
                }
            } catch {
                loadedScope = "";
            }
        }

        async function start(key, prepare) {
            if (activeJob()) return;
            const pending = { key, stage: "preparing", jobId: "", audioId: selection().audioId };
            update(pending);
            try {
                const payload = await prepare();
                if (jobs.get(key) !== pending) return;
                if (payload?.unavailable) {
                    update({ ...pending, stage: "unavailable", error: payload.error });
                    return;
                }
                const response = await send("DOWNLOAD_STREAM", { ...payload, key, dash: true });
                const task = jobs.get(key);
                if (!task || !active(task) || task.stage === "merge_failed") return;
                if (response?.cancelled) update({ ...task, stage: "cancelled" });
                else if (response?.unavailable) update({ ...task, stage: "unavailable", error: response.error });
                else if (response?.stage === "merge_failed") update({ ...task, stage: "merge_failed", error: response.error });
                else if (!response?.success) update({ ...task, stage: "failed", error: response?.error || "下载失败，请重试" });
            } catch (error) {
                if (jobs.get(key) === pending || active(jobs.get(key))) {
                    update({ ...pending, stage: "failed", error: error.message || "下载失败，请重试" });
                }
            }
        }

        function bindOptions(container, tracks, probe, onChange) {
            const selected = selection();
            const running = activeJob();
            if (running?.audioId !== undefined) {
                selected.audioId = running.audioId || null;
            }
            const controls = document.createElement("div");
            controls.className = "dash-options";
            controls.innerHTML = '<details class="dash-audio-options"><summary>音频品质<span></span></summary></details>';
            container.prepend(controls);
            const list = controls.querySelector("details");
            const summary = list.querySelector("summary span");
            const sorted = [...tracks].sort((a, b) => b.bandwidth - a.bandwidth);
            const options = sorted.map(track => {
                const label = document.createElement("label");
                const input = document.createElement("input");
                input.type = "radio";
                input.name = "dash-audio";
                input.dataset.dashAudioId = String(track.id);
                input.dataset.unavailable = "true";
                input.disabled = true;
                const text = document.createElement("span");
                text.textContent = describeAudio(track) + " · 检测中…";
                label.append(input, text);
                list.append(label);
                input.onchange = () => {
                    selected.audioId = track.id;
                    sync();
                };
                return { input, text, track };
            });
            let finished = false;
            function sync() {
                const preferred = options.find(item => item.track.id === selected.audioId);
                const available = preferred?.input.dataset.unavailable === "false" ? preferred : null;
                const fallback = options.find(item => item.input.dataset.unavailable === "false");
                const chosen = available || (preferred && !preferred.checkedByProbe ? null : fallback);
                if (chosen && !activeJob()) selected.audioId = chosen.track.id;
                for (const item of options) item.input.checked = item === chosen;
                summary.textContent = chosen ? describeAudio(chosen.track)
                    : finished || !sorted.length ? "无可用音轨" : "检测中…";
                onChange(!!chosen, finished || !sorted.length);
                paint();
            }
            sync();
            (async () => {
                for (const option of options) {
                    const { input, text, track } = option;
                    const ok = await probe(track).catch(() => false);
                    if (!controls.isConnected || selected.scope !== scope()) return;
                    option.checkedByProbe = true;
                    input.dataset.unavailable = String(!ok);
                    text.textContent = describeAudio(track) + (ok ? "" : " · 不可用");
                    sync();
                }
                finished = true;
                sync();
            })();
        }

        function bindButton(btn, key, ready) {
            btn.dataset.dashKey = key;
            btn.dataset.dashReady = String(ready);
            btn.dataset.dashLabel = btn.textContent;
            btn.dataset.dashTitle = btn.title;
            if (!btn.nextElementSibling?.classList.contains("dash-actions")) {
                const actions = document.createElement("span");
                actions.className = "dash-actions";
                btn.after(actions);
            }
        }

        function bindMenu(menu) {
            const entry = document.createElement("div");
            entry.className = "dash-current-task";
            entry.innerHTML = '<span></span><div class="dash-actions"></div>';
            menu.prepend(entry);
            paint();
        }

        return { update, restore, paint, bindMenu, bindButton, bindOptions, selection, start, getTask, activeJob, resetUnavailable };
    }

    globalThis.BilitatoContentDownload = {
        createDashDownloads,
        dashKey,
        downloadTextFile,
        hasUsablePlayInfoForBvid,
        normalizeIncomingPlayInfo,
        sanitizeDownloadFileName
    };
})();
