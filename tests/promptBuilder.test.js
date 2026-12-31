import { describe, expect, it } from "vitest";
import {
  buildCompactSegmentsPrompt,
  buildMergedSummarySegmentsPrompt,
  buildPrompt,
  DETAIL_PROMPTS,
  extractFirstProtocolSection,
  extractProtocolSection,
  formatDurationAsClock,
  normalizePromptSettings
} from "../utils/promptBuilder.js";

describe("promptBuilder", () => {
  it("flags incomplete quantities without rewriting the subtitle or flagging explicit units", () => {
    const subtitle = "#3 20伏3烤机\n#4 20V 3.5A\n#8 5V 2，继续测试\n#9 80瓦2小时";
    for (const build of [buildPrompt, buildMergedSummarySegmentsPrompt]) {
      const prompt = build({ type: "summary", subtitle });
      expect(prompt).toContain("需核对的原文行：#3、#8 含疑似残缺");
      expect(prompt).toContain(subtitle);
    }
  });

  it.each(["classic", "qa", "notes"])("checks claims in both %s summary paths even without line numbers", format => {
    for (const build of [buildPrompt, buildMergedSummarySegmentsPrompt]) {
      const input = { type: "summary", subtitle: "两个杯子，一黄一棕", guided: { format } };
      const prompt = build(input);
      expect(prompt).toContain("不按出现顺序分配");
      expect(prompt).toContain("不补单位或参数");
      expect(prompt).toContain("乘积与总量是否自洽");
      expect(prompt).toContain("提问者的假设未经回答确认");
      expect(prompt).toContain("原作范例与讲者仿写");
      expect(prompt.includes("每种方法一行")).toBe(format === "notes");
      const numbered = build({ ...input, subtitle: "#0 两个杯子，一黄一棕" });
      expect(numbered).toContain("不能把计算反推的参数当作实测值");
      expect(numbered).toContain("引文必须直接支持对应关系");
      expect(build({ ...input, mode: "custom", customPrompts: { summary: "我的模板" } })).not.toContain("事实核验（");
    }
  });

  it.each([["brief", "只选主线转折"], ["normal", "代表性案例"], ["detailed", "可独立阅读的复习短文"]])("uses evidence-based %s guidance for both summary paths", (detail, expected) => {
    const options = { type: "summary", subtitle: "#0 例题", guided: { detail } };
    for (const prompt of [buildPrompt(options), buildMergedSummarySegmentsPrompt(options)]) {
      expect(prompt).toContain(expected);
      expect(prompt).toContain("**速览**、**全文总结**、**分段详解**");
      expect(prompt).toContain("速览、全文总结和分段详解各自就近引用");
      expect(prompt).toContain("只有型号不补品牌");
      expect(prompt).toContain("常态与高峰分写");
      expect(prompt).toContain("不推断普遍规律或因果");
      if (detail === "brief") expect(prompt).toContain("只保留会改变判断的依据");
      if (detail === "detailed") expect(prompt).toContain("说明它如何支持或限制结论");
      expect(prompt).toContain("速览第一句就要带引文");
      expect(prompt).toContain("禁止写区间");
      expect(prompt).toContain("不同依据分写");
      if (detail === "normal") {
        expect(prompt).toContain("每章一到两句");
        expect(prompt).toContain("复现核心操作必需的参数");
      }
      expect(prompt).not.toContain("不要机械使用固定模板");
      for (const [key, rule] of Object.entries(DETAIL_PROMPTS)) {
        expect(prompt.includes(rule)).toBe(key === detail);
      }
      expect(prompt).toContain("测试条件");
      expect(prompt).not.toContain("输出长度控制（强制）");
    }
  });

  it("defaults to standard and keeps custom and non-summary tasks independent", () => {
    const input = { type: "summary", subtitle: "#0 原文", guided: { detail: "unknown" } };
    for (const build of [buildPrompt, buildMergedSummarySegmentsPrompt]) {
      expect(build(input)).toContain(DETAIL_PROMPTS.normal);
      const custom = build({ ...input, mode: "custom", customPrompts: { summary: "我的模板" } });
      expect(custom).toContain("我的模板");
      expect(custom).not.toContain("**速览**");
      expect(custom).not.toContain(DETAIL_PROMPTS.normal);
      expect(build({ ...input, subtitle: "无编号" })).not.toContain("各自就近引用");
    }
    for (const type of ["segments", "rumors"]) {
      expect(buildPrompt({ ...input, type })).not.toContain("**速览**");
    }
  });

  it.each(["brief", "normal", "detailed"])("preserves the classic %s prompt for legacy and unknown formats", detail => {
    const input = { type: "summary", subtitle: "#0 开场\n#18 例子", guided: { detail } };
    for (const build of [buildPrompt, buildMergedSummarySegmentsPrompt]) {
      const classic = build({ ...input, guided: { detail, format: "classic" } });
      expect(build(input)).toBe(classic);
      expect(build({ ...input, guided: { detail, format: "__proto__" } })).toBe(classic);
    }
    expect(normalizePromptSettings(input).guided.format).toBe("classic");
  });

  it.each([["qa", "**具体问题？**"], ["notes", "按知识关系组织可独立复习的小节"]])(
    "applies %s to both summary paths without overriding detail, tone or custom prompts",
    (format, layout) => {
      const input = { type: "summary", subtitle: "#0 开场\n#18 例子", guided: { tone: "professional", format } };
      expect(normalizePromptSettings(input).guided.format).toBe(format);
      for (const build of [buildPrompt, buildMergedSummarySegmentsPrompt]) {
        for (const [detail, depth] of [["brief", "每节一句"], ["normal", "一个代表性案例"], ["detailed", "展开主要论证"]]) {
          const prompt = build({ ...input, guided: { ...input.guided, detail } });
          expect(prompt).toContain(layout);
          expect(prompt).toContain(depth);
          expect(prompt).toContain("分析报告/研究摘要风格");
          expect(prompt).toContain("开篇结论和各节正文分别就近引用");
          expect(prompt).toContain("不同依据分写为〔#12〕〔#19〕");
          expect(prompt).not.toContain("**全文总结**");
          expect(prompt).not.toContain("速览第一句");
          expect(prompt).not.toContain("按视频讲述顺序排列关键问题");
          if (format === "qa") {
            expect(prompt).toContain("每题首句直接回答");
            expect(prompt).not.toContain("打散视频章节");
          } else {
            expect(prompt).toContain("打散视频章节");
            expect(prompt).toContain("Markdown 表格横向对照");
            expect(prompt).toContain("未提误区就删掉整列");
            expect(prompt).toContain("连续操作或推导用有序步骤");
            expect(prompt).toContain("缺少对照材料时不用表格");
            expect(prompt).not.toContain("**具体问题？**");
            expect(prompt).toContain("术语首次出现时简释");
          }
        }
        expect(build({ ...input, subtitle: "无编号" })).not.toContain("总结原文引用");
        const custom = { ...input, mode: "custom", customPrompts: { summary: "我的模板" } };
        expect(build(custom)).toBe(build({ ...custom, guided: {} }));
      }
      for (const type of ["segments", "rumors"]) {
        expect(buildPrompt({ ...input, type })).toBe(buildPrompt({ ...input, type, guided: {} }));
      }
    }
  );

  it.each(["guided", "custom"])("requires global citations in %s summaries only", mode => {
    const options = { mode, subtitle: "#0 开场\n#18 例子", customPrompts: { summary: "概括要点" } };
    for (const prompt of [buildPrompt({ ...options, type: "summary" }), buildMergedSummarySegmentsPrompt(options)]) {
      expect(prompt).toContain(mode === "custom" ? "〔#12-14〕" : "〔#12〕〔#19〕");
      expect(prompt).toContain("全局 #编号");
      expect(prompt).toContain("不要自行作答");
      expect(prompt).not.toContain("3-5 个加粗小标题");
    }
    expect(buildPrompt({ ...options, type: "segments" })).not.toContain("总结原文引用");
    expect(buildPrompt({ type: "summary", subtitle: "无编号文本" })).not.toContain("总结原文引用");
  });

  it("normalizes guided prompt settings", () => {
    expect(normalizePromptSettings({
      mode: "unknown",
      guided: { tone: "casual", detail: "detailed" }
    })).toMatchObject({
      mode: "guided",
      guided: { tone: "casual", detail: "detailed" }
    });
  });

  it("builds a single task prompt with subtitle and duration hard rule", () => {
    const prompt = buildPrompt({
      type: "segments",
      subtitle: "[0:00] 开场",
      guided: { tone: "balanced", detail: "normal" },
      taskContext: { videoDuration: { totalSeconds: 1200, formattedTime: "20:00" } }
    });

    expect(prompt).toContain("【字幕内容】");
    expect(prompt).toContain("[0:00] 开场");
    expect(prompt).toContain("视频总时长 1200 秒");
    expect(prompt).toContain("最后一个章节的 start 必须大于 900 秒");
    expect(prompt).toContain("只输出 JSON 数组");
    expect(prompt).not.toContain("一段精炼的内容概述");
    expect(prompt).not.toContain("输出 3-4 个加粗小标题");
  });

  it("builds merged summary and segments prompt with protocol tags", () => {
    const prompt = buildMergedSummarySegmentsPrompt({
      subtitle: "[0:00] 内容",
      guided: { tone: "professional", detail: "brief" }
    });

    expect(prompt).toContain("<<<SUMMARY_START>>>");
    expect(prompt).toContain("<<<SEGMENTS_START>>>");
    expect(prompt).toContain("【任务1：视频总结】");
    expect(prompt).toContain("【任务1输出风格要求】");
    expect(prompt).toContain("【任务2：视频分段】");
  });

  it("builds compact segment retry prompt without start/end seconds", () => {
    const prompt = buildCompactSegmentsPrompt({
      subtitle: "#0 开场\n#9 结尾",
      taskContext: { videoDuration: { totalSeconds: 560, formattedTime: "09:20" } }
    });

    expect(prompt).toContain("极简格式");
    expect(prompt).toContain("禁止输出 start/end 秒数");
    expect(prompt).toContain("\"start_line\"");
    expect(prompt).toContain("#9 结尾");
    expect(prompt).not.toContain("最后一个章节的 start 必须大于");
  });

  it("asks rumor checks to return timestamp_sec as integer seconds", () => {
    const prompt = buildPrompt({
      type: "rumors",
      subtitle: "[15:27] 关键说法",
      guided: { tone: "balanced", detail: "normal" }
    });

    expect(prompt).toContain("\"timestamp_sec\":秒数整数");
    expect(prompt).toContain("15:27 输出 927");
    expect(prompt).toContain("禁止输出 15:27");
  });

  it("extracts protocol sections", () => {
    const text = "x<<<A>>> hello <<<B>>>y";

    expect(extractProtocolSection(text, "<<<A>>>", "<<<B>>>")).toEqual({
      found: true,
      content: "hello"
    });
    expect(extractFirstProtocolSection(text, [["missing", "nope"], ["<<<A>>>", "<<<B>>>"]])).toEqual({
      found: true,
      content: "hello"
    });
  });

  it("formats durations", () => {
    expect(formatDurationAsClock(59)).toBe("00:59");
    expect(formatDurationAsClock(65)).toBe("01:05");
    expect(formatDurationAsClock(3661)).toBe("01:01:01");
  });
});
