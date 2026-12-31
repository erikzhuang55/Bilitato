(function () {
    const ns = "http://www.w3.org/2000/svg";
    const font = "system-ui, 'Microsoft YaHei', sans-serif";
    const colors = ["#d65a83", "#447eac", "#308976", "#99713a", "#8465bc", "#c05f49"];
    const padding = 30;

    function element(tag, attrs, parent) {
        const node = document.createElementNS(ns, tag);
        for (const [name, value] of Object.entries(attrs)) node.setAttribute(name, value);
        if (parent) parent.append(node);
        return node;
    }

    function measure(ctx, node) {
        const size = node.depth ? 14 : 17;
        const weight = node.depth > 1 ? 500 : 650;
        ctx.font = weight + " " + size + "px " + font;
        const lines = [];
        let line = "";
        for (const char of String(node.data.title || "")) {
            if (line && ctx.measureText(line + char).width > 184) {
                lines.push(line);
                line = "";
            }
            line += char;
        }
        lines.push(line);
        const width = Math.ceil(Math.max(...lines.map(text => ctx.measureText(text).width))) + 32;
        return { lines, size, weight, width, height: lines.length * 20 + 18 };
    }

    function layout(map, collapsed) {
        const { hierarchy, tree } = globalThis.d3;
        const root = hierarchy(map, node => collapsed.has(node.id) ? null : node.children);
        const ctx = document.createElement("canvas").getContext("2d");
        const nodes = root.descendants();
        for (const node of nodes) node.box = measure(ctx, node);
        const spacing = Math.max(...nodes.map(node => node.box.height)) + 14;
        tree().nodeSize([spacing, 258]).separation(() => 1)(root);
        const top = Math.min(...nodes.map(node => node.x - node.box.height / 2));
        const bottom = Math.max(...nodes.map(node => node.x + node.box.height / 2));
        for (const node of nodes) {
            const branch = node.ancestors().at(-2);
            node.color = branch ? colors[map.children.indexOf(branch.data) % colors.length] : "#fb7299";
            node.left = padding + node.y;
            node.middle = padding + node.x - top;
        }
        const width = Math.max(...nodes.map(node => node.left + node.box.width)) + padding;
        return { nodes, root, width, height: bottom - top + 2 * padding };
    }

    function draw(group, scene, dark, controls) {
        group.replaceChildren();
        const { nodes, root } = scene;
        const surface = dark ? "#282c35" : "#ffffff";
        const foreground = dark ? "#f2f4f8" : "#252935";
        for (const node of nodes.slice(1)) {
            const from = node.parent.left + node.parent.box.width;
            const to = node.left;
            const mid = (from + to) / 2;
            const y = node.parent.middle;
            const path = "M" + from + "," + y + " C" + mid + "," + y + " " + mid + "," + node.middle + " " + to + "," + node.middle;
            element("path", { d: path, fill: "none", stroke: node.color, "stroke-width": 1.8, opacity: .8 }, group);
        }
        for (const node of nodes) {
            const { width, height, lines, size, weight } = node.box;
            const color = node.color;
            const item = element("g", { transform: "translate(" + node.left + "," + node.middle + ")" }, group);
            const selected = controls && node !== root && controls.selected() === node.data.id;
            const card = element("rect", {
                width, height, y: -height / 2, rx: 10,
                fill: node === root ? "#f45f8b" : surface,
                stroke: selected ? "#fb7299" : color, "stroke-width": selected ? 2.8 : 1.2
            }, item);
            if (node.depth === 1 || selected) {
                element("rect", { width, height, y: -height / 2, rx: 10, fill: color, opacity: .1 }, item);
            }
            const label = element("text", {
                "font-family": font, "font-size": size, "font-weight": weight, "text-anchor": "middle",
                fill: node === root ? "#ffffff" : foreground, "pointer-events": "none"
            }, item);
            lines.forEach((text, index) => {
                const y = (index - (lines.length - 1) / 2) * 20 + size * .35;
                element("tspan", { x: width / 2, y }, label).textContent = text;
            });
            if (!controls || node === root) continue;
            controls.bind(item, node, card);
            if (node.data.children?.length) {
                const toggle = element("g", { transform: "translate(" + (width + 10) + ",0)" }, item);
                element("circle", { r: 9, fill: surface, stroke: color, "stroke-width": 1.4 }, toggle);
                const path = node.children ? "M-4,0H4" : "M-4,0H4 M0,-4V4";
                element("path", { d: path, stroke: color, "stroke-width": 1.6, "stroke-linecap": "round" }, toggle);
                controls.bindToggle(toggle, node);
            }
        }
    }

    function mount(container, map, { onSelect, onViewChange, selectedId, view, initialCollapsed } = {}) {
        const dark = !!(container.closest('[data-theme="dark"]') || container.getRootNode().host?.closest('[data-theme="dark"]'));
        const svg = element("svg", { width: "100%", height: "100%", "aria-label": map.title });
        Object.assign(svg.style, {
            display: "block", touchAction: "none", userSelect: "none", cursor: "grab",
            backgroundColor: dark ? "#1f232b" : "#fafbfc",
            backgroundImage: "radial-gradient(" + (dark ? "#454953" : "#dce0e6") + " .8px, transparent 1px)",
            backgroundSize: "19px 19px"
        });
        const group = element("g", {}, svg);
        container.replaceChildren(svg);
        const collapsed = new Set(view?.collapsed || initialCollapsed || []);
        let scene = layout(map, collapsed);
        let { x = 0, y = 0, scale = 1 } = view || {};
        let drag, moved = false;
        function getView() {
            return { x, y, scale, collapsed: [...collapsed] };
        }
        function transform() {
            group.setAttribute("transform", "translate(" + x + "," + y + ") scale(" + scale + ")");
            onViewChange?.(getView());
        }
        function fit() {
            if (!svg.clientWidth || !svg.clientHeight) return;
            scale = Math.min(1, svg.clientWidth / scene.width, svg.clientHeight / scene.height);
            x = (svg.clientWidth - scene.width * scale) / 2;
            y = (svg.clientHeight - scene.height * scale) / 2;
            transform();
        }
        function zoom(factor, px = svg.clientWidth / 2, py = svg.clientHeight / 2) {
            const next = Math.max(Math.min(.12, scale), Math.min(3, scale * factor));
            x = px - (px - x) * next / scale;
            y = py - (py - y) * next / scale;
            scale = next;
            transform();
        }
        function select(id) {
            selectedId = id;
            draw(group, scene, dark, controls);
        }
        function activate(node, action, name) {
            node.setAttribute("role", "button");
            node.setAttribute("tabindex", "0");
            node.setAttribute("aria-label", name);
            node.style.cursor = "pointer";
            node.onclick = event => {
                event.stopPropagation();
                if (!moved) action();
            };
            node.onkeydown = event => {
                if (event.key !== "Enter" && event.key !== " ") return;
                event.preventDefault();
                event.stopPropagation();
                const parentId = node.closest("[data-node-id]").dataset.nodeId;
                const toggle = node.hasAttribute("aria-expanded");
                action();
                const item = group.querySelector('[data-node-id="' + CSS.escape(parentId) + '"]');
                (toggle ? item?.querySelector("[aria-expanded]") : item)?.focus({ preventScroll: true });
            };
        }
        const controls = {
            selected: () => selectedId,
            bind(item, node, card) {
                item.setAttribute("data-node-id", node.data.id);
                item.setAttribute("aria-pressed", String(selectedId === node.data.id));
                activate(item, () => {
                    select(node.data.id);
                    onSelect?.(node.data);
                }, node.data.title);
                item.onpointerenter = () => card.setAttribute("stroke-width", 2.8);
                item.onpointerleave = () => card.setAttribute("stroke-width", selectedId === node.data.id ? 2.8 : 1.2);
            },
            bindToggle(toggle, node) {
                toggle.setAttribute("aria-expanded", String(!!node.children));
                activate(toggle, () => {
                    if (node.children) collapsed.add(node.data.id);
                    else collapsed.delete(node.data.id);
                    const before = node.middle;
                    scene = layout(map, collapsed);
                    y += (before - scene.nodes.find(n => n.data === node.data).middle) * scale;
                    draw(group, scene, dark, controls);
                    transform();
                }, (node.children ? "折叠" : "展开") + node.data.title);
            }
        };
        draw(group, scene, dark, controls);
        if (view) transform();
        else if (scene.width <= svg.clientWidth && scene.height <= svg.clientHeight) fit();
        else {
            scale = Math.min(1, Math.max(.65, svg.clientWidth / 620));
            x = 0;
            y = svg.clientHeight / 2 - scene.root.middle * scale;
            transform();
        }
        svg.onpointerdown = event => {
            if (event.button !== 0) return;
            moved = false;
            drag = { id: event.pointerId, x: event.clientX - x, y: event.clientY - y };
        };
        svg.onpointermove = event => {
            if (!drag || event.pointerId !== drag.id) return;
            const nextX = event.clientX - drag.x, nextY = event.clientY - drag.y;
            if (!moved && Math.hypot(nextX - x, nextY - y) < 4) return;
            if (!moved) svg.setPointerCapture(event.pointerId);
            moved = true;
            svg.style.cursor = "grabbing";
            x = nextX;
            y = nextY;
            transform();
        };
        svg.onpointerup = svg.onpointercancel = svg.onpointerleave = () => {
            drag = null;
            svg.style.cursor = "grab";
        };
        svg.onwheel = event => {
            event.preventDefault();
            const rect = svg.getBoundingClientRect();
            zoom(event.deltaY < 0 ? 1.12 : 1 / 1.12, event.clientX - rect.left, event.clientY - rect.top);
        };
        svg.ondblclick = event => {
            if (!event.target.closest("[role=button]")) fit();
        };
        return { zoom, fit, select, getView, destroy: () => svg.remove() };
    }

    function markdown(map, { bvid, tid }) {
        const escape = text => String(text || "").replace(/[\r\n]+/g, " ").replace(/([\\`*_{}[\]<>#!|])/g, "\\$1");
        const lines = ["# " + escape(map.title), ""];
        const url = /^BV[a-z0-9]+$/i.test(bvid) ? "https://www.bilibili.com/video/" + bvid + "/?p=" + (Number(tid) || 1) : "";
        function append(node, depth) {
            const indent = "  ".repeat(depth);
            lines.push(indent + "- " + escape(node.title));
            if (node.description) lines.push(indent + "  " + escape(node.description));
            for (const ref of node.references || []) {
                const time = ref.time;
                const seconds = Math.floor(time);
                const stamp = Math.floor(seconds / 60) + ":" + String(seconds % 60).padStart(2, "0");
                const label = escape(ref.label || "原文");
                const link = url && Number.isFinite(time) && time >= 0 ? "[" + stamp + " " + label + "](" + url + "&t=" + seconds + ")" : label;
                lines.push(indent + "  - " + link + " · " + escape(ref.text));
            }
            for (const child of node.children || []) append(child, depth + 1);
        }
        for (const child of map.children || []) append(child, 0);
        return lines.join("\n") + "\n";
    }

    async function imageBlob(map, format) {
        const scene = layout(map, new Set());
        const { width, height } = scene;
        const svg = element("svg", { width, height, viewBox: "0 0 " + width + " " + height });
        element("rect", { width, height, fill: "#ffffff" }, svg);
        draw(element("g", {}, svg), scene, false);
        const blob = new Blob([new XMLSerializer().serializeToString(svg)], { type: "image/svg+xml;charset=utf-8" });
        if (format === "svg") return blob;
        const url = URL.createObjectURL(blob);
        try {
            const image = new Image();
            image.src = url;
            await image.decode();
            const scale = Math.min(2, 16384 / Math.max(width, height), Math.sqrt(16000000 / (width * height)));
            const canvas = document.createElement("canvas");
            canvas.width = Math.ceil(width * scale);
            canvas.height = Math.ceil(height * scale);
            canvas.getContext("2d").drawImage(image, 0, 0, canvas.width, canvas.height);
            const png = await new Promise(resolve => canvas.toBlob(resolve, "image/png"));
            if (!png) throw new Error("图片生成失败，请尝试导出 SVG");
            return png;
        } finally {
            URL.revokeObjectURL(url);
        }
    }

    async function download(map, format, identity = {}) {
        if (!["png", "svg", "md"].includes(format)) throw new Error("不支持的导出格式");
        const blob = format === "md" ? new Blob([markdown(map, identity)], { type: "text/markdown;charset=utf-8" }) : await imageBlob(map, format);
        const url = URL.createObjectURL(blob);
        const anchor = document.createElement("a");
        anchor.download = String(map.title || "思维导图").replace(/[\\/:*?"<>|\x00-\x1f]/g, "_").slice(0, 80) + "." + format;
        anchor.href = url;
        anchor.click();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    globalThis.BilitatoMapCanvas = { mount, download };
})();
