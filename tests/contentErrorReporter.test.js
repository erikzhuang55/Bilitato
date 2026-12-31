import { beforeEach, describe, expect, it, vi } from "vitest";
import "../content/contentErrorReporter.js";

const reporter = globalThis.BilitatoContentErrorReporter;

describe("contentErrorReporter", () => {
  beforeEach(() => {
    globalThis.BilitatoAppState = {
      injectBvid: "BV1",
      settings: {
        provider: "deepseek",
        model: "deepseek-chat",
        groqApiKey: "gsk-secret"
      },
      cache: {
        rawSubtitle: [{ text: "字幕" }, { text: "字幕2" }]
      }
    };
  });

  it("builds safe page context", () => {
    const context = reporter.buildPageContext({ task: "summary" });

    expect(context).toMatchObject({
      source: "content",
      pageType: "video",
      bvid: "BV1",
      provider: "deepseek",
      model: "deepseek-chat",
      hasSubtitle: true,
      subtitleCount: 2,
      subtitle_total_chars: 5,
      asrEnabled: true,
      task: "summary"
    });
    expect(context.video_duration_sec).toBeUndefined();
  });

  it("forwards normalized errors to background", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: { sendMessage }
    };

    await reporter.reportContentError(new Error("boom"), { task: "chat" });

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      action: "REPORT_ERROR",
      error: expect.objectContaining({ message: "boom" }),
      context: expect.objectContaining({ task: "chat", bvid: "BV1" })
    }));
  });

  it("filters provider authentication failures before forwarding", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: { sendMessage }
    };
    const error = new Error("API Error 401");
    error.code = "HTTP_401";
    error.status = 401;

    const result = await reporter.reportContentError(error, { task: "summary" });

    expect(result).toMatchObject({ ignored: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("does not forward user configuration errors", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: { sendMessage }
    };

    const result = await reporter.reportContentError(new Error("请先配置 API Key"), { task: "summary" });

    expect(result).toMatchObject({ ignored: true });
    expect(sendMessage).not.toHaveBeenCalled();
    expect(reporter.shouldReportContentError(new Error("Cannot read properties of undefined"))).toBe(true);
  });

  it("ignores cancellation, configuration, storage, and closed-tab noise", () => {
    const ignored = [
      Object.assign(new Error("已停止生成"), { code: "ABORTED" }),
      new Error("本次未完成授权，可以重新点击授权当前域名"),
      new Error("自定义 API 地址必须使用 https"),
      new Error("Failed to construct 'URL': Invalid URL"),
      new Error("未获取到视频字幕"),
      new Error("IO error: FILE_ERROR_NO_SPACE"),
      new Error("A listener indicated an asynchronous response by returning true, but the message channel closed before a response was received"),
      new Error("Could not establish connection. Receiving end does not exist.")
    ];

    ignored.forEach((error) => {
      expect(reporter.shouldReportContentError(error)).toBe(false);
    });
    expect(reporter.shouldReportContentError(new Error("Network request failed"))).toBe(true);
  });

  it("ignores global errors that clearly come from another extension", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: {
        sendMessage,
        getURL: () => "moz-extension://bilitato-uuid/"
      }
    };
    const error = new Error("can't access property \"filter\", e.path is undefined");
    error.stack = [
      "blindSilentOpen@moz-extension://another-extension/inject.js:459:26",
      "listener@moz-extension://another-extension/inject.js:488:10"
    ].join("\n");

    const result = await reporter.reportContentError(error, {
      task: "global_error",
      source: "content_window_error"
    });

    expect(result).toMatchObject({ ignored: true });
    expect(sendMessage).not.toHaveBeenCalled();
  });

  it("keeps global errors when the stack contains Bilitato code", async () => {
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: {
        sendMessage,
        getURL: () => "moz-extension://bilitato-uuid/"
      }
    };
    const error = new Error("Cannot read properties of undefined");
    error.stack = [
      "runTasks@moz-extension://bilitato-uuid/content.js:6112:34",
      "listener@moz-extension://another-extension/inject.js:488:10"
    ].join("\n");

    await reporter.reportContentError(error, {
      task: "global_error",
      source: "content_window_error"
    });

    expect(sendMessage).toHaveBeenCalledOnce();
  });

  it("keeps page errors when no third-party extension origin is present", () => {
    globalThis.chrome = {
      runtime: {
        getURL: () => "chrome-extension://bilitato-id/"
      }
    };
    const error = new Error("Page script failed");
    error.stack = "handler@https://www.bilibili.com/video/BV1:1:1";

    expect(reporter.shouldReportContentError(error, {
      task: "global_error",
      source: "content_window_error"
    })).toBe(true);
  });

  it("ignores unattributed global Worker Blob import errors", () => {
    globalThis.chrome = {
      runtime: { getURL: () => "chrome-extension://bilitato-id/" }
    };
    const error = new Error("Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at 'blob:https://www.bilibili.com/worker' failed to load.");
    error.stack = "normalizeError@chrome-extension://bilitato-id/content/contentErrorReporter.js:40:20";

    expect(reporter.shouldReportContentError(error, {
      task: "global_error",
      source: "content_window_error"
    })).toBe(false);
  });

  it("keeps Worker Blob errors with a Bilitato functional stack", () => {
    globalThis.chrome = {
      runtime: { getURL: () => "chrome-extension://bilitato-id/" }
    };
    const error = new Error("Failed to execute 'importScripts' on 'WorkerGlobalScope': The script at 'blob:https://www.bilibili.com/worker' failed to load.");
    error.stack = "startTranscriptionFromCapsule@chrome-extension://bilitato-id/content.js:6112:34";

    expect(reporter.shouldReportContentError(error, {
      task: "global_error",
      source: "content_window_error"
    })).toBe(true);
  });

  it("ignores generic page rejections that contain no actionable reason", () => {
    globalThis.chrome = {
      runtime: { getURL: () => "moz-extension://bilitato-id/" }
    };

    expect(reporter.shouldReportContentError(new Error("Unhandled rejection"), {
      task: "global_rejection",
      source: "content_unhandled_rejection"
    })).toBe(false);
  });

  it("ignores Bilibili crossStroage page noise but keeps extension-owned failures", () => {
    globalThis.chrome = {
      runtime: { getURL: () => "moz-extension://bilitato-id/" }
    };
    const pageError = new Error('can\'t access property "getItem", e.crossStroage is null');
    pageError.stack = "s@https://s1.hdslb.com/bfs/static/player/main.js:1:1";
    expect(reporter.shouldReportContentError(pageError, {
      task: "global_rejection",
      source: "content_unhandled_rejection"
    })).toBe(false);

    const extensionError = new Error('can\'t access property "getItem", e.crossStroage is null');
    extensionError.stack = "readCache@moz-extension://bilitato-id/content.js:100:1";
    expect(reporter.shouldReportContentError(extensionError, {
      task: "global_rejection",
      source: "content_unhandled_rejection"
    })).toBe(true);
  });

  it("records whether an unattributed rejection has a usable stack", async () => {
    const listeners = {};
    globalThis.window = {
      addEventListener(name, handler) { listeners[name] = handler; }
    };
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    globalThis.chrome = {
      runtime: {
        getURL: () => "chrome-extension://bilitato-id/",
        sendMessage
      }
    };
    vi.resetModules();
    await import("../content/contentErrorReporter.js");

    listeners.unhandledrejection({ reason: "COLS: response timeout" });

    expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
      context: expect.objectContaining({
        rejection_reason_type: "string",
        rejection_stack_origin: "missing"
      })
    }));
    delete globalThis.window;
  });

  it("ignores only the unattributed Firefox playback policy rejection", async () => {
    const handlers = {};
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("window", { addEventListener: (name, handler) => { handlers[name] = handler; } });
    vi.stubGlobal("chrome", { runtime: { getURL: () => "moz-extension://bilitato-id/", sendMessage } });
    try {
      vi.resetModules();
      await import("../content/contentErrorReporter.js");
      const blocked = {
        name: "NotAllowedError",
        message: "The play method is not allowed by the user agent or the platform in the current context, possibly because the user denied permission."
      };
      handlers.unhandledrejection({ reason: blocked });
      expect(sendMessage).not.toHaveBeenCalled();

      handlers.unhandledrejection({ reason: { ...blocked, stack: "jumpTo@moz-extension://bilitato-id/content.js:4:1" } });
      handlers.unhandledrejection({ reason: { ...blocked, message: "Clipboard access denied" } });
      handlers.error({ error: blocked });
      expect(sendMessage).toHaveBeenCalledTimes(3);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps plugin COLS errors and throttles page-only COLS errors locally", async () => {
    const handlers = {};
    vi.stubGlobal("window", { addEventListener: (name, handler) => { handlers[name] = handler; } });
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("chrome", { runtime: { getURL: () => "chrome-extension://bilitato-id/", sendMessage } });
    const localLog = vi.spyOn(console, "debug").mockImplementation(() => {});
    try {
      vi.resetModules();
      await import("../content/contentErrorReporter.js");
      const pageError = new Error("COLS: response timeout");
      pageError.stack = "at player (https://s1.hdslb.com/player.js:10:2)";
      handlers.unhandledrejection({ reason: pageError });
      handlers.unhandledrejection({ reason: pageError });
      expect(sendMessage).not.toHaveBeenCalled();
      expect(localLog).toHaveBeenCalledTimes(1);

      const pluginError = new Error("COLS: response timeout");
      pluginError.stack = "at plugin (chrome-extension://bilitato-id/content.js:10:2)";
      handlers.unhandledrejection({ reason: pluginError });
      expect(sendMessage).toHaveBeenCalledWith(expect.objectContaining({
        context: expect.objectContaining({ rejection_stack_origin: "bilitato" })
      }));
    } finally {
      localLog.mockRestore();
      vi.unstubAllGlobals();
    }
  });

  it("samples repeated opaque script errors but keeps attributable script locations", async () => {
    const handlers = {};
    vi.stubGlobal("window", { addEventListener: (name, handler) => { handlers[name] = handler; } });
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("chrome", { runtime: { getURL: () => "moz-extension://bilitato-id/", sendMessage } });
    try {
      vi.resetModules();
      await import("../content/contentErrorReporter.js");
      handlers.error({ message: "Script error." });
      handlers.error({ message: "Script error." });
      expect(sendMessage).toHaveBeenCalledTimes(1);

      handlers.error({
        message: "Script error.",
        filename: "moz-extension://bilitato-id/content.js?session=private",
        lineno: 42,
        colno: 5
      });
      expect(sendMessage).toHaveBeenCalledTimes(2);
      expect(sendMessage).toHaveBeenLastCalledWith(expect.objectContaining({
        context: expect.objectContaining({
          script_source: "moz-extension://bilitato-id/content.js",
          script_line: 42,
          script_column: 5
        })
      }));
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("filters page script noise, preserves plugin frames and samples unknown sources independently", async () => {
    const handlers = {};
    const sendMessage = vi.fn().mockResolvedValue({ ok: true });
    vi.stubGlobal("window", { addEventListener: (name, handler) => { handlers[name] = handler; } });
    vi.stubGlobal("chrome", { runtime: { getURL: () => "chrome-extension://own-id/", sendMessage } });
    vi.useFakeTimers();
    try {
      vi.resetModules();
      await import("../content/contentErrorReporter.js");
      const page = { message: "Script error.", filename: "https://s1.hdslb.com/bfs/static/nc/nc-loader.js", lineno: 42 };
      handlers.error(page);
      handlers.error({ ...page, filename: "chrome-extension://other-id/script.js" });
      expect(sendMessage).not.toHaveBeenCalled();
      const mixed = { ...page, error: { message: page.message, stack: "at render (chrome-extension://own-id/content.js:2:1)" } };
      handlers.error(mixed);
      handlers.error(mixed);
      handlers.error({ ...page, message: "Unexpected plugin failure" });
      expect(sendMessage).toHaveBeenCalledTimes(3);
      const unknown = { ...page, filename: "https://other.test/a.js?private=1" };
      handlers.error(unknown);
      handlers.error({ ...unknown, filename: "https://other.test/b.js" });
      vi.advanceTimersByTime(599999);
      handlers.error({ ...unknown, filename: "https://other.test/a.js?private=2" });
      expect(sendMessage).toHaveBeenCalledTimes(5);
      vi.advanceTimersByTime(1);
      handlers.error(unknown);
      expect(sendMessage).toHaveBeenCalledTimes(6);
    } finally {
      vi.useRealTimers();
      vi.unstubAllGlobals();
    }
  });

  it("ignores unattributed Firefox Text-node append errors but keeps extension-owned ones", () => {
    globalThis.chrome = {
      runtime: { getURL: () => "moz-extension://bilitato-id/" }
    };
    const pageError = new DOMException("Node.appendChild: Cannot add children to a Text", "HierarchyRequestError");
    pageError.stack = "p@https://www.bilibili.com/video/BV1:1:1";
    expect(reporter.shouldReportContentError(pageError, {
      task: "global_error",
      source: "content_window_error"
    })).toBe(false);

    const extensionError = new DOMException("Node.appendChild: Cannot add children to a Text", "HierarchyRequestError");
    extensionError.stack = "renderContent@moz-extension://bilitato-id/content.js:100:1";
    expect(reporter.shouldReportContentError(extensionError, {
      task: "global_error",
      source: "content_window_error"
    })).toBe(true);
  });
});
