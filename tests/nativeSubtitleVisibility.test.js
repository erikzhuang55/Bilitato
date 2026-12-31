import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { afterEach, describe, expect, it, vi } from "vitest";

const inject = readFileSync(new URL("../inject.js", import.meta.url), "utf8");
const bvid = "BV1a23456789";

it("clears the plugin overlay only when enabling a native track on the current video and part", async () => {
  const content = readFileSync(new URL("../content.js", import.meta.url), "utf8");
  const handler = content.slice(content.indexOf("async function onInjectMessage(event)"),
    content.indexOf('if (msgType === "BILI_SUBTITLE_DATA")'));
  const window = {};
  const disableVideoSubtitleTrack = vi.fn();
  const onMessage = runInNewContext(handler + "}\nonInjectMessage", {
    window, location: {}, appState: { videoSubtitleEnabled: true }, normalizeBvidCase: String,
    getBvidFromUrl: () => bvid, getRoutePartId: () => 1, normalizeComparablePartId: Number,
    disableVideoSubtitleTrack, subtitleUiCoordinator: {}, panelShadowRoot: null, renderSubtitleIfNeeded: vi.fn()
  });
  const data = { type: "BILI_NATIVE_SUBTITLE_PREFERENCE", bvid, p: 1, enabled: true };
  await onMessage({ source: {}, data });
  await onMessage({ source: window, data: { ...data, p: 2 } });
  await onMessage({ source: window, data: { ...data, bvid: "BVother" } });
  expect(disableVideoSubtitleTrack).not.toHaveBeenCalled();
  await onMessage({ source: window, data: { ...data, enabled: false } });
  expect(disableVideoSubtitleTrack).not.toHaveBeenCalled();
  await onMessage({ source: window, data });
  expect(disableVideoSubtitleTrack).toHaveBeenCalledTimes(1);
});

