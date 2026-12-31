(function () {
    const { key, tasks, period, dateKey } = globalThis.BilitatoUsage;
    const ranges = [[1, "今日"], [7, "近 7 天"], [30, "近 30 天"], [0, "累计"]];
    const fmt = n => n.toLocaleString("zh-CN");
    const duration = ms => (ms / 1000).toFixed(2) + " 秒";
    const minutes = sec => (sec / 60).toFixed(1) + " 分钟";
    const shortDay = day => day.slice(5).replace("-", "/");
    let stats, panel, trigger, size = 1, initialized = false;

    function tooltip() {
        const today = stats?.days[dateKey(Date.now())];
        const text = today ? "今日 " + fmt(today.tokens) + " Tokens · " + today.calls + " 次调用" +
            (today.unknown ? "（部分用量未知）" : "") : "今日暂无调用";
        trigger.dataset[trigger.hasAttribute("data-tooltip") ? "tooltip" : "buttonTooltip"] = text;
    }

    function trend(points) {
        const peak = Math.max(...points.map(p => p.row.tokens));
        const coords = points.map(({ row }, i) =>
            [4 + 272 * i / (points.length - 1), 73 - 65 * row.tokens / (peak || 1)]);
        const segments = [];
        let current;
        points.forEach(({ day, row }, i) => {
            if (!stats || day < stats.since || (row.unknown && !row.tokens)) {
                current = null;
                return;
            }
            if (!current) {
                current = [];
                segments.push(current);
            }
            current.push(coords[i]);
        });
        const lines = segments.map(segment => {
            const line = segment.map(p => p.join(",")).join(" ");
            return `<polygon points="${segment[0][0]},73 ${line} ${segment.at(-1)[0]},73" fill="url(#usage-fill)"/>
                <polyline points="${line}" fill="none" stroke="#fb7299" stroke-width="2" stroke-linejoin="round"/>
                ${segment.map(([x,y],i) => `<circle cx="${x}" cy="${y}" r="${segment.length <= 7 || i === segment.length-1 ? 2.6 : 0}" fill="#fb7299"/>`).join("")}`;
        }).join("");
        return `<div class="usage-heading">近 ${points.length} 天 Token 趋势<span data-readout>峰值 ${fmt(peak)}</span></div>
            <svg viewBox="0 0 280 80" role="img" aria-label="每日 Token 消耗">
                <defs><linearGradient id="usage-fill" x1="0" y1="0" x2="0" y2="1">
                    <stop stop-color="#fb7299" stop-opacity=".26"/><stop offset="1" stop-color="#fb7299" stop-opacity=".02"/>
                </linearGradient></defs>
                <path d="M4 8H276 M4 40H276 M4 73H276" stroke="currentColor" opacity=".14" stroke-dasharray="3 3"/>
                ${lines}
            </svg>
            <div class="usage-dates">${points.filter((_,i) => i === 0 || i === points.length - 1 || i % (points.length === 7 ? 2 : 10) === 0)
                .map(p => "<span>" + shortDay(p.day) + "</span>").join("")}</div>`;
    }

    function render() {
        const { sum, points } = period(stats, size);
        const latest = stats?.latest;
        const expanded = panel.querySelector("details")?.open;
        const yesterday = points.at(-2).row;
        const delta = sum.tokens - yesterday.tokens;
        const comparison = size === 1 && stats?.since < points.at(-1).day && !sum.unknown && !yesterday.unknown
            ? "较昨日 " + (delta > 0 ? "+" : "") + fmt(delta) : "";
        const breakdown = Object.entries(sum.byTask).sort((a,b) => b[1] - a[1]).map(([task, value]) => {
            const pct = value * 100 / sum.tokens;
            return `<div class="usage-bar"><span>${tasks[task]}</span><i><b style="width:${pct}%"></b></i><span>${Math.round(pct)}%</span></div>`;
        }).join("");
        const split = sum.calls && sum.missingSplit + sum.unknown < sum.calls;
        const unknown = sum.unknown ? sum.unknown + " 次调用未返回用量，未计入 Tokens。" : "";
        panel.innerHTML = `<div class="usage-title">用量统计<button type="button" aria-label="关闭用量统计">×</button></div>
            <div class="usage-ranges">${ranges.map(([n,label]) => `<button type="button" data-range="${n}" aria-pressed="${n === size}">${label}</button>`).join("")}</div>
            <div class="usage-numbers"><div>Token 消耗<strong>${sum.calls && sum.calls === sum.unknown ? "未知" : fmt(sum.tokens)}</strong></div>
                <div>模型调用<strong>${fmt(sum.calls)} 次</strong></div></div>
            ${comparison ? "<small>" + comparison + " Tokens</small>" : ""}
            ${trend(points)}
            <div class="usage-heading">功能用量分布</div>
            ${breakdown || "<small>暂无可统计的 Token 用量</small>"}
            <div class="usage-info">
                <div>输入 / 输出 Tokens<span>${split ? fmt(sum.input) + " / " + fmt(sum.output) : "—"}</span></div>
                <div>累计模型耗时<span>${duration(sum.ms)}</span></div>
                <div>音频转录<span>${sum.transcriptions} 次${sum.seconds ? " · " + minutes(sum.seconds) : ""}</span></div>
            </div>
            ${unknown ? "<small>" + unknown + "</small>" : ""}
            ${sum.missingSplit ? "<small>部分调用未提供完整的输入和输出明细。</small>" : ""}
            ${sum.missingDuration ? "<small>" + sum.missingDuration + " 次转录未返回音频时长。</small>" : ""}
            ${latest ? `<details ${expanded ? "open" : ""}><summary>最近一次调用</summary>
                <div data-model></div><div>${tasks[latest.task]} · ${duration(latest.ms)} · ${latest.task === "asr" ? latest.seconds ? minutes(latest.seconds) : "时长未知" : latest.tokens ? fmt(latest.tokens) + " Tokens" : "用量未知"}</div>
                <small>${new Date(latest.at).toLocaleString("zh-CN")}</small></details>` : ""}
            <small>${stats ? "自 " + stats.since + " 起统计 · " : ""}仅保存在此浏览器</small>`;
        if (latest) panel.querySelector("[data-model]").textContent = latest.model;
        const chart = panel.querySelector("svg");
        const readout = panel.querySelector("[data-readout]");
        const initial = readout.textContent;
        chart.onpointermove = event => {
            const box = chart.getBoundingClientRect();
            const index = Math.round(((event.clientX - box.left) / box.width * 280 - 4) / 272 * (points.length - 1));
            const point = points[Math.min(points.length - 1, Math.max(0, index))];
            readout.textContent = shortDay(point.day) + " · " + (!stats || point.day < stats.since ? "未统计" :
                point.row.unknown && !point.row.tokens ? "未知" : fmt(point.row.tokens) + (point.row.unknown ? "+" : ""));
        };
        chart.onpointerleave = () => { readout.textContent = initial; };
    }

    function position() {
        const rect = trigger.getBoundingClientRect();
        panel.style.left = Math.max(8, Math.min(innerWidth - panel.offsetWidth - 8, rect.right - panel.offsetWidth)) + "px";
        panel.style.top = Math.max(8, Math.min(rect.bottom + 8, innerHeight - panel.offsetHeight - 8)) + "px";
    }

    function update(value) {
        stats = value;
        tooltip();
        if (panel?.matches(":popover-open")) {
            render();
            position();
        }
    }

    function bind(root, hideTooltip) {
        const button = root.querySelector("[data-usage-trigger]");
        if (!button || trigger === button) return;
        trigger = button;
        if (!initialized) {
            initialized = true;
            chrome.storage.local.get(key).then(data => update(data[key])).catch(() => {});
            chrome.storage.onChanged.addListener((changes, area) => {
                if (area === "local" && changes[key]) update(changes[key].newValue);
            });
        }
        tooltip();
        button.onmouseenter = tooltip;
        button.setAttribute("aria-haspopup", "dialog");
        button.setAttribute("aria-expanded", String(!!panel?.matches(":popover-open")));
        if (!panel?.isConnected) {
                panel = document.createElement("div");
                panel.className = "usage-panel";
                panel.setAttribute("popover", "auto");
                panel.setAttribute("role", "dialog");
                panel.setAttribute("aria-label", "用量统计");
                (root.body || root).append(panel);
                panel.onbeforetoggle = event => {
                    if (event.newState !== "open") return;
                    hideTooltip();
                    panel.dataset.theme = trigger.closest("[data-theme]")?.dataset.theme || "light";
                    render();
                };
                panel.ontoggle = () => {
                    const open = panel.matches(":popover-open");
                    trigger.setAttribute("aria-expanded", String(open));
                    if (open) {
                        position();
                        window.addEventListener("resize", position);
                    }
                    else window.removeEventListener("resize", position);
                };
                panel.onclick = event => {
                    const target = event.target.closest("button");
                    if (!target) return;
                    if (!target.hasAttribute("data-range")) return panel.hidePopover();
                    size = Number(target.dataset.range);
                    render();
                    position();
                    panel.querySelector('[aria-pressed="true"]').focus({ preventScroll: true });
                };
        }
        button.popoverTargetElement = panel;
    }
    globalThis.BilitatoUsagePanel = { bind };
})();
