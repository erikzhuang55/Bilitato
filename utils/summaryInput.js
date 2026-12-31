import { createAppError } from "./appError.js";

export function splitSummaryInput(subtitle) {
    const text = subtitle.trim();
    const first = text.search(/^#\d+\s/m);
    if (first < 0) return null;
    const header = text.slice(0, first);
    const body = text.slice(first);
    const middle = body.length / 2;
    let split = -1;
    for (const match of body.matchAll(/^#\d+\s/gm)) {
        if (match.index && (split < 0 || Math.abs(match.index - middle) < Math.abs(split - middle))) {
            split = match.index;
        }
    }
    if (split < 0) return null;
    return [header + body.slice(0, split).trimEnd(), header + body.slice(split)];
}

function requestSizeLimit(error) {
    const message = [error?.message, error?.responseText, error?.cause?.message].join(" ");
    if (Number(error?.status) !== 413 && error?.code !== "HTTP_413" && !/\b(?:API Error|HTTP) 413\b/i.test(message)) return "";
    const tpm = message.match(/(?:tokens per minute|\bTPM\b)[^\n]{0,40}?Limit\s*:?\s*([\d,]+)\s*,?\s*Requested\s*:?\s*([\d,]+)/i);
    return tpm
        ? `当前服务商每分钟上限为 ${Number(tpm[1].replaceAll(",", ""))} Token，本次请求需要 ${Number(tpm[2].replaceAll(",", ""))} Token。`
        : "本次请求超过当前服务商的单次请求大小限制。";
}

export function isSummaryInputOverflow(error) {
    const message = [error?.code, error?.message, error?.cause?.message, error?.responseText].join(" ");
    if ([401, 403, 429].includes(Number(error?.status))) return false;
    if (requestSizeLimit(error)) return true;
    return /context_length_exceeded|(?:maximum|max) context (?:window|length)|context (?:window|length).{0,60}(?:exceed|too (?:long|large)|limit)|too many (?:input )?tokens|(?:prompt|input)(?: length| tokens?)? (?:is )?(?:too long|too large|exceeds?|must be (?:less|shorter))|request (?:entity|body) too large|上下文(?:窗口|长度)?.{0,8}(?:超限|超过|过长|超出)|(?:输入|提示词).{0,8}(?:过长|超限|超过限制)|超出.{0,8}上下文/i.test(message);
}

function filterNoteReferences(summary, allowed) {
    const ids = new Set();
    const text = summary.replace(/[〔【\[]\s*#([^〕】\]\n]*)[〕】\]]/g, (_, group) => {
        const refs = [];
        for (const item of group.split(/[,，、]/)) {
            const match = item.trim().match(/^#?(\d+)(?:\s*[-–]\s*#?(\d+))?$/);
            if (!match) continue;
            const first = Number(match[1]);
            const last = Number(match[2] ?? first);
            if (!Number.isSafeInteger(first) || !Number.isSafeInteger(last) || first > last || last - first > 4) continue;
            let valid = true;
            for (let i = first; i <= last; i++) if (!allowed.has(i)) valid = false;
            if (!valid) continue;
            for (let i = first; i <= last; i++) ids.add(i);
            refs.push(first === last ? `〔#${first}〕` : `〔#${first}-${last}〕`);
        }
        return refs.join("");
    });
    return { text, ids };
}

function combineMetrics(responses) {
    const metrics = { ...responses.at(-1).metrics };
    for (const key of ["latencyMs", "tokens", "inputTokens", "outputTokens"]) {
        metrics[key] = responses.reduce((sum, item) => sum + Number(item.metrics?.[key] || 0), 0);
    }
    return metrics;
}

export async function requestSummaryInput({
    component, prompt, subtitle, send, parseSegments, readSummary, makeSummaryPrompt, isTruncated, onSplit
}) {
    const responses = [];
    async function request(task, content, primary = false) {
        const result = await send(task, content, primary);
        responses.push(result);
        return result;
    }
    const tooLong = error => {
        const limit = requestSizeLimit(error);
        if (limit) return createAppError("SUBTITLE_REQUEST_LIMIT", limit + "请缩短提示词或切换额度更高的模型后重试。");
        return createAppError(component === "segments" ? "SEGMENTS_CONTEXT_TOO_LONG" : "SUMMARY_CONTEXT_TOO_LONG", "字幕超过模型容量，请切换更长上下文的模型");
    };
    let initialError;
    try {
        return await request(component, prompt, true);
    } catch (error) {
        if (!isSummaryInputOverflow(error)) throw error;
        if (!subtitle || !prompt.includes(subtitle) || !/^#\d+\s/m.test(subtitle)) throw tooLong(error);
        initialError = error;
    }

    const merged = component === "summary_segments_merged";
    const segments = [];
    const notes = [];
    const offset = prompt.lastIndexOf(subtitle);
    async function visit(input, depth) {
        const rows = Array.from(input.matchAll(/^#(\d+)\s/gm), match => Number(match[1]));
        const ids = new Set(rows);
        const first = rows[0];
        const last = rows.at(-1);
        const chunkPrompt = prompt.slice(0, offset) + input + prompt.slice(offset + subtitle.length)
            + `\n本次仅处理全局字幕 #${first} 至 #${last}。只覆盖该区间，保留全局行号，不得重新编号或补全其他片段。`
            + (component === "segments" ? "" : "总结部分精炼提取本段关键事实及条件，保留每条结论对应的原始〔#行号〕引用。");
        let response;
        try {
            response = await request(component, chunkPrompt);
        } catch (error) {
            if (!isSummaryInputOverflow(error)) throw error;
            return split(input, depth, error);
        }
        if (isTruncated(response)) {
            return split(input, depth, createAppError("SUMMARY_OUTPUT_TRUNCATED", "长视频分块输出不完整，请更换模型后重试"));
        }
        if (component !== "summary") {
            const list = parseSegments(response.text, merged);
            const covered = new Set();
            if (!list?.length || list.some(item => {
                if (!item || !String(item.label || "").trim()) return true;
                const start = item.type === "ad" ? item.ad_start_line ?? item.start_line : item.start_line;
                const end = item.type === "ad" ? item.ad_end_line ?? item.end_line : item.end_line;
                if (!ids.has(start) || !ids.has(end) || end < start) return true;
                for (let i = start; i <= end; i++) covered.add(i);
                return false;
            }) || rows.some(id => !covered.has(id))) {
                throw createAppError("SEGMENTS_INCOMPLETE_CHUNK", "长视频分段编号不完整，请重新生成");
            }
            segments.push(...list);
        }
        if (component !== "segments") {
            const summary = readSummary(response.text, merged);
            if (!summary) throw createAppError("SUMMARY_EMPTY_RESPONSE", "长视频分块未生成完整总结，请重试");
            notes.push(filterNoteReferences(summary, ids));
        }
    }
    async function split(input, depth, error) {
        const halves = depth < 6 && splitSummaryInput(input);
        if (!halves) throw isSummaryInputOverflow(error) ? tooLong(error) : error;
        if (depth === 0 && requestSizeLimit(error)) onSplit?.(requestSizeLimit(error) + "正在自动拆分字幕。");
        for (const half of halves) await visit(half, depth + 1);
    }
    await split(subtitle, 0, initialError);
    async function combine(parts) {
        if (parts.length === 1) return parts[0];
        try {
            const allowed = new Set(parts.flatMap(part => [...part.ids]));
            const content = parts.map(part => part.text).join("\n\n");
            const result = await request("summary", makeSummaryPrompt(content, [...allowed]));
            if (isTruncated(result)) throw createAppError("SUMMARY_OUTPUT_TRUNCATED", "总结输出被截断");
            const summary = readSummary(result.text, false);
            if (!summary) throw createAppError("SUMMARY_EMPTY_RESPONSE", "汇总结果为空，请重试");
            return filterNoteReferences(summary, allowed);
        } catch (error) {
            if (!isSummaryInputOverflow(error)) throw error;
            if (parts.length <= 2) throw tooLong(error);
            const mid = Math.ceil(parts.length / 2);
            return combine([await combine(parts.slice(0, mid)), await combine(parts.slice(mid))]);
        }
    }
    const summary = notes.length ? (await combine(notes)).text : "";
    const json = JSON.stringify(segments);
    const text = merged
        ? `<<<SUMMARY_START>>>\n${summary}\n<<<SUMMARY_END>>>\n<<<SEGMENTS_START>>>\n${json}\n<<<SEGMENTS_END>>>`
        : component === "segments" ? json : summary;
    return { text, metrics: combineMetrics(responses), responseMeta: { finishReason: "stop", chunked: true } };
}
