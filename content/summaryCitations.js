(function () {
    // Summaries use the Chinese variant when available, even if the subtitle tab is translated.
    function sourceRows(cache) {
        const cid = Number(cache.cid || 0);
        const key = [String(cache.bvid || "").toLowerCase(), cid, "zh"].join("::");
        const variants = cache.subtitleVariants || {};
        const zh = variants[key] || Object.values(variants).find(item =>
            Number(item?.cid || 0) === cid && item?.rawSubtitle?.length
            && /中文|简体|繁体|chinese|\bzh\b/i.test([item.language, item.languageLabel, item.subtitleLanguage].join(" ")));
        return zh?.rawSubtitle?.length ? zh.rawSubtitle : cache.rawSubtitle;
    }

    function stamp(time) {
        const sec = Math.floor(time);
        const parts = [Math.floor(sec / 60) % 60, sec % 60];
        if (sec >= 3600) parts.unshift(Math.floor(sec / 3600));
        return parts.map(n => String(n).padStart(2, "0")).join(":");
    }

    function bind(container, cache, seek, notify) {
        if (!container || !cache || container.dataset.citationsReady || !container.textContent.includes("〔#")) return;
        container.dataset.citationsReady = "true";
        const rows = sourceRows(cache);
        const untimed = ["siliconflow", "funasr", "mimo", "custom_asr"].includes(String(cache.subtitleSource || "").toLowerCase())
            || (Array.isArray(rows) && rows.some(row => row?.noTimestamp));
        const text = row => String(row?.content ?? row?.text ?? "").trim();
        const line = index => text(rows[index]);
        const preview = document.createElement("div");
        preview.className = "summary-citation-preview";
        preview.popover = "auto";
        const label = document.createElement("div");
        const quote = document.createElement("div");
        const locate = document.createElement("button");
        locate.type = "button";
        preview.append(label, quote, locate);
        let anchor, timer;
        function close() {
            clearTimeout(timer);
            if (preview.isConnected) preview.hidePopover();
        }
        function deferClose() {
            clearTimeout(timer);
            timer = setTimeout(close, 220);
        }
        preview.onpointerenter = () => clearTimeout(timer);
        preview.onpointerleave = deferClose;
        preview.onfocusin = () => clearTimeout(timer);
        preview.onfocusout = deferClose;
        function cite(startLine, endLine, number) {
            const row = rows[startLine];
            const start = Number(row.start ?? row.from ?? NaN);
            const time = untimed || !Number.isFinite(start) || start < 0 ? null : start;
            const canLocate = rows === cache.rawSubtitle || text(cache.rawSubtitle?.[startLine]) === line(startLine);
            const title = (time === null ? "原文" : stamp(time)) + " · 第 " + (startLine + 1)
                + (endLine > startLine ? "–" + (endLine + 1) : "") + " 行";
            const btn = document.createElement("button");
            btn.type = "button";
            btn.className = "summary-citation";
            btn.textContent = number;
            btn.setAttribute("aria-label", "引用 " + number + "，" + title);
            const jump = async seconds => {
                close();
                try { await seek({ startLine, endLine, time: seconds }); }
                catch (error) { notify(error.message || "原文定位失败"); }
            };
            const show = () => {
                clearTimeout(timer);
                if (anchor === btn && preview.matches(":popover-open")) return;
                anchor = btn;
                label.textContent = title;
                quote.textContent = rows.slice(startLine, Math.min(startLine + 5, endLine + 1))
                    .map((_, i) => line(startLine + i)).join(" ") + (endLine - startLine >= 5 ? " …" : "");
                locate.textContent = canLocate ? "查看字幕" : "展开中文原文";
                locate.onclick = () => {
                    if (canLocate) return jump(null);
                    quote.textContent = rows.slice(startLine, endLine + 1).map((_, i) => line(startLine + i)).join(" ");
                };
                if (!preview.matches(":popover-open")) preview.showPopover();
                const rect = btn.getBoundingClientRect();
                const box = preview.getBoundingClientRect();
                const left = Math.max(6, Math.min(rect.left - 12, window.innerWidth - box.width - 6));
                const top = rect.top > box.height + 10 ? rect.top - box.height - 4 : rect.bottom + 4;
                preview.style.left = left + "px";
                preview.style.top = Math.max(4, Math.min(top, window.innerHeight - box.height - 4)) + "px";
            };
            btn.onpointerenter = btn.onfocus = show;
            btn.onpointerleave = btn.onblur = deferClose;
            btn.onclick = () => {
                if (time === null && !canLocate) return show();
                return jump(time);
            };
            return btn;
        }
        const walker = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
        const nodes = [];
        while (walker.nextNode()) {
            const node = walker.currentNode;
            if (node.data.includes("〔#") && !node.parentElement.closest("a, code, pre, button, .katex")) nodes.push(node);
        }
        const numbers = new Map();
        for (const node of nodes) {
            const fragment = document.createDocumentFragment();
            let offset = 0;
            for (const match of node.data.matchAll(/〔(#\d+(?:-#?\d+)?(?:\s*[,，、]\s*#?\d+(?:-#?\d+)?)*)〕/g)) {
                fragment.append(node.data.slice(offset, match.index));
                offset = match.index + match[0].length;
                for (const part of match[1].split(/[,，、]/)) {
                    const [start, end = start] = part.replaceAll("#", "").split("-").map(Number);
                    if (!Array.isArray(rows) || end < start || end >= rows.length || !line(start) || !line(end)) continue;
                    const key = start + "-" + end;
                    if (!numbers.has(key)) numbers.set(key, numbers.size + 1);
                    fragment.append(cite(start, end, numbers.get(key)));
                }
            }
            fragment.append(node.data.slice(offset));
            node.replaceWith(fragment);
        }
        if (numbers.size) {
            container.append(preview);
            container.addEventListener("scroll", close, { passive: true });
        }
    }
    function copyText(cache) {
        return String(cache?.summary || "").replace(/〔#\d+(?:-#?\d+)?(?:\s*[,，、]\s*#?\d+(?:-#?\d+)?)*〕/g, "").trim();
    }
    globalThis.BilitatoSummaryCitations = { bind, copyText };
})();
