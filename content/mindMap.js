(function () {
    const make = (tag, className, text) => {
        const element = document.createElement(tag);
        if (className) element.className = className;
        if (text !== undefined) element.textContent = text;
        return element;
    };
    const button = (action, title, label = title) => {
        const control = make("button", "", label);
        control.type = "button";
        control.dataset.mapAction = action;
        control.title = title;
        control.setAttribute("aria-label", title);
        return control;
    };
    function viewButton(action) {
        const newTab = action === "new-tab";
        const control = button(action, newTab ? "在新标签页打开" : "放大画布", "");
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 24 24");
        svg.setAttribute("width", "16");
        svg.setAttribute("height", "16");
        svg.setAttribute("aria-hidden", "true");
        svg.style.display = "block";
        const path = document.createElementNS(svg.namespaceURI, "path");
        path.setAttribute("fill", "none");
        path.setAttribute("stroke", "currentColor");
        path.setAttribute("stroke-width", "2");
        path.setAttribute("stroke-linecap", "round");
        path.setAttribute("stroke-linejoin", "round");
        path.setAttribute("d", newTab
            ? "M8 3H3v5 M16 3h5v5 M3 16v5h5 M21 16v5h-5"
            : "M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0 M15 15l6 6 M7 10h6 M10 7v6");
        svg.append(path);
        control.append(svg);
        return control;
    }
    function stamp(seconds) {
        const value = Math.floor(seconds);
        const fields = [Math.floor(value / 60) % 60, value % 60];
        if (value >= 3600) fields.unshift(Math.floor(value / 3600));
        return fields.map(number => String(number).padStart(2, "0")).join(":");
    }

    let inline, overlay;
    const partKey = ({ bvid, cid, tid }) => [String(bvid).toLowerCase(), Number(cid) || 0, Number(tid) || 1].join("|");

    function createView(host, options, wide) {
        const shell = make("div", "bm-map" + (wide ? " bm-wide" : ""));
        const head = make("div", "bm-head");
        const body = make("div", "bm-body");
        const notice = make("div", "bm-notice");
        notice.setAttribute("role", "status");
        const main = make("div", "bm-main");
        const details = make("div", "bm-details");
        body.append(notice, main, details);
        shell.append(head, body);
        host.replaceChildren(shell);
        const key = partKey(options);
        let state = {}, tree, canvas, message = "", opened = wide, timer, pending = false;
        shell.dataset.theme = options.theme || "light";
        let chosen, draft, view, loadingId = 0, destroyed = false;
        let openWhenReady = false;
        const collapsed = new Set();
        const nodes = new Map();

        function paintHeader() {
            head.replaceChildren();
            if (!wide) {
                const toggle = button("toggle", opened ? "收起导图" : "思维导图");
                toggle.setAttribute("aria-expanded", String(opened));
                const icon = make("span", "bm-icon");
                icon.setAttribute("aria-hidden", "true");
                toggle.prepend(icon);
                head.append(toggle);
                if (!opened) {
                    if (tree) {
                        const count = make("span", "bm-muted", state.preview ? "待确认" : nodes.size + " 个知识点");
                        if (!state.preview) count.prepend(make("span", "bm-topics", tree.children.length + " 个主题 · "));
                        head.append(count, viewButton("new-tab"));
                        const preview = button("expand", "打开思维导图画布", "");
                        preview.className = "bm-preview";
                        const branches = make("span", "bm-branches");
                        for (const item of tree.children.slice(0, 3)) branches.append(make("span", "", item.title));
                        preview.append(make("strong", "", tree.title), branches);
                        head.append(preview);
                    } else if (!state.busy) {
                        head.append(make("span", "bm-muted", "基于字幕 · 调用 AI"),
                            button("generate", state.error ? "重试生成" : "生成导图"));
                    }
                    return;
                }
            } else {
                head.append(make("strong", "bm-heading", tree?.title || "思维导图"));
            }
            if (tree) {
                const format = make("select");
                format.setAttribute("aria-label", "导出格式");
                for (const [type, label] of [["png", "PNG"], ["svg", "SVG"], ["md", "Markdown"]]) {
                    format.add(new Option(label, type));
                }
                head.append(format, button("export", "导出"));
                if (!wide) head.append(viewButton("expand"));
                if (!options.standalone) head.append(viewButton("new-tab"));
            }
            if (wide && !options.standalone) head.append(button("close", "关闭画布", "×"));
        }

        function paintNotice() {
            notice.replaceChildren();
            if (state.busy) {
                const elapsed = Math.floor((Date.now() - state.startedAt) / 1000);
                const track = make("div", "bm-track");
                track.style.setProperty("--bm-delay", "-" + ((Date.now() - state.startedAt) % 2800) + "ms");
                track.setAttribute("role", "progressbar");
                track.setAttribute("aria-label", state.progress);
                const fill = make("div", "bm-fill");
                if (state.batch) {
                    const { completed, total } = state.batch;
                    track.setAttribute("aria-valuemax", total);
                    track.setAttribute("aria-valuenow", completed);
                    fill.style.width = (100 * completed / total) + "%";
                }
                track.append(fill);
                notice.append(make("span", "", state.progress + " · " + elapsed + "s"), button("cancel", "取消生成", "取消"), track);
            } else if (state.preview) {
                notice.append(make("span", "", "新版预览 · 确认后保留上一版"), button("discard", "放弃预览", "放弃"), button("accept", "确认替换"));
            }
            if (state.stale) notice.append(make("span", "", "字幕已变更，请重新生成导图后再定位。"));
            if (message || state.error) notice.append(make("span", "bm-error", message || state.error));
        }

        function paintTree() {
            const scroll = main.scrollTop;
            main.replaceChildren();
            main.append(make("strong", "bm-subject", tree.title));
            function branch(parent) {
                const list = make("ul");
                for (const node of parent.children) {
                    const item = make("li");
                    const row = make("div", "bm-row");
                    if (node.children.length) {
                        const folded = collapsed.has(node.id);
                        const fold = button("fold", (folded ? "展开" : "折叠") + node.title, folded ? "›" : "⌄");
                        fold.setAttribute("aria-expanded", String(!folded));
                        fold.dataset.id = node.id;
                        row.append(fold);
                    }
                    const entry = button("select", node.title);
                    entry.dataset.mapNode = node.id;
                    entry.setAttribute("aria-pressed", String(chosen?.id === node.id));
                    row.append(entry);
                    item.append(row);
                    if (node.children.length && !collapsed.has(node.id)) item.append(branch(node));
                    list.append(item);
                }
                return list;
            }
            main.append(branch(tree));
            main.scrollTop = scroll;
        }

        function paintDetails() {
            details.replaceChildren();
            if (!chosen) return;
            const title = make("div", "bm-detail-title");
            title.append(make("strong", "", chosen.title), button("dismiss", "收起详情", "×"));
            details.append(title);
            if (draft) {
                const name = make("input");
                name.value = draft.title;
                name.placeholder = "知识点标题";
                name.setAttribute("aria-label", name.placeholder);
                name.maxLength = 120;
                name.oninput = () => { draft.title = name.value; };
                const description = make("textarea");
                description.value = draft.description;
                description.placeholder = "知识点解释";
                description.setAttribute("aria-label", description.placeholder);
                description.maxLength = 800;
                description.oninput = () => { draft.description = description.value; };
                const actions = make("div", "bm-actions");
                actions.append(button("abort", "取消编辑", "取消"), button("save", "保存"));
                details.append(name, description, actions);
                return;
            }
            if (chosen.description) details.append(make("p", "", chosen.description));
            if (!state.preview && !state.busy && chosen.id != null) {
                const controls = make("div", "bm-actions");
                controls.append(button("edit", "编辑节点", "编辑"));
                if (state.edited) controls.append(button("reset", "恢复 AI 原文"));
                details.append(controls);
            }
            if (chosen.references?.length) details.append(make("strong", "bm-muted", "相关原文"));
            for (const [index, ref] of (chosen.references || []).entries()) {
                const link = button("seek", ref.label, "");
                link.dataset.mapReference = String(index);
                link.disabled = !!state.stale;
                const prefix = Number.isFinite(ref.time) ? "▶ " + stamp(ref.time) : "第 " + (ref.startLine + 1) + " 行";
                link.append(make("strong", "", prefix + " · " + ref.label), make("span", "", ref.text));
                details.append(link);
            }
            details.scrollTop = 0;
        }

        async function paintCanvas() {
            main.replaceChildren();
            const target = make("div", "bm-scene");
            const tools = make("div", "bm-zoom");
            tools.append(button("out", "缩小", "−"), button("fit", "适应画布"), button("in", "放大", "＋"));
            main.append(target, tools);
            const api = await options.loadCanvas();
            if (!target.isConnected || destroyed) return;
            canvas = api.mount(target, tree, {
                selectedId: chosen?.id,
                view,
                initialCollapsed: collapsed,
                onViewChange: value => { view = value; },
                onSelect: node => {
                    if (node.id == null) return;
                    if (draft && !confirm("放弃尚未保存的修改？")) return canvas.select(chosen.id);
                    chosen = node;
                    draft = null;
                    paintDetails();
                }
            });
        }

        const feedback = make("div", "bm-feedback");
        feedback.setAttribute("aria-live", "polite");
        let feedbackRevision, sending = false;
        function paintFeedback() {
            if (feedbackRevision === state.revision && feedback.childElementCount && !state.feedbackSent) return;
            feedbackRevision = state.revision;
            feedback.replaceChildren();
            if (state.feedbackSent) {
                feedback.append(make("span", "bm-muted", "谢谢你的反馈！"));
                return;
            }
            feedback.append(make("span", "bm-muted", "这张导图有帮助吗？"),
                button("helpful", "有帮助"), button("unhelpful", "没帮助"));
        }

        function chooseReason() {
            const select = make("select");
            select.setAttribute("aria-label", "没帮助的原因（选填）");
            for (const [value, label] of [
                ["", "原因（选填）"], ["brief", "内容太简略"], ["missing", "遗漏重要知识"],
                ["structure", "层级结构混乱"], ["facts", "存在事实错误"],
                ["terms", "公式或术语错误"], ["references", "原文引用不准确"]
            ]) select.add(new Option(label, value));
            feedback.replaceChildren(select, button("send-feedback", "提交"), button("cancel-feedback", "取消"));
            select.focus();
        }

        async function sendFeedback(rating) {
            if (sending || state.feedbackSent) return;
            const revision = state.revision;
            sending = true;
            const controls = feedback.querySelectorAll("button, select");
            controls.forEach(control => { control.disabled = true; });
            try {
                const result = await chrome.runtime.sendMessage({
                    action: "MIND_MAP_FEEDBACK", revision, rating, reason: feedback.querySelector("select")?.value || ""
                });
                if (destroyed || state.revision !== revision) return;
                if (!result?.sent) {
                    throw new Error(result?.reason === "technical_data_permission_denied"
                        ? "未授权技术数据收集，反馈未发送。" : "反馈发送失败，请重试。");
                }
                state.feedbackSent = true;
                paintFeedback();
                paintNotice();
            } finally {
                sending = false;
                controls.forEach(control => { control.disabled = false; });
            }
        }

        function paint() {
            if (destroyed) return;
            canvas?.destroy();
            canvas = null;
            const next = state.preview || state.map;
            if (tree !== next) {
                const initialize = !tree || !nodes.has(next?.children?.[0]?.id);
                tree = next;
                if (initialize) {
                    view = null;
                    collapsed.clear();
                }
                nodes.clear();
                if (tree) {
                    const visit = node => {
                        nodes.set(node.id, node);
                        node.children.forEach(visit);
                    };
                    tree.children.forEach(visit);
                }
                chosen = nodes.get(chosen?.id);
            }
            host.classList.toggle("bm-active", opened);
            const compact = !opened;
            shell.classList.toggle("bm-card", compact);
            if (compact) shell.insertBefore(notice, body);
            else body.prepend(notice);
            body.hidden = compact;
            paintHeader();
            paintNotice();
            if (compact) return;
            body.querySelector(".bm-footer")?.remove();
            if (!tree) {
                chosen = null;
                const empty = make("div", "bm-empty");
                empty.append(make("strong", "", "思维导图"),
                    make("p", "", "根据本分 P 的完整字幕梳理知识点，点击节点可回看相关原文。"));
                if (!state.busy) {
                    empty.append(button("generate", state.error ? "重试生成" : "生成思维导图"),
                        make("span", "bm-muted", "将调用 AI，长视频可能产生多次调用"));
                }
                main.replaceChildren(...(state.busy ? [] : [empty]));
            } else {
                if (wide) paintCanvas().catch(showError);
                else paintTree();
                if (!state.busy && !state.preview) {
                    const footer = make("div", "bm-footer");
                    paintFeedback();
                    footer.append(feedback);
                    if (state.edited) footer.append(make("span", "bm-muted", "已编辑"));
                    footer.append(button("generate", "重新生成"));
                    if (state.hasPrevious) footer.append(button("restore", "恢复上一版"));
                    footer.append(button("delete", "删除导图"));
                    body.append(footer);
                }
            }
            paintDetails();
        }

        function showError(error) {
            message = error?.message || "操作失败，请重试";
            paintNotice();
        }

        async function sync(op = "get", extra = {}) {
            if (destroyed || pending) return;
            const seq = ++loadingId;
            clearTimeout(timer);
            pending = op !== "get";
            try {
                const result = await options.request(op, { revision: state.revision, ...extra });
                if (destroyed || loadingId !== seq) return;
                if (op !== "get") draft = null;
                const changed = result.revision !== state.revision;
                state = result;
                if (openWhenReady && !state.busy) {
                    if (state.map && !state.error) opened = true;
                    openWhenReady = false;
                }
                if (changed && draft) {
                    message = "导图已在其他窗口更新，请复制未保存内容后重新编辑。";
                    draft.conflict = true;
                }
                paint();
            } catch (error) {
                if (destroyed || seq !== loadingId) return;
                if (op === "generate") openWhenReady = false;
                showError(error);
                if (!tree) paint();
            } finally {
                if (seq === loadingId) {
                    pending = false;
                    if (state.busy && host.isConnected && !destroyed) timer = setTimeout(sync, 1600);
                }
            }
        }

        async function act(control) {
            const action = control.dataset.mapAction;
            if (action === "helpful") return sendFeedback("helpful");
            if (action === "unhelpful") return chooseReason();
            if (action === "send-feedback") return sendFeedback("unhelpful");
            if (action === "cancel-feedback") {
                feedback.replaceChildren();
                paintFeedback();
                paintNotice();
                return;
            }
            if (action === "toggle") {
                openWhenReady = false;
                opened = !opened;
                paint();
                if (opened) await sync();
                return;
            }
            if (action === "close") return host.close();
            if (action === "in") return canvas?.zoom(1.2);
            if (action === "out") return canvas?.zoom(1 / 1.2);
            if (action === "fit") return canvas?.fit();
            if (action === "fold") {
                const id = control.dataset.id;
                if (collapsed.has(id)) collapsed.delete(id);
                else collapsed.add(id);
                paintTree();
                return;
            }
            if (action === "select" || action === "dismiss") {
                if (draft && !confirm("放弃尚未保存的修改？")) return;
                const id = control.dataset.mapNode;
                chosen = chosen?.id === id ? null : nodes.get(id);
                draft = null;
                paintTree();
                paintDetails();
                return;
            }
            if (action === "seek") {
                const reference = chosen.references[control.dataset.mapReference];
                await options.seek(reference);
                if (wide && !options.standalone) host.close();
                return;
            }
            if (action === "expand") return options.expand();
            if (action === "new-tab") return options.newTab();
            if (action === "export") {
                const api = await options.loadCanvas();
                return api.download(tree, head.querySelector("select").value, { ...options, bvid: state.rawBvid || options.bvid });
            }
            if (action === "edit") {
                draft = { title: chosen.title, description: chosen.description };
                paintDetails();
                details.querySelector("input").focus();
                return;
            }
            if (action === "abort") {
                draft = null;
                paintDetails();
                return;
            }
            if (action === "save") {
                if (draft.conflict) throw new Error("导图已更新，请取消后重新编辑。");
                if (!draft.title.trim() || !draft.description.trim()) throw new Error("请填写标题和解释");
                return sync("edit", { nodeId: chosen.id, title: draft.title.trim(), description: draft.description.trim() });
            }
            if (draft && !confirm("放弃尚未保存的修改？")) return;
            if (action === "reset") return sync("reset", { nodeId: chosen.id });
            if (action === "generate" && tree && !confirm("重新生成将再次调用 AI，预览确认后才会替换当前导图。继续吗？")) return;
            if (action === "restore" && !confirm("恢复上一版导图？当前版本将保留为上一版。")) return;
            if (action === "delete" && !confirm("删除当前分 P 的导图和上一版？手动修改也将被删除，无法恢复。")) return;
            if (["generate", "cancel", "accept", "discard", "restore", "delete"].includes(action)) {
                openWhenReady = action === "generate" && !opened && !tree;
                if (["accept", "discard", "restore", "delete"].includes(action)) {
                    chosen = null;
                    collapsed.clear();
                    view = null;
                }
                return sync(action);
            }
        }
        shell.onclick = async event => {
            const control = event.target.closest("button[data-map-action]");
            if (!control || control.disabled) return;
            event.stopPropagation();
            message = "";
            control.disabled = true;
            try {
                await act(control);
            } catch (error) {
                showError(error);
            } finally {
                control.disabled = false;
            }
        };

        function change(changes, area) {
            const info = changes.bilitato_map_changed?.newValue;
            if (area !== "local" || !info || !host.isConnected) return;
            const cleared = !info.cid && (!info.bvid || info.bvid.toLowerCase() === options.bvid.toLowerCase());
            if (cleared || partKey(info) === key) sync();
        }
        chrome.storage.onChanged.addListener(change);
        function dispose() {
            destroyed = true;
            clearTimeout(timer);
            chrome.storage.onChanged.removeListener(change);
            canvas?.destroy();
        }
        function remount(container, next) {
            Object.assign(options, next);
            shell.dataset.theme = options.theme || "light";
            if (container === host) return;
            host = container;
            host.replaceChildren(shell);
            host.classList.toggle("bm-active", opened);
            if (opened) sync();
        }
        return { sync, dispose, paint, key, remount, host, get dirty() { return !!draft; } };
    }

    function close() {
        if (!overlay) return;
        overlay.dispose();
        overlay.host.close();
        overlay.host.remove();
        overlay = null;
    }
    function open(options) {
        if (overlay?.host.open && overlay.key === partKey(options)) return;
        close();
        const dialog = make("dialog", "bm-dialog");
        dialog.setAttribute("aria-label", "思维导图");
        if (options.standalone) dialog.classList.add("bm-standalone");
        options.root.append(dialog);
        const active = createView(dialog, options, true);
        overlay = active;
        dialog.oncancel = event => {
            if (options.standalone || (active.dirty && !confirm("放弃尚未保存的修改？"))) event.preventDefault();
        };
        dialog.onclose = () => {
            if (overlay === active) close();
        };
        dialog.showModal();
        active.paint();
        return active.sync();
    }
    function mount(host, options) {
        if (!options.bvid || !(options.cid > 0)) {
            inline?.dispose();
            inline = null;
            host.replaceChildren();
            host.classList.remove("bm-active");
            return;
        }
        if (inline?.key === partKey(options)) return inline.remount(host, options);
        inline?.dispose();
        inline = createView(host, options, false);
        inline.paint();
        return inline.sync();
    }
    globalThis.BilitatoMindMap = { mount, open, close };
})();
