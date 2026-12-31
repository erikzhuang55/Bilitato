import { describe, expect, it, vi } from "vitest";
import { readFileSync } from "node:fs";
import { isSummaryInputOverflow, requestSummaryInput, splitSummaryInput } from "../utils/summaryInput.js";

const source = readFileSync(new URL("../background.js", import.meta.url), "utf8");
const subtitle = "#0 开篇\n#2 中段\n#3 后半段\n#7 结论";
const overflow = new Error("API Error 400: context_length_exceeded");
const response = text => ({ text, metrics: { tokens: 10 }, responseMeta: { finishReason: "stop" } });
const options = {
  component: "summary", prompt: "前缀\n" + subtitle + "\n原文引用要求", subtitle,
  isTruncated: res => res.responseMeta.finishReason === "length",
  readSummary: (text, merged) => merged ? JSON.parse(text).summary : text,
  parseSegments: (text, merged) => merged ? JSON.parse(text).segments : JSON.parse(text),
  makeSummaryPrompt: (text, ids) => "汇总 " + ids.join(",") + "\n" + text
};

describe("full video input", () => {
  it("preserves raw row IDs, timecodes and the entire final sentence beyond 120k in every generation mode", () => {
    const code = source.slice(source.indexOf("function buildRawSubtitlePayload("), source.indexOf("function getSubtitlePayloadMeta("));
    const get = new Function("isNoTimestampSubtitleCache", "normalizeBvid", "MAX_SUBTITLE_CHARS",
      code + "\nreturn {getSubtitlePayload, buildCompactSegmentsSubtitlePayload};")(
      cache => cache.noTime, () => "", 36000
    );
    const cache = {
      rawSubtitle: [{ from: 0, to: 12, content: "首".repeat(125000) }, {}, { from: 12, to: 13, content: "结尾" }],
      processedSubtitle: [{ text: "合并后的正文" }]
    };
    for (const purpose of ["summary", "segments"]) {
      const text = get.getSubtitlePayload(cache, { purpose });
      expect(text).toContain("#0 [00:00-00:12] " + "首".repeat(125000));
      expect(text.endsWith("#2 [00:12-00:13] 结尾")).toBe(true);
      expect(get.getSubtitlePayload({ ...cache, noTime: true }, { purpose })).toContain("#2 结尾");
    }
    expect(get.buildCompactSegmentsSubtitlePayload(cache)).toContain("首".repeat(125000) + "\n#2 结尾");
    expect(get.getSubtitlePayload(cache)).toBe("合并后的正文");
  });

  it("uses one complete input unless the provider explicitly rejects the context", async () => {
    const send = vi.fn().mockResolvedValue(response("完整总结"));
    expect((await requestSummaryInput({ ...options, send })).text).toBe("完整总结");
    expect(send.mock.calls).toEqual([["summary", options.prompt, true]]);
    for (const error of [{ status: 429, message: "too many tokens" }, new Error("network timeout"), { code: "ABORTED" }]) {
      send.mockRejectedValueOnce(error);
      await expect(requestSummaryInput({ ...options, send })).rejects.toBe(error);
    }
    expect(send).toHaveBeenCalledTimes(4);
    expect(isSummaryInputOverflow({ status: 413 })).toBe(true);
    expect(isSummaryInputOverflow(new Error("maximum context length is 4096 tokens"))).toBe(true);
    expect(isSummaryInputOverflow(new Error("max_tokens must be less than 4096"))).toBe(false);
  });

  it("splits wrapped HTTP 413 errors once per level and never exposes raw provider details", async () => {
    const onSplit = vi.fn();
    const send = vi.fn().mockRejectedValueOnce(new Error("API Error 413: private provider details"))
      .mockRejectedValueOnce({ code: "HTTP_413" }).mockResolvedValue(response("正文"));
    await requestSummaryInput({ ...options, send, onSplit });
    expect(send).toHaveBeenCalledTimes(6);
    expect(onSplit).toHaveBeenCalledTimes(1);
    expect(onSplit).toHaveBeenCalledWith("本次请求超过当前服务商的单次请求大小限制。正在自动拆分字幕。");
    expect(isSummaryInputOverflow({ status: 429, message: "HTTP 413" })).toBe(false);
  });

  it("keeps global row numbers across nested splits and rejects invented references in intermediate and final notes", async () => {
    expect(splitSummaryInput("说明\n#15 A\n#16 B")).toEqual(["说明\n#15 A", "说明\n#16 B"]);
    const send = vi.fn().mockRejectedValueOnce(overflow)
      .mockResolvedValueOnce(response("开头〔#2〕〔#3〕"))
      .mockResolvedValueOnce(response("结尾〔#7〕"))
      .mockResolvedValueOnce(response("结果〔#1-2〕〔#0〕〔#2〕〔#7〕〔#999999999999999999999〕"));
    const result = await requestSummaryInput({ ...options, send });
    expect(send.mock.calls[1][1]).toContain("前缀\n#0 开篇\n#2 中段\n原文引用要求");
    expect(send.mock.calls[2][1]).toContain("前缀\n#3 后半段\n#7 结论\n原文引用要求");
    expect(send.mock.calls[3][1]).toBe("汇总 2,7\n开头〔#2〕\n\n结尾〔#7〕");
    expect(result.text).toBe("结果〔#2〕〔#7〕");
    expect(result.metrics.tokens).toBe(30);
  });

  it("preserves every global chapter range in both merged and standalone generation", async () => {
    const first = [{ label: "开场", type: "content", start_line: 0, end_line: 2 }];
    const second = [{ label: "广告", type: "ad", start_line: 3, end_line: 7, ad_start_line: 3, ad_end_line: 7 }];
    for (const component of ["segments", "summary_segments_merged"]) {
      const merged = component === "summary_segments_merged";
      const part = (segments, summary) => response(JSON.stringify(merged ? { segments, summary } : segments));
      const send = vi.fn().mockRejectedValueOnce(overflow)
        .mockResolvedValueOnce(part(first, "开场〔#0〕"))
        .mockResolvedValueOnce(part(second, "广告〔#7〕"))
        .mockResolvedValueOnce(response("全篇〔#0〕〔#7〕"));
      const result = await requestSummaryInput({ ...options, component, send });
      expect(result.text).toContain(JSON.stringify([...first, ...second]));
      expect(send).toHaveBeenCalledTimes(merged ? 4 : 3);
      if (merged) expect(result.text).toContain("<<<SUMMARY_START>>>\n全篇〔#0〕〔#7〕\n<<<SUMMARY_END>>>");
    }
  });

  it("fails the whole operation on cancellation, missing segments or incomplete output", async () => {
    const abort = Object.assign(new Error("停止"), { code: "ABORTED" });
    const send = vi.fn().mockRejectedValueOnce(overflow).mockResolvedValueOnce(response("有效〔#0〕")).mockRejectedValueOnce(abort);
    await expect(requestSummaryInput({ ...options, send })).rejects.toBe(abort);
    expect(send).toHaveBeenCalledTimes(3);
    send.mockRejectedValueOnce(overflow).mockResolvedValueOnce(response('[{"start_line":0,"end_line":0,"label":"缺行"}]'));
    await expect(requestSummaryInput({ ...options, component: "segments", send })).rejects.toMatchObject({ code: "SEGMENTS_INCOMPLETE_CHUNK" });
    send.mockRejectedValueOnce(overflow).mockResolvedValue({ text: "半份", responseMeta: { finishReason: "length" } });
    await expect(requestSummaryInput({ ...options, send })).rejects.toMatchObject({ code: "SUMMARY_OUTPUT_TRUNCATED" });
  });
});
