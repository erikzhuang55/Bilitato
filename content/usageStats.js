(function () {
    const key = "bilitato_usage_v1";
    const tasks = {
        summary: "视频总结", segments: "智能分段", summary_segments_merged: "总结与分段",
        chat: "AI 对话", translation: "字幕翻译", rumors: "事实核查", mindmap: "思维导图", other: "其他调用", asr: "音频转录"
    };
    function dateKey(time, offset = 0) {
        const day = new Date(time);
        day.setDate(day.getDate() + offset);
        return [day.getFullYear(), day.getMonth() + 1, day.getDate()].map(n => String(n).padStart(2, "0")).join("-");
    }
    function empty() {
        return { tokens: 0, input: 0, output: 0, calls: 0, unknown: 0, missingSplit: 0,
            ms: 0, transcriptions: 0, seconds: 0, missingDuration: 0, byTask: {} };
    }
    function add(target, row) {
        for (const name of Object.keys(target)) {
            if (name !== "byTask") target[name] += row[name] || 0;
        }
        for (const [task, value] of Object.entries(row.byTask)) {
            target.byTask[task] = (target.byTask[task] || 0) + value;
        }
        return target;
    }
    function record(data, event) {
        const day = dateKey(event.at);
        const stats = data || { since: day, days: {}, total: empty() };
        const row = empty();
        const task = Object.hasOwn(tasks, event.task) ? event.task : "other";
        if (task === "asr") {
            row.transcriptions = 1;
            row.seconds = Number(event.seconds) > 0 ? Number(event.seconds) : 0;
            row.missingDuration = row.seconds ? 0 : 1;
        } else {
            row.calls = 1;
            row.ms = Math.max(0, Number(event.ms) || 0);
            const usage = event.usage || {};
            row.input = Math.max(0, Number(usage.prompt_tokens ?? usage.input_tokens ?? usage.promptTokens) || 0);
            row.output = Math.max(0, Number(usage.completion_tokens ?? usage.output_tokens ?? usage.completionTokens) || 0);
            const total = Number(usage.total_tokens ?? usage.totalTokens ?? usage.token_count ?? usage.tokens);
            row.tokens = total > 0 ? total : row.input + row.output;
            row.unknown = row.tokens ? 0 : 1;
            row.missingSplit = row.input + row.output !== row.tokens ? 1 : 0;
            if (row.tokens) row.byTask[task] = row.tokens;
        }
        add(stats.days[day] ||= empty(), row);
        add(stats.total, row);
        stats.latest = { at: event.at, task, model: String(event.model || "").slice(0, 120),
            tokens: row.tokens, seconds: row.seconds, ms: event.ms };
        const cutoff = dateKey(event.at, -29);
        for (const id of Object.keys(stats.days)) if (id < cutoff) delete stats.days[id];
        return stats;
    }
    function period(stats, size, now = Date.now()) {
        const length = size === 1 ? 7 : size || 30;
        const points = Array.from({ length }, (_, i) => {
            const day = dateKey(now, i + 1 - length);
            return { day, row: stats?.days[day] || empty() };
        });
        const sum = size ? points.slice(-size).reduce((acc, point) => add(acc, point.row), empty()) : stats?.total || empty();
        return { sum, points };
    }
    let pending = Promise.resolve();
    function save(event) {
        event.at = Date.now();
        pending = pending.catch(() => {}).then(async () => {
            const stored = await chrome.storage.local.get(key);
            await chrome.storage.local.set({ [key]: record(stored[key], event) });
        });
        return pending;
    }
    globalThis.BilitatoUsage = { key, tasks, record, period, dateKey, save };
})();
