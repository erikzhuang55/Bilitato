import { strict as assert } from "node:assert";
import { execFileSync } from "node:child_process";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { resolve } from "node:path";
import { chromium } from "@playwright/test";

const output = resolve(process.env.MAP_EVIDENCE || ".omo/evidence/map-canvas");
await mkdir(output, { recursive: true });
const browser = await chromium.launch({ channel: "chrome", args: ["--enable-precise-memory-info"] });
const page = await browser.newPage({ viewport: { width: 1280, height: 760 }, acceptDownloads: true });
const errors = [];
page.on("pageerror", error => errors.push(error.message));
const cdp = await browser.newBrowserCDPSession();
const pageCdp = await page.context().newCDPSession(page);
async function memory() {
    await pageCdp.send("HeapProfiler.collectGarbage");
    const { processInfo } = await cdp.send("SystemInfo.getProcessInfo");
    const ids = processInfo.filter(p => p.type === "renderer").map(p => Number(p.id));
    const bytes = process.platform === "win32"
        ? Number(execFileSync("pwsh", ["-NoProfile", "-Command", "(Get-Process -Id " + ids.join(",") + " | Measure-Object PrivateMemorySize64 -Sum).Sum"], { encoding: "utf8" }))
        : null;
    return { privateRendererBytes: bytes, heap: await pageCdp.send("Runtime.getHeapUsage") };
}
try {
    await page.setContent('<style>body {margin:0}#canvas{height:100vh}</style><main id="canvas"></main>');
    await page.addScriptTag({ path: "node_modules/d3-hierarchy/dist/d3-hierarchy.min.js" });
    await page.addScriptTag({ path: "content/mindMapCanvas.js" });
    await page.evaluate(() => {
        window.mapData = {
            title: "机器学习入门",
            children: Array.from({ length: 9 }, (_, i) => ({
                title: "主题 " + i,
                id: String(i),
                children: Array.from({ length: 10 }, (_, j) => ({
                    title: i === 1 && j === 5 ? "知识结构中的长标题需要自动换行，避免挤到相邻知识节点" : "知识点 " + i + "." + j,
                    id: i + "." + j,
                    description: "解释 <script> & 计算公式 *示例*",
                    references: [
                        { time: 125.92, label: "定义", text: "字幕 A" },
                        { time: null, label: "原文", text: "无时间轴" },
                        { time: 0, label: "开头", text: "字幕 B" }
                    ]
                }))
            }))
        };
        window.mountMap = view => {
            window.chart = globalThis.BilitatoMapCanvas.mount(document.getElementById("canvas"), window.mapData, {
                view, onSelect: node => { window.selection = node.id; }
            });
        };
    });
    const before = await memory();
    const initial = await page.evaluate(async () => {
        const start = performance.now();
        window.mountMap();
        const mounted = performance.now() - start;
        const rects = [...document.querySelectorAll("svg text")].map(el => el.parentNode.querySelector("rect").getBoundingClientRect());
        const overlaps = rects.some((a, i) => rects.slice(i + 1).some(b =>
            a.left < b.right && a.right > b.left && a.top < b.bottom && a.bottom > b.top));
        await new Promise(resolve => requestAnimationFrame(() => requestAnimationFrame(resolve)));
        return { mounted, firstPaintMs: performance.now() - start, count: rects.length, overlaps };
    });
    const after = await memory();
    assert.equal(initial.count, 100);
    assert.equal(initial.overlaps, false);
    await page.screenshot({ path: resolve(output, "canvas.png") });
    const frames = await page.evaluate(async () => {
        const times = [];
        const start = performance.now();
        while (performance.now() - start < 1500) {
            await new Promise(resolve => requestAnimationFrame(resolve));
            const n = times.length;
            window.chart.zoom(n % 2 ? 1 / 1.02 : 1.02);
            times.push(performance.now());
        }
        return { frames: times.length, fps: 1000 * (times.length - 1) / (times.at(-1) - times[0]) };
    });
    const view = () => page.evaluate(() => window.chart.getView());
    const start = await view();
    await page.evaluate(() => {
        window.panFrames = [];
        const sample = at => {
            if (!window.panFrames) return;
            window.panFrames.push(at);
            requestAnimationFrame(sample);
        };
        requestAnimationFrame(sample);
    });
    await page.mouse.move(80, 80);
    await page.mouse.down();
    await page.mouse.move(185, 173, { steps: 60 });
    await page.mouse.up();
    const pan = await page.evaluate(() => {
        const times = window.panFrames;
        window.panFrames = null;
        return { frames: times.length, fps: 1000 * (times.length - 1) / (times.at(-1) - times[0]) };
    });
    assert.equal(Math.round((await view()).x - start.x), 105);
    await page.mouse.wheel(0, -120);
    await page.waitForFunction(scale => window.chart.getView().scale > scale, start.scale);
    await page.evaluate(() => window.chart.fit());
    await page.locator('[data-node-id="0"] [aria-expanded]').press("Enter");
    assert.equal(await page.locator("svg text").count(), 90);
    assert.equal(await page.locator('[aria-expanded="false"]:focus').count(), 1);
    await page.locator('[data-node-id="1.3"]').press("Enter");
    assert.equal(await page.evaluate(() => window.selection), "1.3");
    assert.equal(await page.locator('[aria-pressed="true"]:focus').count(), 1);
    const saved = await view();
    await page.evaluate(() => {
        const view = window.chart.getView();
        window.chart.destroy();
        window.mountMap(view);
    });
    assert.deepEqual(await view(), saved);
    await page.evaluate(() => {
        const host = document.getElementById("canvas");
        host.hidden = true;
        window.chart.fit();
        host.hidden = false;
        window.chart.zoom(1.1);
    });
    assert.ok(Number.isFinite((await view()).x));
    await page.locator('[data-node-id="0"] [aria-expanded]').press("Space");
    assert.equal(await page.locator("svg text").count(), 100);
    await page.locator('[data-node-id="0"] [aria-expanded]').press("Enter");
    assert.equal(await page.locator("svg text").count(), 90);
    for (const format of ["svg", "png", "md"]) {
        const download = page.waitForEvent("download", { timeout: 15000 });
        await page.evaluate(type => window.BilitatoMapCanvas.download(window.mapData, type, { bvid: "BV1pe411u7mp", tid: 4 }), format);
        const item = await download;
        assert.equal(item.suggestedFilename(), "机器学习入门." + format);
        await item.saveAs(resolve(output, "export." + format));
    }
    const markdown = await readFile(resolve(output, "export.md"), "utf8");
    assert.equal((markdown.match(/\?p=4&t=125\)/g) || []).length, 90);
    assert.equal((markdown.match(/\?p=4&t=0\)/g) || []).length, 90);
    assert.ok(markdown.includes("原文 · 无时间轴") && markdown.includes("知识点 0.0") && !markdown.includes("<script>"));
    const svg = await readFile(resolve(output, "export.svg"), "utf8");
    const png = await readFile(resolve(output, "export.png"));
    const render = await page.evaluate(async ({ svg, img }) => {
        const doc = new DOMParser().parseFromString(svg, "image/svg+xml");
        const image = new Image();
        image.src = img;
        await image.decode();
        const canvas = document.createElement("canvas");
        canvas.width = image.width;
        canvas.height = image.height;
        const ctx = canvas.getContext("2d");
        ctx.drawImage(image, 0, 0);
        const width = Number(doc.documentElement.getAttribute("width"));
        const height = Number(doc.documentElement.getAttribute("height"));
        const cards = [...doc.querySelectorAll("text")].filter(text => {
            const item = text.parentNode;
            const [x,y] = item.getAttribute("transform").match(/[\d.]+/g).map(Number);
            const rect = item.querySelector("rect");
            const px = Math.round((x + Number(rect.getAttribute("width")) / 2) / width * canvas.width);
            const py = Math.round((y + Number(rect.getAttribute("y"))) / height * canvas.height);
            const samples = ctx.getImageData(px, py-2, 1, 5).data;
            return samples.some((v,i) => i % 4 !== 3 && v < 245);
        });
        return { svgNodes: doc.querySelectorAll("text").length, pngCards: cards.length, width, height, pngWidth: image.width, pngHeight: image.height };
    }, { svg, img: "data:image/png;base64," + png.toString("base64") });
    const report = { browser: browser.version(), initial, before, after, privateDeltaMiB: (after.privateRendererBytes - before.privateRendererBytes) / 1048576,
        frames, pan, render, errors, markdownTimedLinks: 180, untimedReferences: 90 };
    console.log(JSON.stringify(report));
    await writeFile(resolve(output, "report.json"), JSON.stringify(report, null, 2));
    assert.equal(render.svgNodes, 100);
    assert.equal(render.pngCards, 100);
    assert.deepEqual(errors, []);
    assert.ok(initial.firstPaintMs <= 300);
    assert.ok(frames.fps >= 50);
    assert.ok(pan.fps >= 50);
    if (before.privateRendererBytes) assert.ok(report.privateDeltaMiB <= 30);
} finally {
    await browser.close();
}
