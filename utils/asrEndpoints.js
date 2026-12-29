import { createAppError, requestAsrResponse } from "./appError.js";

export const DEFAULT_GROQ_BASE_URL = "https://api.groq.com/openai/v1";
export const DEFAULT_SILICONFLOW_BASE_URL = "https://api.siliconflow.cn/v1";

export function ensureHttpsUrlPrefix(value) {
    const raw = String(value || "").trim();
    if (!raw || /^[a-z][a-z\d+.-]*:\/\//i.test(raw)) return raw;
    return `https://${raw.replace(/^\/+/, "")}`;
}

export function customAsrEndpoint(baseUrl) {
    let url;
    try {
        url = new URL(baseUrl);
    } catch {
        throw createAppError("ASR_CUSTOM_CONFIG", "请填写自定义转录服务的 Base URL");
    }
    const local = url.protocol === "http:" && ["localhost", "127.0.0.1"].includes(url.hostname);
    if ((!local && url.protocol !== "https:") || url.username || url.password || url.search || url.hash
        || /\/(?:models|audio\/transcriptions)\/*$/i.test(url.pathname)) {
        throw createAppError("ASR_CUSTOM_CONFIG", "自定义转录服务的 Base URL 不正确");
    }
    return url.href.replace(/\/+$/, "") + "/audio/transcriptions";
}

export async function requestCustomAsr(file, apiKey, model, baseUrl, signal) {
    const form = new FormData();
    form.append("file", file);
    form.append("model", model);
    form.append("response_format", "json");
    const { data } = await requestAsrResponse(customAsrEndpoint(baseUrl), {
        method: "POST",
        headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
        redirect: "error",
        body: form
    }, { provider: "custom_asr", signal });
    if (typeof data.text !== "string") {
        throw createAppError("ASR_PROVIDER_INVALID_RESPONSE", "自定义转录接口未返回 text 字段");
    }
    return { data, quota: null };
}

export function normalizeAsrBaseUrl(value, fallback) {
    const raw = ensureHttpsUrlPrefix(String(value || "").trim() || String(fallback || "").trim());
    let url;
    try {
        url = new URL(raw);
    } catch (_) {
        throw new Error("Base URL 格式不正确");
    }
    if (url.protocol !== "https:") throw new Error("Base URL 必须使用 https://");
    if (url.username || url.password || url.search || url.hash) {
        throw new Error("Base URL 不能包含账号、参数或锚点");
    }
    const pathname = url.pathname.replace(/\/+$/, "");
    if (/\/(?:models|audio\/transcriptions)$/i.test(pathname)) {
        throw new Error("Base URL 只填写基础地址，不要包含具体接口路径");
    }
    return `${url.origin}${pathname}`;
}

export function buildAsrEndpoint(baseUrl, route, fallback) {
    return `${normalizeAsrBaseUrl(baseUrl, fallback)}/${String(route || "").replace(/^\/+/, "")}`;
}
