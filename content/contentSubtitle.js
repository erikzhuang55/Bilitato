(function () {
    const utils = globalThis.BilitatoContentUtils || {};
    const toSrtTime = utils.toSrtTime || ((value) => String(value || "0"));

    function getRawSubtitleRows(cache) {
        if (Array.isArray(cache?.rawSubtitle) && cache.rawSubtitle.length) return cache.rawSubtitle;
        if (Array.isArray(cache?.processedSubtitle) && cache.processedSubtitle.length) return cache.processedSubtitle;
        if (Array.isArray(cache?.rows) && cache.rows.length) return cache.rows;
        return [];
    }

    function getSubtitleRowText(row) {
        return String(row?.text ?? row?.content ?? "").trim();
    }

    function getRawSubtitlePlainText(cache) {
        const rows = getRawSubtitleRows(cache);
        return rows.map((row) => getSubtitleRowText(row)).filter(Boolean).join("\n");
    }

    function buildTimestampedSubtitleText(cache) {
        const rows = getRawSubtitleRows(cache);
        return rows
            .map((row) => `[${toSrtTime(row?.start ?? row?.from ?? 0).replace(",", ".")}] ${getSubtitleRowText(row)}`)
            .filter((line) => !!line.trim())
            .join("\n");
    }

    function buildSrtContent(cache) {
        const rows = getRawSubtitleRows(cache);
        return rows.map((row, index) => {
            const start = Number(row?.start ?? row?.from ?? 0);
            const end = row?.end ?? row?.to ?? (Number(start || 0) + 3);
            const text = getSubtitleRowText(row);
            return `${index + 1}\n${toSrtTime(start)} --> ${toSrtTime(end)}\n${text}\n`;
        }).join("\n");
    }

    function getActiveSubtitleIndex(rows, currentTime) {
        const list = Array.isArray(rows) ? rows : [];
        const time = Number(currentTime);
        if (!Number.isFinite(time)) return -1;
        const starts = list.map((row) => Number(row?.start ?? row?.from ?? NaN));
        const hasProgressingTimeline = starts.some((start, index) => index > 0
            && Number.isFinite(start)
            && Number.isFinite(starts[index - 1])
            && start > starts[index - 1]);
        if (list.length > 1 && !hasProgressingTimeline) return -1;
        for (let index = 0; index < list.length; index += 1) {
            const start = starts[index];
            if (!Number.isFinite(start)) continue;
            const explicitEnd = Number(list[index]?.end ?? list[index]?.to ?? NaN);
            const nextStart = index < list.length - 1 ? starts[index + 1] : NaN;
            const end = Number.isFinite(explicitEnd) && explicitEnd > start
                ? explicitEnd
                : (Number.isFinite(nextStart) && nextStart > start ? nextStart : start + 6);
            if (start <= time && time < end) return index;
        }
        return -1;
    }

    function splitPlaybackSubtitleText(text, maxChars = 24) {
        const normalized = String(text || "").replace(/\s+/g, " ").trim();
        if (!normalized) return [];
        const limit = Math.max(8, Number(maxChars) || 24);
        const sentences = normalized.match(/[^。！？!?；;]+[。！？!?；;]?/g) || [normalized];
        const chunks = [];
        sentences.forEach((sentence) => {
            let rest = sentence.trim();
            while (rest.length > limit) {
                const windowText = rest.slice(0, limit + 1);
                let splitAt = Math.max(windowText.lastIndexOf("，"), windowText.lastIndexOf(","), windowText.lastIndexOf(" "));
                if (splitAt < Math.floor(limit * 0.5)) splitAt = limit;
                else splitAt += 1;
                chunks.push(rest.slice(0, splitAt).trim());
                rest = rest.slice(splitAt).trim();
            }
            if (rest) chunks.push(rest);
        });
        return chunks.filter(Boolean);
    }

    function buildPlaybackSubtitleCues(rows, options = {}) {
        const list = Array.isArray(rows) ? rows : [];
        const starts = list.map((row) => Number(row?.start ?? row?.from ?? NaN));
        const hasProgressingTimeline = starts.some((start, index) => index > 0
            && Number.isFinite(start)
            && Number.isFinite(starts[index - 1])
            && start > starts[index - 1]);
        if (list.length > 1 && !hasProgressingTimeline) return [];

        const cues = [];
        list.forEach((row, index) => {
            const text = getSubtitleRowText(row);
            const start = starts[index];
            const explicitEnd = Number(row?.end ?? row?.to ?? NaN);
            const nextStart = starts[index + 1];
            const end = Number.isFinite(explicitEnd) && explicitEnd > start
                ? explicitEnd
                : (Number.isFinite(nextStart) && nextStart > start ? nextStart : start + 6);
            if (!text || !Number.isFinite(start) || start < 0 || !Number.isFinite(end) || end <= start) return;
            // A single very long 0-10 row is Groq's no-segment fallback, not a usable timeline.
            if (list.length === 1 && text.length > 80) return;
            const parts = splitPlaybackSubtitleText(text, options.maxChars);
            const totalWeight = parts.reduce((sum, part) => sum + Math.max(1, part.length), 0);
            let cursor = start;
            parts.forEach((part, partIndex) => {
                const isLast = partIndex === parts.length - 1;
                const duration = (end - start) * (Math.max(1, part.length) / totalWeight);
                const cueEnd = isLast ? end : Math.min(end, cursor + duration);
                if (cueEnd > cursor) cues.push({ start: cursor, end: cueEnd, text: part });
                cursor = cueEnd;
            });
        });
        return cues;
    }

    function createPlaybackSubtitleOverlay(video, track, player) {
        if (!player?.contains(video)) {
            track.mode = "showing";
            return null;
        }
        const document = player.ownerDocument;
        const view = document.defaultView;
        const controls = player.querySelector(".bpx-player-control-bottom, .bilibili-player-video-control, .bui-control-wrap");
        const originalPosition = player.style.position;
        const needsPosition = view.getComputedStyle(player).position === "static";
        if (needsPosition) player.style.position = "relative";
        const caption = document.createElement("div");
        caption.dataset.bilitatoPlaybackSubtitle = "";
        Object.assign(caption.style, {
            position: "absolute",
            zIndex: "15",
            maxWidth: "90%",
            boxSizing: "border-box",
            padding: "0.12em 0.4em",
            background: "rgba(0, 0, 0, 0.78)",
            color: "#fff",
            font: "600 clamp(14px, 2.6vw, 32px)/1.35 sans-serif",
            textAlign: "center",
            overflowWrap: "anywhere",
            whiteSpace: "pre-line",
            cursor: "grab",
            touchAction: "none",
            userSelect: "none"
        });
        caption.hidden = true;
        player.append(caption);

        const clamp = (value, min, max) => Math.min(max, Math.max(min, value));
        let horizontal = 0.5;
        let vertical = 1;
        let drag = null;
        function getBounds() {
            const rect = player.getBoundingClientRect();
            const scaleX = rect.width / player.offsetWidth || 1;
            const scaleY = rect.height / player.offsetHeight || 1;
            const controlsRect = controls?.getBoundingClientRect();
            const controlsTop = controlsRect?.height > 0 && controlsRect.top > rect.top
                ? (controlsRect.top - rect.top) / scaleY
                : player.clientHeight - 56;
            const maxX = Math.max(0, player.clientWidth - caption.offsetWidth);
            const safeBottom = Math.min(player.clientHeight - 8, controlsTop - 8);
            const maxY = Math.max(0, safeBottom - caption.offsetHeight);
            return { rect, scaleX, scaleY, maxX, maxY, safeBottom };
        }

        function position() {
            if (caption.hidden) return;
            const { maxX, maxY, safeBottom } = getBounds();
            caption.style.visibility = caption.offsetHeight > safeBottom ? "hidden" : "";
            caption.style.left = horizontal * maxX + "px";
            caption.style.top = vertical * maxY + "px";
        }

        function sync() {
            const fullscreen = document.fullscreenElement;
            const nativePlayback = document.pictureInPictureElement === video
                || video.webkitDisplayingFullscreen === true
                || (fullscreen && fullscreen !== player && !fullscreen.contains(player));
            const mode = nativePlayback ? "showing" : "hidden";
            if (track.mode !== mode) track.mode = mode;
            const text = Array.from(track.activeCues || [], cue => cue.text).filter(Boolean).join("\n");
            caption.hidden = nativePlayback || !text;
            if (caption.textContent !== text) caption.textContent = text;
            position();
        }

        caption.addEventListener("pointerdown", (event) => {
            if (event.button !== 0 || drag) return;
            const box = caption.getBoundingClientRect();
            drag = { id: event.pointerId, x: event.clientX - box.left, y: event.clientY - box.top };
            caption.setPointerCapture(event.pointerId);
            caption.style.cursor = "grabbing";
            event.preventDefault();
            event.stopPropagation();
        });
        caption.addEventListener("pointermove", (event) => {
            if (drag?.id !== event.pointerId) return;
            const { rect, scaleX, scaleY, maxX, maxY } = getBounds();
            if (maxX > 0) horizontal = clamp((event.clientX - drag.x - rect.left) / scaleX / maxX, 0, 1);
            if (maxY > 0) vertical = clamp((event.clientY - drag.y - rect.top) / scaleY / maxY, 0, 1);
            position();
            event.stopPropagation();
        });
        caption.addEventListener("lostpointercapture", () => {
            drag = null;
            caption.style.cursor = "grab";
        });
        caption.addEventListener("click", (event) => event.stopPropagation());

        const observer = new view.ResizeObserver(position);
        observer.observe(player);
        if (controls) observer.observe(controls);
        track.addEventListener("cuechange", sync);
        document.addEventListener("fullscreenchange", sync);
        for (const name of ["enterpictureinpicture", "leavepictureinpicture", "webkitbeginfullscreen", "webkitendfullscreen"]) {
            video.addEventListener(name, sync);
        }
        sync();
        return {
            sync,
            dispose() {
                observer.disconnect();
                track.removeEventListener("cuechange", sync);
                document.removeEventListener("fullscreenchange", sync);
                for (const name of ["enterpictureinpicture", "leavepictureinpicture", "webkitbeginfullscreen", "webkitendfullscreen"]) {
                    video.removeEventListener(name, sync);
                }
                caption.remove();
                if (needsPosition && player.style.position === "relative") player.style.position = originalPosition;
            }
        };
    }

    globalThis.BilitatoContentSubtitle = {
        buildPlaybackSubtitleCues,
        buildSrtContent,
        buildTimestampedSubtitleText,
        createPlaybackSubtitleOverlay,
        getActiveSubtitleIndex,
        getRawSubtitlePlainText,
        getRawSubtitleRows,
        getSubtitleRowText,
        splitPlaybackSubtitleText
    };
})();
