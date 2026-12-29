(function () {
    const TASK_PROMPTS_DEFAULT = {
        summary: `
任务：总结视频核心内容。

要求：
1. 先概括视频主题和核心结论，让用户快速知道视频在讲什么。
2. 再整理视频中的主要观点、关键信息和重要细节。
3. 重点提炼信息，不要逐句复述字幕。
4. 忽略广告、赞助、推广和无关闲聊。
5. 如果字幕存在明显识别错误，可根据上下文合理修正。
6. 使用标准 Markdown 语法输出。
7. 关键标题使用 ### **标题名称** 格式。
8. 详细内容使用无序列表 - 形式展示，确保分点清晰。
`.trim(),
        segments: `
任务：根据字幕内容划分视频章节，并识别广告段落。

要求：
1. 按内容逻辑划分章节，通常为 5–10 个，具体数量可根据视频长度调整。
2. 每个章节需要有：
   - 一个简短清晰的小标题，像视频进度条章节标题
   - 一段精炼的内容概述，概括本段核心信息
3. 章节必须按时间顺序排列，并尽量连续覆盖视频内容，不要出现明显重叠或错序。
   - 但广告段例外：广告的 start 和 end 必须精确对应字幕中推广内容的实际边界，
   - 允许广告段与相邻 content 段之间存在小段空隙，不强求无缝衔接。

广告识别规则：
4. 广告通常具有以下特征：
   - 博主从讲述视频内容转为推荐产品或服务
   - 出现品牌介绍、购买、下载、注册链接、优惠等内容
   - 出现"感谢赞助 / 本期视频由…支持 / 推荐大家试试"
   - 视频主线突然中断，插入与主题无关的推广

5. 广告边界定义：
   - 广告开始：字幕中第一条出现明确产品名、品牌名或购买引导的那一句，以该句时间戳为准。过渡语（如"咱们先缓缓""起来活动活动"）不算广告开始。
   - 广告结束：字幕中第一条重新出现"当事人说""话说回来""好了说回正题"或明确回归故事叙述的那一句，以该句时间戳为准。
   - 广告段内出现的"用户好评""家人推荐""朋友使用体验"等内容，仍属于广告段的一部分，不视为回归主线。

6. 时间戳规则（严格执行）：
   - 输出的 start 和 end 必须直接来自字幕中对应那句话的时间戳，禁止自行估算。
   - 转换方法：[m:ss] 转秒数 = m×60+ss，例如 [6:47] = 6×60+47 = 407。
   - 如果找不到对应句子的精确时间戳，宁可缩小广告区间，不可扩大。

7. 其他规则：
   - 广告段标记为 ad，正常内容标记为 content。
   - 频道介绍、开场白、结尾感谢语不算广告。
   - 如果边界不确定，缩小广告区间，不要过度标记。
`.trim(),
        rumors: `
任务：识别视频中值得核查的重要声明，并评估其可信度。

筛选要求：
1. 只选择对视频核心结论、主要观点或关键判断有明显影响的声明，最多10条。
2. 优先选择反直觉、争议性强、涉及事实判断，或需要验证的重要说法。
3. 忽略广告、情绪表达、主观感受、闲聊和无关描述。

分析要求：
4. 对每个声明进行简要分析，并判断其可信度。
5. 只有在声明涉及需要实时数据才能核查的内容（如当前股价、最新政策、实时事件）时，才标记为 unknown。 
6.对于历史事实、科学结论、可通过已有知识判断的内容，必须给出明确的 real / doubt / fake 判断，不得标记为 unknown。
7. 分析应尽量客观、简洁，不要展开过长论述。
8. 如果字幕存在明显识别错误，可结合上下文做合理理解，但不要凭空补充事实。
`.trim()
    };

    const DEFAULT_PROMPT_SETTINGS = {
        mode: "guided",
        guided: {
            tone: "balanced",
            detail: "normal"
        },
        custom: {
            summary: TASK_PROMPTS_DEFAULT.summary,
            segments: TASK_PROMPTS_DEFAULT.segments,
            rumors: TASK_PROMPTS_DEFAULT.rumors
        }
    };

    function normalizePromptSettingsState(raw) {
        const base = raw && typeof raw === "object" ? raw : {};
        const mode = base.mode === "custom" ? "custom" : "guided";
        const guided = base.guided && typeof base.guided === "object" ? base.guided : {};
        const custom = base.custom && typeof base.custom === "object" ? base.custom : {};
        const tone = ["casual", "balanced", "professional"].includes(String(guided.tone || "")) ? String(guided.tone) : "balanced";
        const detail = ["brief", "normal", "detailed"].includes(String(guided.detail || "")) ? String(guided.detail) : "normal";
        return {
            mode,
            guided: { tone, detail },
            custom: {
                summary: String(custom.summary || TASK_PROMPTS_DEFAULT.summary),
                segments: String(custom.segments || TASK_PROMPTS_DEFAULT.segments),
                rumors: String(custom.rumors || TASK_PROMPTS_DEFAULT.rumors)
            }
        };
    }

    function placeMimoRegionField(root, { provider, asrProvider }) {
        const field = root?.querySelector("[data-mimo-region-field]");
        if (!field) return;
        const slot = root.querySelector(asrProvider === "mimo"
            ? '[data-mimo-region-slot="asr"]'
            : '[data-mimo-region-slot="main"]');
        if (slot && slot.nextElementSibling !== field) slot.after(field);
        field.classList.toggle("settings-hidden", provider !== "mimo" && asrProvider !== "mimo");
    }

    function renderSummaryGenerationControl(preference, { disabled = false } = {}) {
        const summaryOnly = preference === "summary";
        const currentLabel = summaryOnly ? "仅生成总结" : "生成总结和分段";
        const otherLabel = summaryOnly ? "生成总结和分段" : "仅生成总结";
        const arrow = '<svg viewBox="0 0 16 16" width="14" height="14" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><path d="m4 6 4 4 4-4"/></svg>';
        return `<div class="summary-generation">
            <button type="button" class="action-btn summary-generation-primary" data-action="run-summary" data-summary-mode="${summaryOnly ? "summary" : "combined"}" ${disabled ? "disabled" : ""}>${disabled ? "生成中…" : currentLabel}</button>
            ${disabled ? `<div class="summary-generation-options">
                <button class="action-btn summary-generation-trigger" type="button" aria-label="选择生成内容" disabled>${arrow}</button>
            </div>` : `<details class="summary-generation-options">
                <summary class="action-btn summary-generation-trigger" role="button" aria-label="选择生成内容" title="选择生成内容">${arrow}</summary>
                <div class="copy-option-menu summary-generation-dropdown"><button type="button" class="copy-option-btn" data-action="run-summary" data-summary-mode="${summaryOnly ? "combined" : "summary"}">${otherLabel}</button></div>
            </details>`}
        </div>`;
    }

    function renderSegmentTitleOptions(mode) {
        return `<option value="controls">跟随控制栏</option>
            <option value="hover" ${mode === "hover" ? "selected" : ""}>仅悬停显示</option>
            <option value="off" ${mode === "off" ? "selected" : ""}>关闭</option>`;
    }

    function renderSettingsNavigation() {
        return `<nav class="settings-navigation" aria-label="设置分组">
            <button type="button" data-settings-jump="model" aria-current="location">模型</button>
            <button type="button" data-settings-jump="asr">转录</button>
            <button type="button" data-settings-jump="display">显示</button>
            <button type="button" data-settings-jump="personal">个性化</button>
            <button type="button" data-settings-jump="more">更多</button>
        </nav>`;
    }

    function bindSettingsNavigation(scrollBody) {
        const nav = scrollBody.previousElementSibling;
        if (nav.onclick) return;
        const grid = scrollBody.querySelector(".settings-grid");
        const buttons = Array.from(nav.querySelectorAll("[data-settings-jump]"));
        const sections = Array.from(scrollBody.querySelectorAll("[data-settings-section]"));
        const setCurrent = (section) => {
            const button = buttons.find(item => item.dataset.settingsJump === section.dataset.settingsSection);
            const previous = nav.querySelector("[aria-current]");
            if (button === previous) return;
            previous?.removeAttribute("aria-current");
            button.setAttribute("aria-current", "location");
            const bounds = nav.getBoundingClientRect();
            const item = button.getBoundingClientRect();
            if (item.left < bounds.left) nav.scrollLeft += item.left - bounds.left - 4;
            if (item.right > bounds.right) nav.scrollLeft += item.right - bounds.right + 4;
        };
        const updateCurrent = () => {
            if (!scrollBody.clientHeight) return;
            const top = scrollBody.getBoundingClientRect().top;
            setCurrent(sections.findLast(section =>
                section.getBoundingClientRect().top <= top + 2
            ) || sections[0]);
        };
        nav.onclick = (event) => {
            const button = event.target.closest("[data-settings-jump]");
            if (!button) return;
            const section = sections.find(item => item.dataset.settingsSection === button.dataset.settingsJump);
            scrollBody.scrollTop += section.getBoundingClientRect().top - scrollBody.getBoundingClientRect().top;
            section.focus({ preventScroll: true });
            updateCurrent();
        };
        scrollBody.onscroll = updateCurrent;
        // Leave enough scroll range for the final heading even in a tall side panel.
        const spacer = document.createElement("div");
        scrollBody.append(spacer);
        const fitLastSection = () => {
            const lastHeight = grid.getBoundingClientRect().bottom - sections.at(-1).getBoundingClientRect().top;
            spacer.style.height = `${Math.max(0, Math.ceil(scrollBody.clientHeight - lastHeight))}px`;
            updateCurrent();
        };
        const observer = new ResizeObserver(fitLastSection);
        observer.observe(grid);
        observer.observe(scrollBody);
        fitLastSection();
    }

    let customProviderDraft;

    function getCustomProviderDraft(settings) {
        if (!customProviderDraft?.dirty) {
            const baseUrl = String(settings.customBaseUrl || "");
            customProviderDraft = {
                baseUrl,
                origin: String(settings.customHeadersOrigin || ""),
                rows: (Array.isArray(settings.customHeaders) ? settings.customHeaders : []).map(header => ({ ...header })),
                open: !baseUrl || customProviderDraft?.open === true,
                dirty: false
            };
        }
        return customProviderDraft;
    }

    function customProviderOrigin(value, normalizeBaseUrl) {
        try {
            return new URL(normalizeBaseUrl(value)).origin;
        } catch (_) {
            return "";
        }
    }

    function renderCustomHeadersEditor() {
        return `<div class="custom-headers-editor" data-custom-header-editor>
            <label>自定义请求头</label>
            <small class="custom-headers-hint">仅在服务商要求时填写，保存后仅对当前域名生效。值填 {{sessionId}} 可自动生成会话 ID。</small>
            <div data-custom-header-rows></div>
            <button type="button" class="panel-btn ghost" data-custom-header-add>＋ 添加请求头</button>
            <small role="status" data-custom-header-status></small>
        </div>`;
    }

    function bindCustomProviderEditor(details, baseInput, draft, normalizeBaseUrl, onSave) {
        if (!details || !baseInput) return;
        const editor = details.querySelector("[data-custom-header-editor]");
        const rows = editor.querySelector("[data-custom-header-rows]");
        const add = editor.querySelector("[data-custom-header-add]");
        const status = editor.querySelector("[data-custom-header-status]");
        const origin = () => customProviderOrigin(draft.baseUrl, normalizeBaseUrl);
        const matches = () => !!origin() && draft.origin === origin();
        const isComplete = () => draft.rows.every(row => row.name.trim() && row.value !== "");
        function updateStatus() {
            status.textContent = !origin() ? "请先填写有效的 Base URL。"
                : !matches() && draft.rows.length ? "域名已变化，旧请求头不会发送至新域名。"
                : matches() && !isComplete() ? "请填写请求头名称和值。" : "";
            add.disabled = !origin();
        }
        function renderRows() {
            rows.replaceChildren();
            if (matches()) {
                draft.rows.forEach((row, index) => {
                    const line = document.createElement("div");
                    line.className = "custom-header-row";
                    line.dataset.customHeaderRow = "";
                    line.innerHTML = `<input type="text" aria-label="请求头名称" placeholder="名称" autocomplete="off" data-manual-save="true" data-custom-header-name>
                        <input type="password" aria-label="请求头值" placeholder="值" autocomplete="off" data-manual-save="true" data-custom-header-value>
                        <button type="button" class="panel-btn ghost" aria-label="移除请求头" data-custom-header-remove>×</button>`;
                    const name = line.querySelector("[data-custom-header-name]");
                    const value = line.querySelector("[data-custom-header-value]");
                    name.value = row.name;
                    value.value = row.value;
                    const update = event => {
                        if (event.isComposing) return;
                        row.name = name.value;
                        row.value = value.value;
                        draft.dirty = true;
                        updateStatus();
                        if (isComplete()) onSave();
                    };
                    for (const input of [name, value]) {
                        input.addEventListener("input", update);
                        input.addEventListener("compositionend", update);
                    }
                    line.querySelector("[data-custom-header-remove]").onclick = () => {
                        draft.rows.splice(index, 1);
                        draft.dirty = true;
                        renderRows();
                        if (isComplete()) onSave();
                    };
                    rows.append(line);
                });
            }
            updateStatus();
        }
        baseInput.addEventListener("input", () => {
            const before = origin();
            draft.baseUrl = baseInput.value;
            draft.dirty = true;
            if (before !== origin()) renderRows();
        });
        details.addEventListener("toggle", () => { draft.open = details.open; });
        add.onclick = () => {
            if (!origin()) return;
            if (!matches()) {
                draft.origin = origin();
                draft.rows = [];
            }
            draft.rows.push({ name: "", value: "" });
            draft.dirty = true;
            renderRows();
            rows.lastElementChild?.querySelector("[data-custom-header-name]")?.focus();
        };
        renderRows();
    }

    function readCustomHeaderSettings(baseUrl, normalizeBaseUrl) {
        const origin = customProviderOrigin(baseUrl, normalizeBaseUrl);
        const rows = origin && origin === customProviderDraft?.origin ? customProviderDraft.rows : [];
        if (rows.some(row => !row.name.trim() || row.value === "")) {
            throw new Error("请填写请求头名称和值。");
        }
        return {
            customHeaders: rows.map(row => ({ name: row.name.trim(), value: row.value })),
            customHeadersOrigin: rows.length ? origin : ""
        };
    }

    function customProviderSettingsSaved(settings, normalizeBaseUrl) {
        if (settings.provider !== "custom" || !customProviderDraft) return;
        try {
            const draft = customProviderDraft;
            const current = readCustomHeaderSettings(draft.baseUrl, normalizeBaseUrl);
            if (normalizeBaseUrl(draft.baseUrl) !== settings.customBaseUrl
                || JSON.stringify(current.customHeaders) !== JSON.stringify(settings.customHeaders)
                || current.customHeadersOrigin !== settings.customHeadersOrigin) return;
            draft.dirty = false;
            if (draft.origin !== settings.customHeadersOrigin && !settings.customHeaders.length) {
                draft.origin = "";
                draft.rows = [];
            }
        } catch (_) {}
    }

    let settingsWrite = Promise.resolve();
    function queueSettingsSave(write) {
        settingsWrite = settingsWrite.then(write, write);
        return settingsWrite;
    }

    const providerModelPresets = {
        modelscope: [
            "Qwen/Qwen3.8-Flash-Next",
            "Qwen/Qwen3.8-27B",
            "Qwen/Qwen3.5-397B-A17B",
            "Qwen/Qwen3.5-122B-A10B",
            "Qwen/Qwen3.5-35B-A3B",
            "Qwen/Qwen3.5-27B",
            "deepseek-ai/DeepSeek-V4.1-Flash-1017",
            "deepseek-ai/DeepSeek-V4-Pro-0813",
            "Qwen/Qwen4-35B-A3B"
        ],
        zhipu: [
            "glm-5.3",
            "glm-5.3-flash",
            "glm-5.2",
            "glm-5-turbo",
            "glm-5.1",
            "glm-5",
            "glm-4.7",
            "glm-4.6",
            "glm-4.5"
        ],
        gemini: [
            "gemini-3.8-flash",
            "gemini-3.6-flash",
            "gemini-3.5-flash-lite",
            "gemini-3.1-pro-preview",
            "gemini-3-flash-preview",
            "gemini-2.5-flash-lite"
        ],
        openai: [
            "gpt-6.2-sol",
            "gpt-6.2-astra",
            "gpt-6.1-sol",
            "gpt-6.1-terra",
            "gpt-6-astra",
            "gpt-6-luna",
            "gpt-5.6",
            "gpt-5.6-terra",
            "gpt-5.6-luna",
            "gpt-5.5",
            "gpt-5.4",
            "gpt-5.4-mini",
            "gpt-5.2"
        ],
        openrouter: [
            "openrouter/auto",
            "openrouter/free",
            "~openai/gpt-latest",
            "~openai/gpt-mini-latest",
            "openai/gpt-6.2-sol",
            "openai/gpt-6.1-sol",
            "openai/gpt-6-astra",
            "openai/gpt-6-luna",
            "openai/gpt-5.5",
            "openai/gpt-chat-latest",
            "~anthropic/claude-sonnet-latest",
            "anthropic/claude-sonnet-5.5",
            "anthropic/claude-opus-5.5",
            "anthropic/claude-opus-4.7",
            "~google/gemini-pro-latest",
            "~google/gemini-flash-latest",
            "google/gemini-4-neon",
            "google/gemini-3.8-flash",
            "qwen/qwen3.7-max",
            "deepseek/deepseek-v4-pro",
            "deepseek/deepseek-v3.2",
            "moonshotai/kimi-k3",
            "moonshotai/kimi-k3.1-pro",
            "z-ai/glm-5.2",
            "z-ai/glm-5.1",
            "x-ai/grok-4.3",
            "x-ai/grok-build-0.1"
        ],
        deepseek: [
            "deepseek-flash",
            "deepseek-v4-pro"
        ],
        kimi: [
            "kimi-k3"
        ],
        mimo: [
            "mimo-v2.6-flash",
            "mimo-v2.6-pro"
        ],
        claude: [
            "claude-sonnet-5-5",
            "claude-opus-5-5",
            "claude-haiku-5-5",
            "claude-fable-5-2",
            "claude-sonnet-4-6",
            "claude-opus-4-5",
            "claude-haiku-4-5"
        ]
    };

    function readCustomAsr(root, prefix, normalize) {
        const value = field => root.querySelector(`#${prefix}-custom-asr-${field}`)?.value.trim() || "";
        const customAsrBaseUrl = normalize(value("base-url"));
        if (customAsrBaseUrl) {
            const url = new URL(customAsrBaseUrl);
            if (url.username || url.password || url.search || url.hash || /\/(?:models|audio\/transcriptions)\/*$/i.test(url.pathname)) {
                throw new Error("转录 Base URL 只填基础地址，不要包含凭据、参数或接口路径");
            }
        }
        return { customAsrBaseUrl, customAsrModel: value("model"), customAsrApiKey: value("key") };
    }

    function renderCustomAsr(prefix, settings, escapeHtml, secretField) {
        const id = prefix + "-custom-asr";
        const action = prefix === "setting" ? "authorize-custom-asr-origin" : "settings-authorize-custom-asr-origin";
        return `<div class="field"><label for="${id}-base-url">Base URL</label>
            <input id="${id}-base-url" type="text" value="${escapeHtml(settings.customAsrBaseUrl || "")}" placeholder="http://localhost:8000/v1"></div>
            <button type="button" class="panel-btn ghost" data-action="${action}">授权当前域名</button>
            <div class="field"><label>API Key（可选）</label>
            ${secretField(id + "-key", settings.customAsrApiKey || "", "本地免密服务可留空")}</div>
            <div class="field"><label for="${id}-model">ASR 模型</label>
            <input id="${id}-model" type="text" value="${escapeHtml(settings.customAsrModel || "")}" placeholder="例如 whisper-1"></div>
            <small>音频将发送到此地址的 /audio/transcriptions。使用 JSON 文本结果，无时间戳。更改地址会清空密钥。</small>`;
    }

    const BUILTIN_ANNOUNCEMENTS = Object.freeze([Object.freeze({
        key: "modelscope_magicube_2026_08",
        title: "ModelScope 免费额度机制更新",
        summary: "ModelScope 免费额度机制更新，点击查看",
        content: "modelscope目前更新了调用机制，取消了每天自动刷新的调用额度，而是改为魔粒兑换免费额度，每日登录赠送200魔粒（约等于200次调用），如您频繁出现额度不足的提示，请登录 ModelScope 个人中心即可刷新每日免费调用额度，祝调用愉快！",
        linkUrl: "https://modelscope.cn/my/overview",
        linkLabel: "前往 ModelScope",
        showBanner: true,
        publishedAt: "2026-08-08T00:00:00+08:00",
        updatedAt: "2026-08-08T00:00:00+08:00"
    })]);

    globalThis.BilitatoContentSettings = {
        BUILTIN_ANNOUNCEMENTS,
        readCustomAsr,
        renderCustomAsr,
        providerModelPresets,
        DEFAULT_PROMPT_SETTINGS,
        TASK_PROMPTS_DEFAULT,
        normalizePromptSettingsState,
        placeMimoRegionField,
        renderSummaryGenerationControl,
        renderSettingsNavigation,
        renderSegmentTitleOptions,
        bindSettingsNavigation,
        queueSettingsSave,
        getCustomProviderDraft,
        renderCustomHeadersEditor,
        bindCustomProviderEditor,
        readCustomHeaderSettings,
        customProviderSettingsSaved
    };
})();
