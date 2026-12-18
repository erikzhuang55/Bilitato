(() => {
    const perMessage = 3;
    const maxBytes = 200 * 1024;
    const controls = new WeakMap();
    const supportsPopover = typeof HTMLElement.prototype.showPopover === "function";
    const messageTimeFormat = new Intl.DateTimeFormat("zh-CN", {
        year: "numeric", month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit"
    });

    function isThreadOpen(dialog) {
        return dialog?.matches(supportsPopover ? ":popover-open" : "[open]");
    }

    function escape(value) {
        return String(value ?? "").replace(/[&<>"']/g, (char) => ({
            "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;"
        })[char]);
    }

    function pickerMarkup(images = [], busy = false) {
        const previews = images.map((image, index) => `<div class="feedback-image-preview">
            <img src="data:image/webp;base64,${image}" alt="待发送截图 ${index + 1}">
            <button type="button" data-remove-image="${index}" aria-label="移除截图 ${index + 1}" ${busy ? "disabled" : ""}>×</button>
        </div>`).join("");
        return `${previews ? `<div class="feedback-image-previews">${previews}</div>` : ""}
            <label class="feedback-image-picker">添加图片 <span>${images.length}/${perMessage}</span>
                <input type="file" accept="image/png,image/jpeg,image/webp" multiple ${busy || images.length >= perMessage ? "disabled" : ""}>
            </label>`;
    }

    async function compress(file) {
        if (file.size > 20 * 1024 * 1024) throw new Error("请选择小于 20 MB 的截图，或先裁剪再上传");
        const image = await createImageBitmap(file);
        try {
            const canvas = document.createElement("canvas");
            const context = canvas.getContext("2d", { alpha: false });
            for (const maxEdge of [1600, 1280, 960]) {
                const scale = Math.min(1, maxEdge / Math.max(image.width, image.height));
                canvas.width = Math.max(1, Math.round(image.width * scale));
                canvas.height = Math.max(1, Math.round(image.height * scale));
                context.fillStyle = "#fff";
                context.fillRect(0, 0, canvas.width, canvas.height);
                context.drawImage(image, 0, 0, canvas.width, canvas.height);
                for (const quality of [0.84, 0.68, 0.5]) {
                    const blob = await new Promise((resolve) => canvas.toBlob(resolve, "image/webp", quality));
                    if (blob?.type !== "image/webp" || blob.size > maxBytes) continue;
                    const bytes = new Uint8Array(await blob.arrayBuffer());
                    let binary = "";
                    for (const byte of bytes) binary += String.fromCharCode(byte);
                    return btoa(binary);
                }
            }
            throw new Error("截图压缩后仍超过 200 KB，请裁剪要反馈的区域");
        } finally {
            image.close();
        }
    }

    function bindPicker(root, { position, editor, report }) {
        const images = [];
        let busy = false;
        const redraw = () => {
            const picker = root.querySelector(position);
            if (picker) picker.innerHTML = pickerMarkup(images, busy);
            return picker;
        };
        const addImages = async (files) => {
            if (!files.length || busy) return;
            if (files.length + images.length > perMessage) {
                report("每条消息最多添加 3 张图片");
                return;
            }
            busy = true;
            redraw();
            report("正在处理图片…");
            try {
                const encoded = await Promise.all(files.map(compress));
                images.push(...encoded);
                report("");
            } catch (error) {
                report(error?.message || "无法读取图片，请选择截图");
            } finally {
                busy = false;
                redraw();
            }
        };
        root.addEventListener("change", (event) => {
            const input = event.target;
            if (input.type !== "file" || !input.closest(position)) return;
            const files = Array.from(input.files);
            input.value = "";
            addImages(files);
        });
        root.addEventListener("paste", (event) => {
            if (!event.target.matches(editor) || !event.clipboardData) return;
            const files = Array.from(event.clipboardData.files).filter((file) => file.type.startsWith("image/"));
            if (!files.length) return;
            if (!event.clipboardData.getData("text/plain")) event.preventDefault();
            addImages(files);
        });
        root.addEventListener("click", (event) => {
            const button = event.target.closest("[data-remove-image]");
            if (!button?.closest(position) || busy) return;
            const index = Number(button.dataset.removeImage);
            images.splice(index, 1);
            report("");
            const picker = redraw();
            (picker?.querySelector(`[data-remove-image="${Math.min(index, images.length - 1)}"]`)
                || picker?.querySelector('input[type="file"]'))?.focus();
        });
        return {
            read: () => [...images],
            busy: () => busy,
            clear: () => { images.length = 0; report(""); redraw(); },
            markup: () => pickerMarkup(images, busy)
        };
    }

    function attachmentList(attachments) {
        if (!attachments.length) return "";
        return `<div class="feedback-attachment-list">${attachments.map((attachment, index) => (
            attachment.state === "expired" || Date.parse(attachment.expires_at) <= Date.now()
                ? "<span>附件已过期</span>"
                : `<button type="button" class="feedback-thread-link" data-attachment-id="${escape(attachment.id)}">查看图片 ${index + 1}</button>`
        )).join("")}</div>`;
    }

    function renderMessages({ feedback, messages, attachments }) {
        const byId = new Map(messages.map((message) => [message.id, message]));
        return [{ ...feedback, id: null, author: "user" }, ...messages].map((message) => {
            const admin = message.author === "admin";
            const quote = byId.get(message.reply_to)?.content;
            const sentAt = Date.parse(message.created_at);
            return `<div class="feedback-thread-entry ${admin ? "feedback-thread-admin" : "feedback-thread-user"}"
                role="group" aria-label="${admin ? "开发者回复" : "我的消息"}">
                <div class="feedback-thread-message">
                    ${quote ? `<blockquote>${escape(quote.slice(0, 100))}</blockquote>` : ""}
                    <p>${escape(message.content)}</p>
                    ${attachmentList(attachments.filter((item) => item.message_id === message.id))}
                    ${admin ? `<button type="button" class="feedback-thread-link" data-reply-id="${escape(message.id)}">回复这条</button>` : ""}
                </div>
                ${Number.isFinite(sentAt) ? `<time datetime="${new Date(sentAt).toISOString()}">${messageTimeFormat.format(sentAt)}</time>` : ""}
            </div>`;
        }).join("");
    }

    function openThread(root, send, opener) {
        const feedbackId = opener.dataset.feedbackThread;
        const dialog = document.createElement(supportsPopover ? "section" : "dialog");
        if (supportsPopover) {
            dialog.setAttribute("popover", "manual");
            dialog.setAttribute("role", "dialog");
        }
        dialog.className = "feedback-thread-dialog";
        dialog.dataset.theme = root.closest('[data-theme="dark"]') || root.querySelector('[data-theme="dark"]') ? "dark" : "light";
        dialog.setAttribute("aria-label", "反馈对话");
        dialog.innerHTML = `<header><strong data-thread-title>反馈对话</strong><button class="feedback-thread-link" type="button" data-close-thread>关闭</button></header>
            <div class="feedback-thread-messages" aria-live="polite"></div>
            <form><fieldset><div data-thread-quote hidden></div>
                <textarea maxlength="3000" aria-label="跟进内容" placeholder="补充这个问题，也可以粘贴截图。"></textarea>
                <div data-thread-picker>${pickerMarkup()}</div>
                <div class="feedback-thread-actions">
                    <div class="feedback-thread-status" role="status"></div>
                    <button type="submit" class="panel-btn primary" aria-live="polite">发送跟进</button>
                </div>
                </fieldset>
            </form>`;
        const status = dialog.querySelector("[role=status]");
        const textarea = dialog.querySelector("textarea");
        const quote = dialog.querySelector("[data-thread-quote]");
        const form = dialog.querySelector("form");
        const fields = form.querySelector("fieldset");
        const submit = form.querySelector("[type=submit]");
        const messages = dialog.querySelector(".feedback-thread-messages");
        const picker = bindPicker(dialog, {
            position: "[data-thread-picker]",
            editor: "textarea",
            report: (value) => { status.textContent = value; }
        });
        let data;
        let replyTo = null;
        let messageId = crypto.randomUUID();
        let sending = false;
        let sendLabelTimer;
        const load = async () => {
            const result = await send({ action: "READ_FEEDBACK_THREAD", feedbackId });
            if (!isThreadOpen(dialog)) return;
            data = result;
            dialog.querySelector("[data-thread-title]").textContent = data.feedback.title;
            messages.innerHTML = renderMessages(data);
            messages.scrollTop = messages.scrollHeight;
        };
        const close = () => {
            if (sending || !isThreadOpen(dialog)) return;
            const focusInsideDialog = dialog.contains(dialog.getRootNode().activeElement);
            if (supportsPopover) dialog.hidePopover();
            else dialog.close();
            clearTimeout(sendLabelTimer);
            dialog.remove();
            if (focusInsideDialog && opener.isConnected) opener.focus({ preventScroll: true });
        };
        dialog.addEventListener("keydown", (event) => {
            if (event.key !== "Escape" || event.isComposing) return;
            event.preventDefault();
            event.stopPropagation();
            close();
        });
        dialog.addEventListener("click", async (event) => {
            const button = event.target.closest("button");
            if (button?.hasAttribute("data-close-thread")) close();
            if (button?.hasAttribute("data-clear-quote")) {
                replyTo = null;
                quote.hidden = true;
            }
            if (button?.dataset.replyId) {
                const reply = data.messages.find(({ id }) => id === button.dataset.replyId);
                if (!reply) return;
                replyTo = reply.id;
                quote.innerHTML = `<span>回复开发者 · ${escape(reply.content.slice(0, 100))}</span>
                    <button type="button" class="feedback-thread-link" data-clear-quote>取消引用</button>`;
                quote.hidden = false;
                textarea.focus();
            }
            if (button?.dataset.attachmentId) {
                button.disabled = true;
                try {
                    const { url, opened } = await send({ action: "GET_FEEDBACK_IMAGE", feedbackId, attachmentId: button.dataset.attachmentId });
                    if (opened) {
                        button.disabled = false;
                        return;
                    }
                    const image = document.createElement("img");
                    image.alt = "反馈截图";
                    image.addEventListener("load", () => button.remove(), { once: true });
                    image.addEventListener("error", () => {
                        status.textContent = "图片无法加载，请重新点开";
                        image.remove();
                        button.disabled = false;
                    }, { once: true });
                    button.after(image);
                    image.src = url;
                } catch (error) {
                    status.textContent = error?.message || "读取图片失败";
                    button.disabled = false;
                }
            }
        });
        form.addEventListener("submit", async (event) => {
            event.preventDefault();
            if (sending || picker.busy()) return;
            const images = picker.read();
            const content = textarea.value.trim() || (images.length ? "补充截图" : "");
            if (!content) {
                status.textContent = "请填写跟进内容或添加截图";
                return;
            }
            sending = true;
            clearTimeout(sendLabelTimer);
            fields.disabled = true;
            status.textContent = "";
            submit.textContent = "发送中…";
            try {
                const result = await send({ action: "POST_FEEDBACK_FOLLOWUP", feedbackId, messageId, replyTo, content, images });
                textarea.value = "";
                picker.clear();
                replyTo = null;
                quote.hidden = true;
                messageId = crypto.randomUUID();
                submit.textContent = "已发送";
                try {
                    await load();
                    status.textContent = result.attachmentWarning || "";
                } catch {
                    status.textContent = [result.attachmentWarning, "可重新打开查看最新对话"].filter(Boolean).join("。");
                }
                sendLabelTimer = setTimeout(() => { submit.textContent = "发送跟进"; }, 2000);
            } catch (error) {
                submit.textContent = "重试发送";
                status.textContent = error?.message || "发送失败，请重试";
            } finally {
                sending = false;
                fields.disabled = false;
            }
        });
        root.getRootNode().nodeType === Node.DOCUMENT_NODE ? document.body.append(dialog) : root.getRootNode().append(dialog);
        submit.disabled = true;
        status.textContent = "正在读取对话…";
        if (supportsPopover) dialog.showPopover();
        else dialog.show();
        dialog.querySelector("[data-close-thread]").focus({ preventScroll: true });
        load().then(() => {
            if (!isThreadOpen(dialog)) return;
            submit.disabled = false;
            status.textContent = "";
        }).catch((error) => {
            if (isThreadOpen(dialog)) status.textContent = error?.message || "读取对话失败，请重新打开";
        });
        return dialog;
    }

    function connect(root, send) {
        if (controls.has(root)) return controls.get(root);
        let activeDialog;
        const picker = bindPicker(root, {
            position: "[data-feedback-new-picker]",
            editor: "#feedback-content",
            report: (value) => {
                const status = root.querySelector("[data-feedback-image-status]");
                if (status) status.textContent = value;
            }
        });
        controls.set(root, picker);
        root.addEventListener("click", (event) => {
            const opener = event.target.closest("[data-feedback-thread]");
            if (!opener?.dataset.feedbackThread) return;
            if (isThreadOpen(activeDialog)) {
                activeDialog.querySelector("textarea").focus({ preventScroll: true });
                return;
            }
            activeDialog = openThread(root, send, opener);
        });
        return picker;
    }

    globalThis.BilitatoFeedbackThread = { connect, pickerMarkup };
})();