function setupPlayer({ closeWorks = true, trackInitiallyReady = true, initiallyOn = false, subtitleFetch = async () => subtitleResponse("测试") } = {}) {
  vi.useFakeTimers();
  const actions = [];
  const messages = [];
  const handlers = new Map();
  let style = null;
  let nativeEnabled = initiallyOn;
  let trackReady = trackInitiallyReady;
  const trigger = { dispatchEvent() {}, click() { actions.push("toggle"); } };
  const language = {
    classList: { contains: () => nativeEnabled },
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
    querySelectorAll: (selector) => selector.includes("language-item-text") && trackReady ? [language] : []
  };
  const window = {
    fetch: subtitleFetch,
    addEventListener: (type, handler) => handlers.set(type, handler),
    postMessage: (message) => messages.push(message)
  };
  class BrowserEvent {}
  class XMLHttpRequest {
    open(method, url) { this.opened = url; }
    send() { this.sent = true; }
  }
  const location = new URL(`https://www.bilibili.com/video/${bvid}`);
  runInNewContext(inject, {
    window, document, XMLHttpRequest, URL, Date, crypto,
    location,
    setTimeout, clearTimeout, setInterval,
    MouseEvent: BrowserEvent, KeyboardEvent: BrowserEvent
  });
  return {
    window, XMLHttpRequest,
    actions,
    messages,
    showTrack: () => { trackReady = true; },
    mask: () => style?.textContent || "",
    nativeVisible: () => nativeEnabled && !style?.textContent.includes(".bpx-player-video-subtitle"),
    click: (name, isTrusted = true) => {
      if (isTrusted) nativeEnabled = name !== "close";
      const selectedTrack = {
        textContent: name === "English" ? "English" : language.textContent,
        closest: (selector) => selector.includes("language-item") ? selectedTrack : null
      };
      handlers.get("click")({ isTrusted, target: name === "close" ? close : selectedTrack });
    },
    usePluginOverlay: (enabled = true) => handlers.get("message")({
      source: window, data: { type: "BILI_USE_PLUGIN_SUBTITLE_OVERLAY", bvid, p: 1, enabled }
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

it("leaves comment fetch and XHR alone and forwards requests even if the player is unavailable", async () => {
  const fetch = vi.fn(async () => new Response("ok"));
  const player = setupPlayer({ subtitleFetch: fetch });
  const read = vi.fn(() => { throw new Error("player unavailable"); });
  Object.defineProperty(player.window, "__INITIAL_STATE__", { get: read });
  const xhr = new player.XMLHttpRequest();
  for (const path of ["/x/v2/reply/wbi/main", "/bfs/ai_subtitle/test.json"]) {
    expect(await (await player.window.fetch(path)).text()).toBe("ok");
    xhr.sent = false;
    xhr.open("GET", path);
    xhr.send();
    expect(xhr.opened).toBe(path);
    expect(xhr.sent).toBe(true);
    if (path.includes("reply")) expect(read).not.toHaveBeenCalled();
  }
  expect(read).toHaveBeenCalled();
  expect(fetch).toHaveBeenCalledTimes(2);
});

describe("native subtitle visibility", () => {
  it("masks an already active native language temporarily without changing the player setting", async () => {
    const player = setupPlayer({ initiallyOn: true });
    await vi.advanceTimersByTimeAsync(8000);
    expect(player.nativeVisible()).toBe(true);
    player.usePluginOverlay();
    expect(player.nativeVisible()).toBe(false);
    player.usePluginOverlay(false);
    expect(player.nativeVisible()).toBe(true);
    expect(player.actions).toEqual([]);
  });

  it("does not toggle an empty player or close a track the capture never selected", async () => {
    const player = setupPlayer({ trackInitiallyReady: false });
    await vi.advanceTimersByTimeAsync(8000);
    expect(player.actions).toEqual([]);
    expect(player.mask()).toBe("");
  });

  it("does not reopen a manually closed track after a late response or overlay dismissal", async () => {
    const player = setupPlayer();
    await vi.advanceTimersByTimeAsync(2200);
    player.click("close");
    await player.capture();
    player.usePluginOverlay();
    player.usePluginOverlay(false);
    await vi.advanceTimersByTimeAsync(8000);
    expect(player.actions).toEqual(["open"]);
    expect(player.nativeVisible()).toBe(false);
  });
  it.each([
    { elapsedMs: 4500, expectedOpens: 1 },
    { elapsedMs: 5500, expectedOpens: 0 }
  ])("only selects tracks that appear inside the probe window (track at $elapsedMs ms)", async ({ elapsedMs, expectedOpens }) => {
    const player = setupPlayer({ trackInitiallyReady: false });
    await vi.advanceTimersByTimeAsync(2000 + elapsedMs);
    player.showTrack();
    await vi.advanceTimersByTimeAsync(1000);
    expect(player.actions.filter((action) => action === "open")).toHaveLength(expectedOpens);
  });

  it.each([
    { selection: "English", enabled: true },
    { selection: "close", enabled: false }
  ])("does not select a late track after the viewer chooses $selection", async ({ selection, enabled }) => {
    const player = setupPlayer({ trackInitiallyReady: false });
    await vi.advanceTimersByTimeAsync(2500);
    player.click(selection);
    player.showTrack();
    await vi.advanceTimersByTimeAsync(5500);

    expect(player.actions).not.toContain("open");
    expect(player.messages.filter(({ type }) => type === "BILI_NATIVE_SUBTITLE_PREFERENCE")).toEqual([
      { type: "BILI_NATIVE_SUBTITLE_PREFERENCE", bvid, p: 1, enabled }
    ]);
  });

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

  it("temporarily hides a manually selected language without sending a player close click", async () => {
    const player = setupPlayer({ closeWorks: false });
    player.click("language");
    expect(player.nativeVisible()).toBe(true);

    player.usePluginOverlay();
    await vi.advanceTimersByTimeAsync(200);
    expect(player.actions).toEqual([]);
    expect(player.nativeVisible()).toBe(false);
    expect(player.mask()).not.toContain("subtitle-menu");
    player.usePluginOverlay(false);
    expect(player.nativeVisible()).toBe(true);
  });

  it("keeps a failed automatic close hidden without retrying after manual intervention", async () => {
    const player = setupPlayer({ closeWorks: false });
    await vi.advanceTimersByTimeAsync(2200);
    await player.capture();
    expect(player.actions).toEqual(["open", "close"]);
    expect(player.nativeVisible()).toBe(false);
    player.click("close");
    await vi.advanceTimersByTimeAsync(6000);
    expect(player.actions).toEqual(["open", "close"]);
  });

  it("releases the overlay mask and rechecks the player preference when moving to another part", async () => {
    const player = setupPlayer({ initiallyOn: true });
    player.usePluginOverlay();
    expect(player.nativeVisible()).toBe(false);
    player.navigate(`/video/${bvid}?p=2`);
    await vi.advanceTimersByTimeAsync(3000);
    expect(player.nativeVisible()).toBe(true);
    expect(player.actions).toEqual([]);
  });
});
