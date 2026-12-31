(function () {
    const ERROR_VIEW_MAP = {
        HTTP_401: {
            title: "API Key 无效",
            message: "服务商返回未授权，请检查 API Key 是否正确，或是否选错了 Provider。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "modal"
        },
        MODELSCOPE_ALIYUN_BIND_REQUIRED: {
            title: "ModelScope 账号未绑定阿里云",
            message: "ModelScope 要求先绑定阿里云账号。完成绑定后再重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        MODELSCOPE_EMAIL_REQUIRED: {
            title: "ModelScope 账号需要验证邮箱",
            message: "请在 ModelScope 账号设置中完成邮箱验证，然后重试。",
            presentation: "panel"
        },
        ALIYUN_REALNAME_REQUIRED: {
            title: "阿里云账号未实名",
            message: "当前 Provider 要求关联的阿里云账号先完成实名认证。完成实名后再重试，或切换到其他 Provider。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_403: {
            title: "没有调用权限",
            message: "当前账号可能没有模型权限、额度不足，或服务商拒绝了本次请求。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "modal"
        },
        HTTP_402: {
            title: "模型额度不足或配置不可用",
            message: "服务商返回 402。常见原因是账号余额/额度不足，免费路由不可用，或当前模型配置不可用。你可以修改配置后直接重试。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_402_INSUFFICIENT_BALANCE: {
            title: "余额或额度已用尽",
            message: "当前账号余额不足，或模型调用额度已经用完。请充值、切换到有额度的 Provider，或修改模型后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        HTTP_402_MODEL_UNAVAILABLE: {
            title: "当前模型暂不可用",
            message: "服务商返回 402。当前免费路由、模型配置或可用通道暂不可用。请切换模型或 Provider 后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        MODEL_ACCESS_DENIED: {
            title: "模型没有访问权限",
            message: "当前账号没有权限使用这个模型，或该模型是私有模型。请切换模型、检查账号权限，或更换 Provider。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        ASR_FORBIDDEN: {
            title: "当前转录服务不可用",
            message: "转录服务拒绝了本次请求，常见原因是账号权限不足、接口受限，或当前服务不支持这个请求。请稍后重试，或切换转录 Provider。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        API_LOCATION_UNSUPPORTED: {
            title: "当前地区暂不支持",
            message: "服务商提示当前用户所在地不支持使用该 API。请切换支持当前地区的 Provider，或检查服务商账号地区限制。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        HTTP_400: {
            title: "请求参数有误",
            message: "服务商返回参数错误，常见原因是模型 ID 填写不正确、模型已下线，或当前接口不支持该模型。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        INVALID_MODEL_ID: {
            title: "模型 ID 不可用",
            message: "当前填写的模型 ID 不存在、已下线，或当前接口不支持这个模型。请修改模型后再试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_404: {
            title: "接口或模型不存在",
            message: "请检查模型名称和自定义 API 地址，或确认该模型是否还可用。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "modal"
        },
        HTTP_429: {
            title: "请求太频繁",
            message: "服务商返回限流或额度上限，请稍等一会儿再试。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        HTTP_429_CREDIT_EXHAUSTED: {
            title: "账号额度已用尽",
            message: "请在服务商的账单页面检查余额并充值，或在设置中切换到有额度的服务商后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_429_INSUFFICIENT_QUOTA: {
            title: "模型额度已用尽",
            message: "当前模型的调用额度已经用完，请换个模型试试，或检查账单与配额设置。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        HTTP_429_RATE_LIMIT: {
            title: "请求过于频繁",
            message: "当前 Provider 触发了频率限制。请稍等片刻后重试，或切换到更稳定的 Provider。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_429_QUEUE_EXCEEDED: {
            title: "服务当前较拥堵",
            message: "当前模型队列已满或服务拥堵，继续立即重试成功率不高。建议稍后再试，或切换到其他模型。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        HTTP_5XX: {
            title: "模型服务暂时不可用",
            message: "服务商服务器异常，可以稍后重试，或切换 Provider。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        TIMEOUT: {
            title: "请求超时",
            message: "当前服务响应较慢，请稍后重试。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        AI_RESPONSE_TIMEOUT: {
            title: "模型请求超时",
            message: "模型在限定时间内没有完成响应。请稍后重试，或切换到更稳定的模型。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        AI_STREAM_TIMEOUT: {
            title: "模型迟迟没有开始返回内容",
            message: "已发出流式请求，但模型长时间没有开始输出。请重试，或切换到非流式更稳定的模型。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        NETWORK_REQUEST_TIMEOUT: {
            title: "网络请求超时",
            message: "请求已经发出，但网络层超时了。请检查网络，或稍后重试。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        ASR_REQUEST_TIMEOUT: {
            title: "转录请求超时",
            message: "音频已经开始上传或转录，但服务长时间没有完成。请确认设备能正常访问国际互联网，稍后重试，或切换转录 Provider。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        ASR_GROQ_UNREACHABLE: {
            title: "无法连接 Groq 服务器",
            message: "无法连接 Groq 服务器，请检查设备是否能正常访问国际互联网。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        ASR_GROQ_ACCESS_BLOCKED: {
            title: "Groq 拒绝了当前网络请求",
            message: "Groq 返回 Forbidden，当前网络或 IP 可能无法正常使用 Groq。请检查代理，或确认设备是否能正常访问国际互联网。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        ASR_PLAYINFO_NOT_FRESH: {
            title: "当前视频还没加载完成",
            message: "视频刚切换，播放器信息还没刷新完成。请稍等 1-2 秒后再试，避免误用上一个视频的音轨。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        PART_IDENTITY_MISMATCH: {
            title: "播放器信息还没同步",
            message: "请等当前分 P 加载完成后重试。",
            actionText: "重试转录",
            action: "retry",
            presentation: "panel"
        },
        ASR_AUDIO_SOURCE_BVID_MISMATCH: {
            title: "播放器信息还没同步",
            message: "请等当前视频加载完成后重试。",
            actionText: "重试转录",
            action: "retry",
            presentation: "panel"
        },
        ASR_VIDEO_STATE_CHANGED: {
            title: "已切换视频",
            message: "上一个视频的转录已停止，正在读取当前字幕…",
            actionText: "转录当前视频",
            action: "retry",
            presentation: "panel"
        },
        VIDEO_IDENTITY_RECOVERY_FAILED: {
            title: "暂时无法识别当前视频",
            message: "已尝试重新识别，请刷新页面后再试。",
            actionText: "刷新页面",
            action: "refresh-page",
            secondaryActionText: "重新识别",
            secondaryAction: "retry",
            secondaryActionDisabled: true,
            backAction: false,
            presentation: "panel"
        },
        NETWORK_ERROR: {
            title: "网络连接失败",
            message: "请检查网络连接，或稍后重试。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        PROVIDER_NETWORK_ERROR: {
            title: "模型服务连接失败",
            message: "请求已经发到模型服务链路，但服务端连接失败或没有返回。请稍后重试，或切换 Provider。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        PROVIDER_INVALID_RESPONSE: {
            title: "Provider 地址返回的不是 API 数据",
            message: "服务端返回了网页或非 JSON 内容。请检查自定义 Provider 的 Base URL 是否填写为兼容接口地址。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        FEEDBACK_SERVICE_UNAVAILABLE: {
            title: "反馈服务暂时不可用",
            message: "反馈中心当前无法连接到服务端，不影响总结、分段和转录功能。请稍后刷新再试。",
            actionText: "刷新",
            action: "refresh-page",
            presentation: "panel"
        },
        JSON_PARSE_ERROR: {
            title: "模型返回格式异常",
            message: "模型没有按预期格式返回结果，请重试，或切换到高速模式/其他模型。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        RUMORS_JSON_PARSE_FAILED: {
            title: "验真结果解析失败",
            message: "模型返回了验真内容，但格式不符合预期。请重试，或切换到更稳定的模型。",
            actionText: "重试验真",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        RUMORS_OUTPUT_TRUNCATED: {
            title: "验真输出达到上限",
            message: "模型重试后仍未返回完整的验真结果。可以重试验真或切换模型。",
            actionText: "重试验真",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SUMMARY_EMPTY_RESPONSE: {
            title: "模型没有返回总结内容",
            message: "服务商返回成功，但没有返回可用总结。免费路由或推理模型可能把输出额度用于思考内容，请重试或切换模型。",
            actionText: "重试总结",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_EMPTY_RESPONSE: {
            title: "模型没有返回分段内容",
            message: "服务商返回成功，但没有返回可用正文。免费路由或推理模型可能把输出额度用于思考内容，请重试或切换非 Thinking 模型。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_JSON_PARSE_FAILED: {
            title: "分段格式解析失败",
            message: "模型返回了内容，但不是可解析的分段 JSON。请重试，或切换到更稳定的模型。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_EMPTY_LIST: {
            title: "模型没有生成有效分段",
            message: "模型返回了空分段列表。请重试；如果使用省流模式，可以切换到高速模式分开生成。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "切换模式",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_INVALID_SCHEMA: {
            title: "分段字段不完整",
            message: "模型返回了 JSON，但缺少 start/end、start_line/end_line 或标题等必要字段。请重试或切换模型。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "切换模型",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SUBTITLE_REQUEST_LIMIT: {
            title: "字幕请求超过服务商限制",
            message: "请缩短提示词或切换额度更高的模型后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        SUMMARY_CONTEXT_TOO_LONG: {
            title: "字幕超过模型容量",
            message: "当前模型无法处理完整字幕。请切换到支持更长上下文的模型后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        SUMMARY_OUTPUT_TRUNCATED: {
            title: "总结输出被截断",
            message: "模型达到输出上限，未能写完总结。请降低详略程度或切换支持更长输出的模型。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        SEGMENTS_INCOMPLETE_CHUNK: {
            title: "长视频分段不完整",
            message: "部分章节无法对应到原字幕。请重新生成，若仍失败可更换模型。",
            actionText: "重试",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_CONTEXT_TOO_LONG: {
            title: "字幕内容过长",
            message: "当前字幕或提示词超过模型上下文限制。请切换长上下文模型，或换用省流/高速策略后重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        SEGMENTS_OUTPUT_TRUNCATED: {
            title: "分段输出被截断",
            message: "模型输出到长度上限前没有完成分段 JSON。请切换更长输出模型，或重试。",
            actionText: "去设置",
            action: "goto-setup-guide",
            secondaryActionText: "重试",
            secondaryAction: "retry",
            presentation: "panel"
        },
        SEGMENTS_MISSING_PROTOCOL: {
            title: "模型漏掉了分段部分",
            message: "省流模式要求同时返回总结和分段，但模型没有返回分段区块。请重试，或切换到高速模式。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "切换模式",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        SEGMENTS_LINE_MAPPING_FAILED: {
            title: "分段时间轴映射失败",
            message: "模型返回的行号无法对应字幕时间轴。请重试；如果字幕本身异常，可以重新生成字幕。",
            actionText: "重试分段",
            action: "retry",
            secondaryActionText: "去生成字幕",
            secondaryAction: "goto-cc-tab",
            presentation: "panel"
        },
        CHAT_EMPTY_RESPONSE: {
            title: "模型没有返回聊天内容",
            message: "你可以重试原问题，或切换模型后重新发送。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        CHAT_STREAM_DISCONNECTED: {
            title: "聊天连接已断开",
            message: "原问题已保留，点击重试可以重新发送。",
            actionText: "重试",
            action: "retry",
            presentation: "panel"
        },
        ASR_SILICONFLOW_MODEL_UNAVAILABLE: {
            title: "硅基流动转录模型不可用",
            message: "请在音频识别设置中检查硅基流动的转录模型名称，或换一个可用的转录模型。",
            actionText: "打开音频识别设置",
            action: "asr-open-settings",
            presentation: "panel"
        },
        ASR_RATE_LIMIT: {
            title: "转录请求太频繁",
            message: "Groq 转录额度或频率已超限。当前常见限制为 RPM 20、ASH 7.2K（每小时约 2 小时音频），具体以 Groq 控制台 Limits 页面为准。请等待提示时间后再试，或切换到硅基流动继续生成。",
            actionText: "重试转录",
            action: "retry",
            secondaryActionText: "去设置",
            secondaryAction: "goto-setup-guide",
            presentation: "panel"
        },
        ASR_FILE_TOO_LARGE: {
            title: "音频过大",
            message: "当前视频音频超过转录服务限制，暂时无法转录。",
            presentation: "panel"
        },
        ASR_CHUNKING_UNSUPPORTED: {
            title: "自动切片仍超限",
            message: "当前视频音轨即使自动切片后，单段仍超过转录服务限制，暂时无法继续转录。",
            presentation: "panel"
        },
        ASR_CHUNK_DURATION_UNKNOWN: {
            title: "无法识别音轨时长",
            message: "当前音轨暂时无法识别时长，自动切片无法继续，请稍后重试。",
            presentation: "panel"
        },
        ASR_CHUNKING_FAILED: {
            title: "音轨切片失败",
            message: "自动切片过程中出错，请稍后重试。",
            presentation: "panel"
        },
        ASR_CHUNK_FETCH_FAILED: {
            title: "切片前下载失败",
            message: "切片前重新拉取音轨失败，请稍后重试。",
            presentation: "panel"
        },
        SUBTITLE_MISSING: {
            title: "请求失败",
            message: "未获取到视频字幕，请刷新页面后重试。",
            actionText: "刷新",
            action: "refresh-page",
            presentation: "panel"
        },
        CLOUD_FAILED: {
            title: "云端缓存暂时不可用",
            message: "云端缓存读取失败，不影响本地继续使用。",
            presentation: "toast"
        },
        DOWNLOAD_FAILED: {
            title: "下载失败",
            message: "下载链接可能已过期，请刷新页面后重试。",
            presentation: "toast"
        }
    };

    function mapAsrErrorToView(error, provider = "groq") {
        const code = String(error?.code || "");
        const message = String(error?.message || "");
        if (["ABORTED", "USER_CANCELLED"].includes(code)) return null;
        if (["PART_IDENTITY_MISMATCH", "VIDEO_IDENTITY_RECOVERY_FAILED", "ASR_AUDIO_SOURCE_BVID_MISMATCH", "ASR_VIDEO_STATE_CHANGED"].includes(code)) {
            return { code, ...ERROR_VIEW_MAP[code] };
        }
        const service = { custom_asr: "自定义转录服务", groq: "Groq", mimo: "小米 MiMo", siliconflow: "硅基流动" }[provider] || "转录服务";
        const retry = (title, text, action = "asr-open-settings") => ({
            code, title, message: text, presentation: "panel",
            action: "retry", actionText: "重试转录",
            secondaryAction: action, secondaryActionText: action === "refresh-page" ? "刷新页面" : "转录设置"
        });
        const settings = (title, text) => ({
            code, title, message: text, presentation: "panel", action: "asr-open-settings", actionText: "转录设置"
        });
        if (code === "ASR_CUSTOM_CONFIG") return settings("自定义转录配置不完整", "请检查基础地址和模型名称。远程服务需使用 HTTPS，本机可使用 HTTP。");
        if (code === "ASR_CUSTOM_PERMISSION") return settings("自定义转录服务未授权", "请在音频识别设置中点击“授权当前域名”，再重试转录。");
        if (["ASR_PAGE_AUDIO_TIMEOUT", "ASR_PAGE_AUDIO_FETCH_FAILED", "ASR_AUDIO_FETCH_FAILED", "ASR_EXTENSION_AUDIO_FETCH_FAILED",
            "ASR_CHUNK_FETCH_FAILED", "ASR_PAGE_FETCH_UNAVAILABLE", "ASR_PAGE_AUDIO_EMPTY", "ASR_PAGE_AUDIO_EMPTY_CHUNK",
            "ASR_PLAYURL_AUDIO_FETCH_FAILED", "DOWNLOAD_FAILED", "DOWNLOAD_PLAYINFO_MISSING", "DOWNLOAD_PLAYURL_API_FAILED"].includes(code)
            || /未提取到音轨地址/.test(message)) {
            const timeout = code === "ASR_PAGE_AUDIO_TIMEOUT" || /timeout|timed out|超时/i.test(message);
            return retry(timeout ? "B 站音频下载超时" : "无法获取 B 站视频音频",
                timeout ? "下载音轨用时过长。请检查网络，确认视频能播放后重试。" : "尚未提交转录。请确认当前视频可以正常播放，再刷新页面或重新获取音轨。", "refresh-page");
        }
        if (["20", "ASR_STREAM_INTERRUPTED"].includes(code) || /BodyStreamBuffer was aborted/i.test(message)) {
            return retry("音频传输中断", "音频数据未传输完成。请检查网络连接后重试。", "refresh-page");
        }
        if (code === "ASR_CHUNK_TRANSCRIBE_EMPTY" || /返回了空分片/.test(message)) {
            return retry("部分音频未能转录", `${service}没有返回部分片段的字幕。为避免字幕缺失，已停止本次转录。请重试或切换服务。`);
        }
        if (code === "ASR_EMPTY_RESPONSE" || /转录返回为空|未生成可用字幕/.test(message)) {
            return retry("未识别到有效语音", `${service}未返回可用字幕。请确认视频中有清晰人声，或切换转录服务。`);
        }
        if (code === "ASR_SUBTITLE_SAVE_FAILED") {
            return retry("转录字幕保存失败", "请检查浏览器可用存储空间，刷新页面后再试。", "refresh-page");
        }
        if (["ASR_CHUNKING_UNAVAILABLE", "ASR_CHUNKING_CHUNK_MISSING", "ASR_CHUNKING_SESSION_MISSING"].includes(code)) {
            return retry("音频处理组件未就绪", "未能完成音频分片准备。请刷新视频页面再试。", "refresh-page");
        }
        if (code === "ASR_CHUNK_TRANSCRIBE_INCOMPLETE") {
            return retry("转录结果不完整", "部分音频片段缺少对应字幕。请重新转录或切换服务。");
        }
        if (code === "ASR_PAGE_AUDIO_TOO_MANY_CHUNKS" || code === "ASR_FILE_TOO_LARGE" || error?.status === 413) {
            return settings("音频超出处理上限", "请尝试较短的视频，或选择支持更长音频的转录服务。");
        }
        if (code === "ASR_IN_PROGRESS" || code === "ASR_ALREADY_RUNNING") {
            return { code, title: "转录正在进行", message: "请等待本次转录完成。", presentation: "panel" };
        }
        if (code === "ASR_AUDIO_REUSED_ACROSS_BVID") {
            return retry("音轨与当前视频不一致", "请确认已切换到目标视频，刷新页面后重新获取音轨。", "refresh-page");
        }
        const status = Number(error?.status || code.match(/^HTTP_(\d{3})/)?.[1]
            || message.match(/(?:转录失败[（(]|HTTP\s+|API Error\s+)(\d{3})/i)?.[1]);
        if (code === "ASR_SILICONFLOW_MODEL_UNAVAILABLE") return { code, ...ERROR_VIEW_MAP[code] };
        if (status === 401 || code === "MISSING_API_KEY" || /Token is invalid|API Key 无效|invalid[_ ]api[_ ]key/i.test(message)) {
            return settings(`${service} API Key 无效或未填写`, "请检查转录服务和密钥是否匹配，更新密钥后再试。");
        }
        if (code === "ASR_MIMO_REGION_FAILED") return settings("无法确定小米 MiMo 服务区域", "请检查 Token Plan 所属区域和 API Key，或切换转录服务。");
        if (status === 402 || ["HTTP_429_CREDIT_EXHAUSTED", "HTTP_429_INSUFFICIENT_QUOTA", "HTTP_429_MODEL_QUOTA_EXHAUSTED"].includes(code)
            || /insufficient[_ ](?:account )?(?:balance|quota)|余额不足/i.test(message)) {
            return settings(`${service}余额或额度不足`, "请在服务商账户中检查余额和可用额度，或切换转录服务。");
        }
        if (code === "ASR_GROQ_ACCESS_BLOCKED") {
            return retry("Groq 拒绝了当前网络请求", "请检查当前网络能否访问 Groq，或切换其他转录服务。");
        }
        if (code === "ASR_FORBIDDEN" || status === 403) {
            return settings(`${service}拒绝了转录请求`, "请检查账号权限、模型访问权限和网络环境，或切换转录服务。");
        }
        if (code === "HTTP_429_QUEUE_EXCEEDED") return retry(`${service}转录队列已满`, "当前排队请求过多。请稍后重试或切换转录服务。");
        const hourly = code === "ASR_GROQ_AUDIO_QUOTA" || /seconds of audio per hour/i.test(message);
        if (hourly || code === "ASR_RATE_LIMIT" || status === 429 || /rate limit reached/i.test(message)) {
            const view = hourly
                ? retry("Groq 本小时音频额度已用尽", "当前账号已达到每小时可转录的音频时长上限。请等待额度恢复，或切换服务。")
                : retry(`${service}暂时限制了转录请求`, "请稍后再试，或切换其他转录服务。");
            const seconds = Math.ceil(Number(error?.retryAfterSec));
            if (Number.isFinite(seconds) && seconds > 0) {
                view.actionDisabled = true;
                view.actionText = `请等待 ${seconds} 秒`;
            }
            return view;
        }
        if (code === "ASR_GROQ_UNREACHABLE") return retry("无法连接 Groq 服务器", "请检查网络能否访问 Groq，或切换转录服务。");
        if (status === 408 || status === 504 || ["ASR_REQUEST_TIMEOUT", "NETWORK_REQUEST_TIMEOUT", "TIMEOUT"].includes(code) || /timeout|超时/i.test(message)) {
            return retry(`${service}转录请求超时`, "转录请求未在规定时间内完成。请检查网络，稍后重试或切换服务。");
        }
        if (["NETWORK_ERROR", "ASR_PROVIDER_NETWORK_ERROR"].includes(code) || /failed to fetch|network error/i.test(message)) {
            return retry(`连接${service}失败`, "提交转录请求时网络连接失败。请检查网络或代理设置，或切换服务。");
        }
        if (code === "ASR_PROVIDER_INVALID_RESPONSE") {
            return retry(`${service}返回了无法解析的结果`, "请检查转录接口地址和模型设置，或切换服务。");
        }
        if (code === "ASR_START_FAILED" || /未找到视频标识/.test(message)) {
            return retry("无法开始转录", "请确认视频已加载并能正常播放，刷新页面后再试。", "refresh-page");
        }
        if (code.startsWith("ASR_") && ERROR_VIEW_MAP[code]) {
            const base = ERROR_VIEW_MAP[code];
            return retry(base.title, base.message);
        }
        if (status === 400 || status === 422) return settings(`${service}不接受当前转录参数`, "请检查转录模型和接口设置，或切换服务。");
        if (status === 404) return settings(`找不到${service}转录接口或模型`, "请检查转录接口地址和模型名称，或切换服务。");
        if (status >= 500 || code === "HTTP_5XX") return retry(`${service}暂时不可用`, "服务端处理请求时出错。请稍后重试或切换服务。");
        if (code === "ASR_CHUNK_TRANSCRIBE_FAILED") return retry("音频分片转录失败", `${service}没有完成分片转录。请稍后重试或切换服务。`);
        if (code === "ASR_PROVIDER_FAILED" || code === "ASR_SILICONFLOW_FAILED") return retry(`${service}未完成转录`, "请检查转录模型和账号状态，或切换服务。");
        return retry("无法完成音频转录", "暂时无法确定原因。请重试，若仍失败请通过反馈附上诊断日志。");
    }

    function inferErrorCode(errorInput, provider = "") {
        const code = String(errorInput?.code || "").trim();
        const message = String(errorInput?.message || errorInput || "");
        const genericCodes = new Set([
            "HTTP_400",
            "HTTP_401",
            "HTTP_403",
            "HTTP_402",
            "HTTP_429",
            "HTTP_5XX",
            "TIMEOUT",
            "NETWORK_ERROR",
            "JSON_PARSE_ERROR",
            "UNKNOWN"
        ]);
        if (code && !genericCodes.has(code)) return code;
        if (/^(当前服务商每分钟上限为|本次请求超过当前服务商的单次请求大小限制)/.test(message)) return "SUBTITLE_REQUEST_LIMIT";
        if (/Please bind your Alibaba Cloud account before use/i.test(message)) return "MODELSCOPE_ALIYUN_BIND_REQUIRED";
        if (provider === "modelscope" && /email verification|verify your email/i.test(message)) return "MODELSCOPE_EMAIL_REQUIRED";
        if (/(?:invalid|incorrect|wrong|bad|expired|missing)\s+(?:api\s*)?key|api\s*key\s+(?:is\s+)?(?:invalid|incorrect|wrong|expired|missing)|api\s*key\s+(?:is\s+)?not\s+valid|invalid_api_key|unauthorized api key|authentication.*(?:failed|invalid)|鉴权失败|认证失败|密钥.*(?:无效|错误|过期)|API\s*Key.*(?:无效|错误|过期|不正确)|令牌.*(?:无效|错误|过期)/i.test(message)) return "HTTP_401";
        if (/User location is not supported for the API use|location is not supported|unsupported.*location|地区.*不支持|所在地.*不支持/i.test(message)) return "API_LOCATION_UNSUPPORTED";
        if (/real-name verified|实名认证|实名.*验证|Please make sure your associated Aliyun account is real-name verified/i.test(message)) return "ALIYUN_REALNAME_REQUIRED";
        if (/Invalid model id|supported API model names are .+?but you passed|模型 ID.*(?:无效|不存在|不支持)|模型名称.*(?:无效|不存在|不支持)/i.test(message)) return "INVALID_MODEL_ID";
        if (/Model is private|private model|没有权限使用这个模型|无权访问该模型|model.*forbidden|model.*denied/i.test(message)) return "MODEL_ACCESS_DENIED";
        if (/Groq.*(?:Forbidden|拒绝了当前网络请求)|ASR_GROQ_ACCESS_BLOCKED/i.test(message)) return "ASR_GROQ_ACCESS_BLOCKED";
        if (/(?:Groq|硅基流动|transcription|转录).*(?:403|forbidden|Illegal operation)|(?:403|forbidden|Illegal operation).*(?:Groq|硅基流动|transcription|转录)/i.test(message)) return "ASR_FORBIDDEN";
        if (/no\s+(?:more\s+)?credits?\b|credit(?:s)?\s+(?:balance\s+)?(?:exhausted|depleted)/i.test(message)) return "HTTP_429_CREDIT_EXHAUSTED";
        if (/Insufficient Balance|余额不足|额度不足|balance.*insufficient/i.test(message)) return "HTTP_402_INSUFFICIENT_BALANCE";
        if (/402/i.test(message) && /free route|免费路由|route unavailable|模型配置不可用|当前模型配置不可用|provider.*unavailable/i.test(message)) return "HTTP_402_MODEL_UNAVAILABLE";
        if (/insufficient_quota|request_quota_exceeded|额度已用尽|配额已用尽|quota exceeded/i.test(message)) return "HTTP_429_INSUFFICIENT_QUOTA";
        if (/queue_exceeded|队列已满|队列拥堵|service unavailable due to queue/i.test(message)) return "HTTP_429_QUEUE_EXCEEDED";
        if (/Too many requests|rate limit|请求太频繁|限流|too many tokens/i.test(message) && !/groq|转录/i.test(message)) return "HTTP_429_RATE_LIMIT";
        const httpMatch = message.match(/\bHTTP\s+([0-9]{3})\b|API Error\s+([0-9]{3})/i);
        if (httpMatch) {
            const status = Number(httpMatch[1] || httpMatch[2] || 0);
            if (status >= 500) return "HTTP_5XX";
            return `HTTP_${status}`;
        }
        if (/模型长时间没有开始返回内容|stream timeout|first token timeout/i.test(message)) return "AI_STREAM_TIMEOUT";
        if (/模型请求超时|ai request timeout|provider timeout/i.test(message)) return "AI_RESPONSE_TIMEOUT";
        if (/转录请求超时|asr timeout|transcription timeout/i.test(message)) return "ASR_REQUEST_TIMEOUT";
        if (/无法连接\s*Groq\s*服务器|Groq.*(?:unreachable|connectivity)|ASR_GROQ_UNREACHABLE/i.test(message)) return "ASR_GROQ_UNREACHABLE";
        if (/网络请求超时|request timeout/i.test(message)) return "NETWORK_REQUEST_TIMEOUT";
        if (/timeout|超时/i.test(message)) return "TIMEOUT";
        if (/feedback.*(?:failed to fetch|network|timeout|unavailable)|反馈服务暂时不可用|feedback_(?:select|mark_seen)_unavailable/i.test(message)) return "FEEDBACK_SERVICE_UNAVAILABLE";
        if (/模型服务连接失败|provider network error/i.test(message)) return "PROVIDER_NETWORK_ERROR";
        if (/PROVIDER_INVALID_RESPONSE|模型服务返回了网页内容|内容不是有效 JSON|Provider 地址返回的不是 API 数据/i.test(message)) return "PROVIDER_INVALID_RESPONSE";
        if (/(?:provider|模型服务|上游|inference|chat_stream|summary|segments).*(?:failed to fetch|network error|网络请求失败)|(?:failed to fetch|network error).*(?:provider|模型服务|上游|inference|chat_stream|summary|segments)/i.test(message)) return "PROVIDER_NETWORK_ERROR";
        if (/network|failed to fetch|网络/i.test(message)) return "NETWORK_ERROR";
        if (/模型没有返回总结内容|总结生成为空|summary_empty|SUMMARY_EMPTY/i.test(message)) return "SUMMARY_EMPTY_RESPONSE";
        if (/字幕内容过长|context length|maximum context|max context|too many tokens|prompt too long|input too long|context_length_exceeded/i.test(message)) return "SEGMENTS_CONTEXT_TOO_LONG";
        if (/模型没有返回分段内容|返回为空|response_chars.?0|has_text.?false/i.test(message)) return "SEGMENTS_EMPTY_RESPONSE";
        if (/分段输出被截断|输出被截断|truncated|max_tokens|finish_reason.?length/i.test(message)) return "SEGMENTS_OUTPUT_TRUNCATED";
        if (/模型漏掉了分段部分|分段输出缺失|分段.*缺失|missing.*segments/i.test(message)) return "SEGMENTS_MISSING_PROTOCOL";
        if (/分段字段不完整|invalid schema|schema/i.test(message)) return "SEGMENTS_INVALID_SCHEMA";
        if (/模型没有生成有效分段|空分段|empty list/i.test(message)) return "SEGMENTS_EMPTY_LIST";
        if (/分段.*(?:格式|JSON|解析)|segments.*(?:json|parse)|模型返回分段格式/i.test(message)) return "SEGMENTS_JSON_PARSE_FAILED";
        if (/验真 JSON 解析失败|rumors.*(?:json|parse)|验真.*(?:格式|JSON|解析)/i.test(message)) return "RUMORS_JSON_PARSE_FAILED";
        if (/JSON\s*解析失败|json_parse|JSON Parse|模型返回格式/i.test(message)) return "JSON_PARSE_ERROR";
        if (/限流|rate limit|429/i.test(message) && /groq|转录/i.test(message)) return "ASR_RATE_LIMIT";
        if (/文件大小超出限制|音频过大|too large/i.test(message)) return "ASR_FILE_TOO_LARGE";
        if (/未获取到视频字幕|无字幕可供分析|当前视频暂无字幕|未检测到字幕/i.test(message)) return "SUBTITLE_MISSING";
        return code || "UNKNOWN";
    }

    function mapErrorToView(errorInput, fallbackMessage = "请求失败", context = {}) {
        const provider = String(context?.provider || errorInput?.provider || "").toLowerCase();
        const code = inferErrorCode(errorInput, provider);
        const base = ERROR_VIEW_MAP[code] || {
            title: "请求失败",
            message: String(errorInput?.message || errorInput || fallbackMessage),
            presentation: "toast"
        };
        const view = {
            code,
            ...base,
            rawMessage: String(errorInput?.message || errorInput || "")
        };
        if (code === "SUBTITLE_REQUEST_LIMIT" && view.rawMessage) view.message = view.rawMessage;
        if (code === "UNKNOWN" && context?.surface === "panel") {
            view.presentation = "panel";
        }
        const modelScopeAccountUrl = "https://modelscope.cn/my/settings/account";
        if (code === "MODELSCOPE_ALIYUN_BIND_REQUIRED") {
            view.helper = {
                type: "modelscope-bind",
                url: modelScopeAccountUrl
            };
        }
        if (code === "MODELSCOPE_EMAIL_REQUIRED") {
            view.helper = { url: modelScopeAccountUrl, label: "前往 ModelScope 验证邮箱" };
        }
        if (provider === "modelscope" && (code === "HTTP_429_INSUFFICIENT_QUOTA" || code === "HTTP_402_INSUFFICIENT_BALANCE")) {
            view.helper = { url: modelScopeAccountUrl, label: "前往 ModelScope 刷新额度" };
        }
        if (code === "ALIYUN_REALNAME_REQUIRED") {
            view.extraMessage = "如果你正在使用 ModelScope 或阿里云链路，请先完成阿里云实名认证后再试。";
            view.helper = {
                type: "modelscope-bind",
                url: "https://modelscope.cn/my/settings/account"
            };
            view.actionText = "查看实名引导";
            view.secondaryActionText = "重试";
            view.secondaryAction = "retry";
        }
        const retryAfterSec = Math.max(0, Number(errorInput?.retryAfterSec || 0));
        if (code === "ASR_RATE_LIMIT" && retryAfterSec > 0) {
            view.extraMessage = `预计还需等待 ${retryAfterSec} 秒后才能再次发起转录。`;
            view.actionText = `请等待 ${retryAfterSec} 秒`;
            view.actionDisabled = true;
        }
        if (view.presentation !== "toast" && view.action !== "retry" && view.secondaryAction !== "retry") {
            view.secondaryActionText = "重试";
            view.secondaryAction = "retry";
        }
        if (view.presentation !== "toast" && view.backAction !== false && !view.backActionText) {
            view.backActionText = "返回";
            view.backAction = "go-summary";
        }
        return view;
    }

    function renderErrorPanel(view, retryAction = "") {
        const safe = globalThis.BilitatoContentUtils?.escapeHtml || ((value) => String(value || ""));
        const resolvedRetryAction = retryAction || "refresh-page";
        const action = view.action === "retry" ? resolvedRetryAction : view.action;
        const primaryButton = action && view.actionText
            ? `<button class="action-btn" data-action="${safe(action)}" ${view.actionDisabled ? "disabled" : ""}>${safe(view.actionText)}</button>`
            : "";
        const secondaryAction = view.secondaryAction === "retry" ? resolvedRetryAction : view.secondaryAction;
        const secondaryButton = secondaryAction && view.secondaryActionText
            ? `<button class="action-btn ghost" data-action="${safe(secondaryAction)}" ${view.secondaryActionDisabled ? "disabled" : ""}>${safe(view.secondaryActionText)}</button>`
            : "";
        const backButton = view.backAction && view.backActionText
            ? `<button class="action-btn ghost" data-action="${safe(view.backAction)}">${safe(view.backActionText)}</button>`
            : "";
        const extraMessage = view.extraMessage
            ? `<div class="error-extra-message">${safe(view.extraMessage)}</div>`
            : "";
        const aliyunImageUrl = globalThis.chrome?.runtime?.getURL
            ? globalThis.chrome.runtime.getURL("assets/ui/aliyun.png")
            : "assets/ui/aliyun.png";
        const helper = view.helper?.type === "modelscope-bind"
            ? `<div class="modelscope-bind-hint">
                    <img class="modelscope-bind-image" src="${safe(aliyunImageUrl)}" alt="ModelScope 绑定阿里云账号示意">
                    <button class="modelscope-bind-open" type="button" data-action="open-external-url" data-url="${safe(view.helper.url || "")}">打开 ModelScope 账号设置</button>
                </div>`
            : view.helper?.label
                ? `<button class="modelscope-bind-open" type="button" data-action="open-external-url" data-url="${safe(view.helper.url)}">${safe(view.helper.label)}</button>`
                : "";
        const buttons = primaryButton || secondaryButton || backButton
            ? `<div class="error-actions">${primaryButton}${secondaryButton}${backButton}</div>`
            : "";
        return `
            <div class="page-body subtitle-empty-container error-empty-container">
                <div class="action-container error-panel-card">
                    <div class="action-tip error-panel-copy"><strong>${safe(view.title)}</strong><span>${safe(view.message)}</span></div>
                    ${extraMessage}
                    ${helper}
                    ${buttons}
                </div>
            </div>
        `;
    }

    function renderAsrRecoveryPreview(scenario = "checking") {
        if (scenario === "checking") {
            return '<div class="subtitle-empty-container"><div class="action-container"><p class="action-tip" role="status">正在重新识别当前视频…</p><button type="button" class="action-btn" disabled>正在重新识别当前视频…</button></div></div>';
        }
        const code = scenario === "switched"
            ? "ASR_VIDEO_STATE_CHANGED"
            : (scenario === "repeated" ? "VIDEO_IDENTITY_RECOVERY_FAILED" : "ASR_AUDIO_SOURCE_BVID_MISMATCH");
        const view = mapErrorToView({ code });
        if (scenario === "repeated") view.action = "debug-asr-preview-retry";
        return renderErrorPanel(view, "debug-asr-preview-retry");
    }

    globalThis.BilitatoContentErrorMessages = {
        ERROR_VIEW_MAP,
        mapAsrErrorToView,
        inferErrorCode,
        mapErrorToView,
        renderErrorPanel,
        renderAsrRecoveryPreview
    };
})();
