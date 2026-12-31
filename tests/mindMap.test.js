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
    .mockResolvedValueOnce(compact(1));
  const opts = { request, checkpoint: new Map(), rows: [{ text: "甲" }, { text: "乙", start: 3 }] };
  await expect(run(opts)).rejects.toThrow("offline");
  const map = await run(opts);
  expect(request).toHaveBeenCalledTimes(5);
  expect(request.mock.calls[1][0]).toContain("精简");
  expect(map.children[0].references.map(ref => ref.text)).toEqual(["甲", "乙"]);
  expect(map.children[0].references[1].time).toBe(3);
  await expect(run({request: async () => compact(9)})).rejects.toThrow(/引用/);
});

it("resumes failed batches and merges only references from the original parts", async () => {
  const request = vi.fn().mockResolvedValueOnce(answer(0)).mockRejectedValueOnce(new Error("offline"))
    .mockResolvedValueOnce(answer(1));
  const progress = vi.fn();
  const options = { request, progress, checkpoint: new Map(), limit: 16,
    rows: [{ text: "第一段字幕的内容", start: 0 }, { text: "第二段字幕的内容", start: 5 }] };
  await expect(run(options)).rejects.toThrow("offline");
  const tree = await run(options);
  expect(request).toHaveBeenCalledTimes(3);
  expect(progress.mock.calls.map(([label]) => label)).toEqual([
    "正在理解视频内容 · 1/2", "正在理解视频内容 · 2/2", "正在理解视频内容 · 2/2", "正在梳理知识间的关系"
  ]);
  expect(tree.children[0].references.map(ref => ref.startLine)).toEqual([0, 1]);
  expect(tree.children[0].references[1]).toMatchObject({ time: 5, text: options.rows[1].text });
});

it("recovers premature root closures without accepting a partial tail", async () => {
  const broken = '{"t":"课程","c":[{"t":"甲","r":[[0,0]]}]},{"t":"乙","r":[[0,0]]}]},{"t":"丙","r":[[0,0]]}]}';
  expect((await run({ request: async () => broken })).children.map(n => n.title)).toEqual(["甲","乙","丙"]);
  await expect(run({ request: async () => broken.slice(0, -2) })).rejects.toThrow(/JSON/);
});

it("keeps formulas, distinct conditions and source lines under a shared path without a merge request", async () => {
  const rows = [{ text: "第一段字幕的内容" }, { text: "第二段字幕的内容" }];
  const request = vi.fn(async prompt => {
    const i = prompt.includes("#1 ") ? 1 : 0;
    return JSON.stringify({ t: "课", nodes: [{ p: ["极限","计算","条件"], t: "sin x/x", d: i ? "x→∞ 时趋零" : "x→0 时趋一", r: [[i,i]] }] });
  });
  const map = await run({ rows, limit: 16, request });
  const leaves = map.children[0].children[0].children[0].children;
  expect(request).toHaveBeenCalledTimes(2);
  expect(leaves.map(n => [n.description, n.references[0].startLine])).toEqual([["x→0 时趋一",0],["x→∞ 时趋零",1]]);
});

it("withholds unverified spoken fractions but keeps the written formula and source", async () => {
  const title = "例题2.1：x²/x→0";
  const request = async () => JSON.stringify({ t: "课", nodes: [{ p: ["极限"], t: title, d: "约分", r: [[0,0]] }] });
  const spoken = await run({ request, rows: [{text: "分母是 x 的二次方"}] });
  const leaf = spoken.children[0].children[0];
  expect(leaf.title).toBe("例题2.1 · 原式需回看");
  expect(leaf.references[0].text).toBe("分母是 x 的二次方");
  const typed = await run({ request, rows: [{text: "x²/x→0"}] });
  expect(typed.children[0].children[0].title).toBe(title);
  const ambiguous = await run({ request: async () => JSON.stringify({ t: "课", nodes: [
    { p: ["替换"], t: "例题1.16 中 1+α(x)β(x) 趋于零", d: "选项符号需回看", r: [[0,0]] }
  ] }) });
  expect(ambiguous.children[0].children[0].title).toBe("例题1.16 · 原式需回看");
});

it("uses a larger leaf budget for dense material and preserves both ends when over budget", async () => {
  const request = async () => JSON.stringify({ t: "课", nodes: Array.from({ length: 65 }, (_, i) => ({p:["主题"],t:String(i),r:[[0,0]]})) });
  const brief = (await run({ request })).children[0].children;
  const dense = (await run({ request, rows: Array.from({length: 100}, () => ({text:"极限定义与方差公式"})) })).children[0].children;
  expect(dense.length).toBeGreaterThan(brief.length);
  expect([brief[0].title, brief.at(-1).title]).toEqual(["0","64"]);
});
