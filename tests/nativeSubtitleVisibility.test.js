import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const inject = readFileSync(new URL("../inject.js", import.meta.url), "utf8");
const bvid = "BV1a23456789";

function setupPlayer({ closeWorks = true, subtitleFetch = async () => subtitleResponse("测试") } = {}) {
  vi.useFakeTimers();
  const actions = [];
  const messages = [];
  const handlers = new Map();
  let style = null;
  let nativeEnabled = true;
  const trigger = { dispatchEvent() {}, click() {} };
  const language = {
    click: () => { actions.push("open"); nativeEnabled = true; },
    textContent: "中文",
    dispatchEvent() {},
    closest: (selector) => selector.includes("language-item") ? language : null
  };
  const close = {
    classList: { contains: () => true },
    getAttribute: () => null,
    click: () => { actions.push("close"); if (closeWorks) nativeEnabled = false; },
    dispatchEvent() {},
    closest: (selector) => selector.includes("close-switch") ? close : null
  };
  const document = {
    head: { appendChild: (node) => { style = node; node.isConnected = true; } },
    createElement: () => ({ remove() { this.isConnected = false; style = null; } }),
    getElementById: () => style,
    addEventListener: (type, handler) => handlers.set(type, handler),
    dispatchEvent() {},
    querySelector: (selector) => selector.includes("close-switch") ? close
      : selector.includes("ctrl-subtitle") ? trigger : null,
    querySelectorAll: (selector) => selector.includes("language-item-text") ? [language] : []
  };
  const window = {
    fetch: subtitleFetch,
    addEventListener: (type, handler) => handlers.set(type, handler),
    postMessage: (message) => messages.push(message)
  };
  class BrowserEvent {}
  class XMLHttpRequest {}
  const location = new URL(`https://www.bilibili.com/video/${bvid}`);
  runInNewContext(inject, {
    window, document, XMLHttpRequest, URL, Date, crypto,
    location,
    setTimeout, clearTimeout, setInterval,
    MouseEvent: BrowserEvent, KeyboardEvent: BrowserEvent
  });
  return {
    actions,
    messages,
    mask: () => style?.textContent || "",
    nativeVisible: () => nativeEnabled && !style?.textContent.includes(".bpx-player-video-subtitle"),
    click: (name, isTrusted = true) => handlers.get("click")({
      isTrusted, target: name === "close" ? close : language
    }),
    usePluginOverlay: () => handlers.get("message")({
      source: window, data: { type: "BILI_USE_PLUGIN_SUBTITLE_OVERLAY", bvid, p: 1 }
    }),
    navigate: (path) => { location.href = new URL(path, location).href; },
    capture: async (name = "cues") => {
      await window.fetch(`https://example.com/bfs/ai_subtitle/${name}.json`);
      await vi.advanceTimersByTimeAsync(200);
    }
  };
}

function subtitleResponse(content) {
  return new Response(JSON.stringify({ body: [{ from: 0, to: 1, content }] }));
}

afterEach(() => vi.useRealTimers());

describe("native subtitle visibility", () => {
  it("opens the native track for capture and actually clicks close even when its menu already looks selected", async () => {
    const player = setupPlayer();
    expect(player.nativeVisible()).toBe(false);
    await vi.advanceTimersByTimeAsync(2000);
    expect(player.actions).toEqual(["open"]);
    expect(player.nativeVisible()).toBe(false);

    await player.capture();
    expect(player.actions).toEqual(["open", "close"]);
    expect(player.messages.some(({ type }) => type === "BILI_SUBTITLE_DATA")).toBe(true);
    expect(player.nativeVisible()).toBe(false);
    expect(player.mask()).not.toContain("subtitle-menu");
  });

  it("restores native state after a capture timeout and honors explicit native language selection", async () => {
    const player = setupPlayer();
    await vi.advanceTimersByTimeAsync(7200);
    expect(player.actions).toEqual(["open", "close"]);
    expect(player.nativeVisible()).toBe(false);

    player.click("language", false);
    expect(player.mask()).toContain(".bpx-player-video-subtitle");
    player.click("language");
    expect(player.mask()).toBe("");
    expect(player.messages.at(-1)).toMatchObject({ type: "BILI_INJECT_LOG", event: "subtitle_manual_intervention" });
    expect(player.messages).toContainEqual({ type: "BILI_NATIVE_SUBTITLE_PREFERENCE", bvid, p: 1, enabled: true });

    player.click("close");
    expect(player.mask()).toContain(".bpx-player-video-subtitle");
    expect(player.messages).toContainEqual({ type: "BILI_NATIVE_SUBTITLE_PREFERENCE", bvid, p: 1, enabled: false });
  });

  it("forwards official subtitles that arrive after the native menu capture times out", async () => {
    const response = Promise.withResolvers();
    const player = setupPlayer({ subtitleFetch: () => response.promise });
    await vi.advanceTimersByTimeAsync(2000);
    const capture = player.capture();
    await vi.advanceTimersByTimeAsync(5200);
    expect(player.actions).toEqual(["open", "close"]);
    expect(player.messages.filter(({ type }) => type === "BILI_SUBTITLE_DATA")).toEqual([]);

    response.resolve(subtitleResponse("迟到的当前字幕"));
    await capture;

    expect(player.messages.filter(({ type }) => type === "BILI_SUBTITLE_DATA")).toMatchObject([
      { bvid, p: 1, data: [{ content: "迟到的当前字幕" }] }
    ]);
  });

  it.each([
    { kind: "another video", path: "/video/BV1b23456789", target: "BV1b23456789", part: 1 },
    { kind: "another part", path: `/video/${bvid}?p=2`, target: bvid, part: 2 }
  ])("discards previous subtitles arriving first after moving to $kind", async ({ path, target, part }) => {
    const previous = Promise.withResolvers();
    const player = setupPlayer({ subtitleFetch: (url) => url.endsWith("previous.json")
      ? previous.promise : Promise.resolve(subtitleResponse("新路由字幕")) });
    const previousCapture = player.capture("previous");
    player.navigate(path);
    await vi.advanceTimersByTimeAsync(300);

    previous.resolve(subtitleResponse("旧路由字幕"));
    await previousCapture;
    await player.capture("current");
    await vi.advanceTimersByTimeAsync(1000);

    expect(player.messages.filter(({ type }) => type === "BILI_SUBTITLE_DATA")).toMatchObject([
      { bvid: target, p: part, data: [{ content: "新路由字幕" }] }
    ]);
  });

  it("keeps native captions hidden when the player ignores the close click and the plugin overlay is enabled", async () => {
    const player = setupPlayer({ closeWorks: false });
    player.click("language");
    expect(player.nativeVisible()).toBe(true);

    player.usePluginOverlay();
    await vi.advanceTimersByTimeAsync(200);
    expect(player.actions).toEqual(["close"]);
    expect(player.nativeVisible()).toBe(false);
    expect(player.mask()).not.toContain("subtitle-menu");
  });
});
