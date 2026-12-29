(function () {
    async function send(message) {
        const result = await chrome.runtime.sendMessage(message);
        if (!result?.ok) throw new Error(result?.error || "导图暂时不可用，请刷新页面重试");
        return result.state;
    }

    async function loadCanvas() {
        if (!globalThis.BilitatoMapCanvas) {
            await import(chrome.runtime.getURL("node_modules/d3-hierarchy/dist/d3-hierarchy.min.js"));
            await import(chrome.runtime.getURL("content/mindMapCanvas.js"));
        }
        return globalThis.BilitatoMapCanvas;
    }

    function options({ bvid, cid, tid, tabId, theme, ...ui }) {
        const identity = { bvid, cid: Number(cid) || 0, tid: Number(tid) || 1 };
        const bridge = (op, ref) => send({ action: "MAP_BRIDGE", op, tabId, theme, ...identity, ref });
        return {
            ...identity, theme, loadCanvas, newTab: () => bridge("open"), seek: ref => bridge("seek", ref), ...ui,
            request: (op, extra) => send({ action: "MIND_MAP", tabId, payload: { ...extra, ...identity, op } })
        };
    }

    const autoKey = "bilitato_map_auto";
    const setting = `<label class="settings-check-row"><input type="checkbox" data-map-auto disabled>
        <span>生成新总结后自动生成思维导图</span></label>
        <div style="font-size:12px;color:#9499a0;line-height:1.5;margin-bottom:10px">将额外调用 AI，长视频可能分批处理。已编辑的导图会保留。</div>`;
    let toggle;
    function bindSetting(root) {
        const input = root.querySelector("[data-map-auto]");
        if (!input || input === toggle) return;
        if (!toggle) chrome.storage.onChanged.addListener((changes, area) => {
            if (area === "local" && changes[autoKey]) toggle.checked = !!changes[autoKey].newValue;
        });
        toggle = input;
        chrome.storage.local.get(autoKey).then(data => {
            input.checked = !!data[autoKey];
            input.disabled = false;
        });
        input.onchange = event => {
            event.stopPropagation();
            chrome.storage.local.set({ [autoKey]: input.checked }).catch(() => {
                input.checked = !input.checked;
                window.alert("未能保存导图设置，请重试");
            });
        };
    }

    function locate(root, ref) {
        const row = root.querySelector('.cc-row[data-index="' + Number(ref.startLine) + '"]');
        if (!row) throw new Error("未找到对应字幕，请检查当前字幕语言或重新生成导图");
        row.scrollIntoView({ block: "center" });
        row.animate([{ backgroundColor: "#fb729960" }, { backgroundColor: "transparent" }], 2400);
    }
    globalThis.BilitatoMapClient = { options, setting, bindSetting, locate };
})();
