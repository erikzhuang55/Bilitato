(function () {
    const GLOBAL_ERROR_SAMPLE_INTERVAL_MS = 60_000;
    const SCRIPT_ERROR_INTERVAL_MS = 10 * 60_000;
    const scriptErrorTimes = new Map();
    const debugLog = globalThis.AIPluginLogger?.create("content", {
        getDebugMode: () => !!globalThis.BilitatoAppState?.settings?.debugMode
    });
    let lastPageColsLogAt = null;

    const IGNORED_ERROR_PATTERNS = [
        /api\s*key/i,
        /请先配置/i,
        /未配置/i,
        /配置.*(缺失|不完整|失败)/i,
        /当前视频暂无字幕/i,
        /暂无\s*raw\s*字幕/i,
        /用户取消/i,
        /user\s*cancel/i,
        /已停止生成/i,
        /本次未完成授权/i,
        /未授权访问该自定义\s*api\s*域名/i,
        /缺少自定义\s*api\s*地址/i,
        /自定义\s*provider\s*需要填写\s*base\s*url/i,
        /base\s*url.*(?:格式不正确|必须使用\s*https|invalid)/i,
        /自定义\s*(?:api\s*)?地址必须使用\s*https/i,
        /failed to construct ['"]url['"]:\s*invalid url/i,
        /未获取到视频字幕/i,
        /file_error_no_space/i,
        /resource::kquotabytes quota exceeded/i,
        /a listener indicated an asynchronous response.*message channel closed/i,
        /could not establish connection\. receiving end does not exist/i,
        /sentry\s*dsn/i,
        /ResizeObserver loop completed with undelivered notifications/i
    ];

    const IGNORED_ERROR_CODES = new Set([
        "ABORTED",
        "USER_CANCELLED",
        "CONFIG_REQUIRED",
        "VALIDATION_ERROR",
        "MISSING_API_KEY",
        "MISSING_SUBTITLE",
        "HTTP_401"
    ]);

    function normalizeError(errorInput) {
        if (errorInput instanceof Error) {
            return {
                name: errorInput.name || "Error",
                message: errorInput.message || "Unknown error",
                code: String(errorInput.code || ""),
                status: Number(errorInput.status || 0) || undefined,
                retryAfterSec: Number(errorInput.retryAfterSec || 0) || undefined,
                stack: errorInput.stack || ""
            };
        }
        if (errorInput && typeof errorInput === "object") {
            return {
                name: String(errorInput.name || "Error"),
                message: String(errorInput.message || errorInput.error || "Unknown error"),
                code: String(errorInput.code || ""),
                status: Number(errorInput.status || 0) || undefined,
                retryAfterSec: Number(errorInput.retryAfterSec || 0) || undefined,
                stack: String(errorInput.stack || "")
            };
        }
        return {
            name: "Error",
            message: String(errorInput || "Unknown error"),
            stack: ""
        };
    }

    function shouldReportContentError(errorInput, context = {}) {
        const normalized = normalizeError(errorInput);
        const code = String(errorInput?.code || context?.code || "").trim().toUpperCase();
        if (code === "HTTP_401" || normalized.status === 401 || /\b(?:HTTP|API Error)\s*401\b/i.test(normalized.message)) return false;
        if (IGNORED_ERROR_CODES.has(code)) return false;
        if (isClearlyThirdPartyExtensionError([context.script_source, normalized.stack].join("\n"), context)) return false;
        if (isUnattributedBlobWorkerError(normalized, context)) return false;
        if (isUnattributedFirefoxDomError(normalized, context)) return false;
        if (context.source === "content_unhandled_rejection" && !normalized.stack
            && normalized.name === "NotAllowedError"
            && normalized.message === "The play method is not allowed by the user agent or the platform in the current context, possibly because the user denied permission.") {
            return false;
        }
        if (isUnattributedGenericRejection(normalized, context)) return false;
        if (isKnownPageRuntimeNoise(normalized, context)) return false;
        return !IGNORED_ERROR_PATTERNS.some((pattern) => pattern.test(normalized.message));
    }

    function isUnattributedGenericRejection(error, context = {}) {
        if (String(context?.source || "") !== "content_unhandled_rejection") return false;
        if (!/^Unhandled rejection$/i.test(String(error?.message || "").trim())) return false;
        return !hasBilitatoFunctionalStack(error?.stack);
    }

    function isKnownPageRuntimeNoise(error, context = {}) {
        const source = String(context?.source || "");
        if (!["content_window_error", "content_unhandled_rejection"].includes(source)) return false;
        const message = String(error?.message || "");
        if (message.trim() === "COLS: response timeout") {
            return getRejectionStackOrigin(error?.stack) === "web_page";
        }
        if (!/crossStroage\s+is\s+null|crossStroage.*getItem/i.test(message)) return false;
        return !hasBilitatoFunctionalStack(error?.stack);
    }

    function isUnattributedFirefoxDomError(error, context = {}) {
        const source = String(context?.source || "");
        if (!["content_window_error", "content_unhandled_rejection"].includes(source)) return false;
        if (!/HierarchyRequestError/i.test(String(error?.name || ""))
            && !/Cannot add children to a Text|appendChild.*Text/i.test(String(error?.message || ""))) return false;
        return !hasBilitatoFunctionalStack(error?.stack);
    }

    function isUnattributedBlobWorkerError(error, context = {}) {
        const source = String(context?.source || "");
        if (!["content_window_error", "content_unhandled_rejection"].includes(source)) return false;
        if (!/importScripts.*WorkerGlobalScope|WorkerGlobalScope.*importScripts/i.test(String(error?.message || ""))) return false;
        if (!/blob:/i.test(String(error?.message || ""))) return false;
        return !hasBilitatoFunctionalStack(error?.stack);
    }

    function hasBilitatoFunctionalStack(stackInput) {
        const runtime = globalThis.chrome?.runtime;
        if (typeof runtime?.getURL !== "function") return false;
        let ownOrigin = "";
        try {
            ownOrigin = String(runtime.getURL("")).replace(/\/$/, "").toLowerCase();
        } catch (_) {
            return false;
        }
        if (!ownOrigin) return false;
        return String(stackInput || "").split("\n").some((line) => {
            const normalizedLine = line.toLowerCase();
            return normalizedLine.includes(ownOrigin)
                && !/\/content\/contenterrorreporter\.js\b|\/utils\/sentryreporter\.js\b/i.test(normalizedLine);
        });
    }

    function isClearlyThirdPartyExtensionError(stackInput, context = {}) {
        const source = String(context?.source || "");
        if (!["content_window_error", "content_unhandled_rejection"].includes(source)) return false;

        const stack = String(stackInput || "");
        const extensionOrigins = [...stack.matchAll(/\b(?:chrome|moz)-extension:\/\/([^/\s)]+)/gi)]
            .map((match) => String(match?.[1] || "").toLowerCase())
            .filter(Boolean);
        if (!extensionOrigins.length) return false;

        const runtime = globalThis.chrome?.runtime;
        if (typeof runtime?.getURL !== "function") return false;
        try {
            const ownOriginMatch = String(runtime.getURL(""))
                .match(/^(?:chrome|moz)-extension:\/\/([^/]+)/i);
            const ownExtensionOrigin = String(ownOriginMatch?.[1] || "").toLowerCase();
            if (!ownExtensionOrigin) return false;
            return !extensionOrigins.includes(ownExtensionOrigin);
        } catch (_) {
            return false;
        }
    }

    function getRejectionStackOrigin(stack) {
        if (!stack) return "missing";
        if (hasBilitatoFunctionalStack(stack)) return "bilitato";
        if (/\b(?:chrome|moz)-extension:\/\//i.test(stack)) return "other_extension";
        if (/https?:\/\//i.test(stack)) return "web_page";
        return "unknown";
    }

    function buildPageContext(extra = {}) {
        const state = globalThis.BilitatoAppState || {};
        const cache = state.cache || {};
        const path = String(globalThis.location?.pathname || "");
        const rawSubtitle = Array.isArray(cache.rawSubtitle) ? cache.rawSubtitle : [];
        const subtitleTotalChars = rawSubtitle.reduce((sum, row) => sum + String(row?.text || "").length, 0);
        const videoDurationSec = resolveVideoDurationSeconds(cache);
        return {
            source: "content",
            pageType: path.includes("/list/") ? "list" : "video",
            bvid: state.injectBvid || state.tabState?.activeBvid || "",
            provider: state.settings?.provider || "",
            model: state.settings?.model || "",
            hasSubtitle: rawSubtitle.length > 0,
            subtitleCount: rawSubtitle.length,
            subtitle_total_chars: subtitleTotalChars || undefined,
            video_duration_sec: videoDurationSec || undefined,
            asrEnabled: !!String(state.settings?.groqApiKey || "").trim(),
            ...extra
        };
    }

    function resolveVideoDurationSeconds(cache = {}) {
        const video = globalThis.document?.querySelector?.("video");
        const fromVideo = Number(video?.duration || 0);
        if (Number.isFinite(fromVideo) && fromVideo > 0) return Math.floor(fromVideo);
        const rows = Array.isArray(cache.rawSubtitle) ? cache.rawSubtitle : [];
        let maxSec = 0;
        rows.forEach((row) => {
            const end = Number(row?.end);
            const start = Number(row?.start);
            const candidate = Number.isFinite(end) && end > 0
                ? end
                : (Number.isFinite(start) && start > 0 ? start : 0);
            if (candidate > maxSec) maxSec = candidate;
        });
        return maxSec;
    }

    function reportContentError(errorInput, context = {}) {
        try {
            if (!shouldReportContentError(errorInput, context)) {
                return Promise.resolve({ ok: false, ignored: true });
            }
            const runtime = globalThis.chrome?.runtime;
            if (!runtime?.sendMessage) return Promise.resolve({ ok: false });
            return runtime.sendMessage({
                action: "REPORT_ERROR",
                error: normalizeError(errorInput),
                context: buildPageContext(context)
            }).catch(() => ({ ok: false }));
        } catch (_) {
            return Promise.resolve({ ok: false });
        }
    }

    function getScriptLocation(event) {
        let scriptSource = "";
        if (event.filename) {
            try {
                const url = new URL(event.filename);
                if (["https:", "http:", "moz-extension:", "chrome-extension:"].includes(url.protocol)) {
                    scriptSource = (url.protocol + "//" + url.host + url.pathname).slice(0, 300);
                }
            } catch (_) {
                // Some browsers have no URL for global script errors.
            }
        }
        return {
            script_source: scriptSource || undefined,
            script_line: Number(event.lineno || 0) || undefined,
            script_column: Number(event.colno || 0) || undefined
        };
    }

    function skipPageScriptError(error, location) {
        if (error.message.trim() !== "Script error.") return false;
        const source = location.script_source || "";
        const evidence = [source, error.stack].join("\n");
        if (hasBilitatoFunctionalStack(evidence)) return false;
        const external = /^https?:\/\/(?:[\w-]+\.)*hdslb\.com\//i.test(source)
            || isClearlyThirdPartyExtensionError(evidence, { source: "content_window_error" });
        const key = source || "unknown";
        const now = Date.now();
        const last = scriptErrorTimes.get(key);
        if (last !== undefined && now - last < SCRIPT_ERROR_INTERVAL_MS) return true;
        if (scriptErrorTimes.size >= 100) scriptErrorTimes.delete(scriptErrorTimes.keys().next().value);
        scriptErrorTimes.set(key, now);
        if (external) debugLog?.debug("ignored_page_script_error", { script_source: source });
        return external;
    }

    if (globalThis.window?.addEventListener) {
        window.addEventListener("error", (event) => {
            const error = normalizeError(event.error || event.message);
            const location = getScriptLocation(event);
            if (skipPageScriptError(error, location)) return;
            reportContentError(error, {
                task: "global_error",
                source: "content_window_error",
                ...location
            });
        });

        window.addEventListener("unhandledrejection", (event) => {
            const reason = event.reason;
            const stack = String(reason?.stack || "");
            const origin = getRejectionStackOrigin(stack);
            if (origin === "web_page" && normalizeError(reason).message.trim() === "COLS: response timeout") {
                const now = Date.now();
                if (lastPageColsLogAt === null || now - lastPageColsLogAt >= GLOBAL_ERROR_SAMPLE_INTERVAL_MS) {
                    lastPageColsLogAt = now;
                    globalThis.console?.debug("[BiliTato] 页面脚本超时", "COLS: response timeout");
                }
                return;
            }
            reportContentError(reason || "Unhandled rejection", {
                task: "global_rejection",
                source: "content_unhandled_rejection",
                rejection_reason_type: reason == null ? "missing" : typeof reason,
                rejection_stack_origin: origin
            });
        });
    }

    globalThis.BilitatoContentErrorReporter = {
        buildPageContext,
        normalizeError,
        reportContentError,
        shouldReportContentError
    };
})();
