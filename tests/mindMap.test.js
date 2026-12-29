import { expect, it, vi } from "vitest";
import { generateMindMap, mapOutputBudget } from "../utils/mindMapEngine.js";
import { callAI } from "../utils/providerAdapter.js";

it("scales the map budget and disables reasoning for both ModelScope models", async () => {
  expect([3000, 3001, 8000, 8001, 15000, 15001].map(mapOutputBudget))
    .toEqual([4096, 8192, 8192, 12288, 12288, 16384]);
  const fetch = vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
    Response.json({ choices: [{message: {content: "{}"}, finish_reason: "stop"}] }));
  try {
    for (const model of ["Qwen/Qwen3.8-Flash-Next", "deepseek-ai/DeepSeek-V4.1-Flash-1017"]) {
      await callAI("modelscope", { provider: "modelscope", model, apiKey: "test", requestTask: "mindmap",
        maxOutputTokens: 12288 }, [{ role: "user", content: "返回 JSON" }]);
    }
    const bodies = fetch.mock.calls.map(call => JSON.parse(call[1].body));
    expect(bodies[0]).toMatchObject({ max_tokens: 12288, enable_thinking: false });
    expect(bodies[1]).toMatchObject({ max_tokens: 12288, thinking: { type: "disabled" } });
  } finally { fetch.mockRestore(); }
});

const answer = line => JSON.stringify({ title: "知识结构", children: [{
  title: "概念", description: "解释", references: [{ startLine: line, endLine: line }]
}] });
const run = options => generateMindMap({
  rows: [{ content: "原文", from: 12 }], request: async () => answer(0),
  signal: new AbortController().signal, checkpoint: new Map(), progress: () => {}, ...options
});

it("anchors references to source text and suppresses artificial timestamps", async () => {
  for (const untimed of [true, false]) {
    const tree = await run({ untimed });
    expect(tree.children[0].references[0]).toMatchObject({ text: "原文", time: untimed ? null : 12 });
  }
});

it("rejects invented lines, empty input and cancelled generation", async () => {
  await expect(run({ request: async () => answer(2) })).rejects.toThrow(/引用/);
  await expect(run({ rows: [] })).rejects.toThrow(/暂无字幕/);
  const request = vi.fn();
  await expect(run({ signal: AbortSignal.abort(), request })).rejects.toThrow();
  expect(request).not.toHaveBeenCalled();
});

it("supports grouping nodes, numbered strings, single-line citations and fenced JSON", async () => {
  const response = { title: "课程", children: [{ title: "主题", children: [
    { title: "概念", description: "解释", references: [{ startLine: "#0" }, "0"] }
  ] }] };
  const progress = vi.fn();
  const tree = await run({ progress, request: async () => "导图如下\n```json\n" + JSON.stringify(response) + "\n```" });
  expect(tree.children[0].references).toMatchObject([{ text: "原文", time: 12 }]);
  expect(tree.children[0].children[0].references).toHaveLength(1);
  expect(progress.mock.calls[0][0]).toBe("正在理解视频内容");
});

it("distinguishes invalid JSON and missing references from an empty map", async () => {
  await expect(run({request: async () => "{"})).rejects.toThrow(/JSON/);
  await expect(run({request: async () => '{"title":"a","children":[]}'})).rejects.toThrow(/知识点/);
  await expect(run({request: async () => answer(null)})).rejects.toThrow(/引用/);
});

it("recovers from truncation, preserves successful halves, and validates compact references", async () => {
  const truncated = Object.assign(new Error("truncated"), { code: "MAP_TRUNCATED" });
  const compact = i => JSON.stringify({ t: "课程", c: [{ t: "节点", d: "说明", r: [[i, i]] }] });
  const request = vi.fn().mockRejectedValueOnce(truncated).mockRejectedValueOnce(truncated)
    .mockResolvedValueOnce(compact(0)).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(compact(1)).mockResolvedValueOnce(compact(1));
  const opts = { request, checkpoint: new Map(), rows: [{ text: "甲" }, { text: "乙", start: 3 }] };
  await expect(run(opts)).rejects.toThrow("offline");
  const map = await run(opts);
  expect(request).toHaveBeenCalledTimes(6);
  expect(request.mock.calls[1][0]).toContain("精简");
  expect(request.mock.calls[5][0]).toContain("合并以下");
  expect(map.children[0].references[0]).toMatchObject({ text: "乙", time: 3 });
  await expect(run({request: async () => compact(9)})).rejects.toThrow(/引用/);
});

it("resumes failed batches and merges only references from the original parts", async () => {
  const request = vi.fn().mockResolvedValueOnce(answer(0)).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(answer(1)).mockResolvedValueOnce(answer(1));
  const progress = vi.fn();
  const options = { request, progress, checkpoint: new Map(), limit: 16,
    rows: [{ text: "第一段字幕的内容", start: 0 }, { text: "第二段字幕的内容", start: 5 }] };
  await expect(run(options)).rejects.toThrow("offline");
  const tree = await run(options);
  expect(request).toHaveBeenCalledTimes(4);
  expect(progress.mock.calls.map(([label]) => label)).toEqual([
    "正在理解视频内容 · 1/2", "正在理解视频内容 · 2/2", "正在理解视频内容 · 2/2", "正在梳理知识间的关系"
  ]);
  expect(request.mock.calls[3][0]).toContain("合并以下");
  expect(tree.children[0].references[0]).toMatchObject({ time: 5, text: options.rows[1].text });
});
