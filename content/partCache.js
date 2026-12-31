(function () {
    function normalPart(value) {
        const part = String(value || "").trim();
        return /^\d+$/.test(part) ? String(Number(part)) : part || "1";
    }

    function matchesPart(cache, { bvid, cid, tid, partCount } = {}) {
        if (!cache) return false;
        const expectedBvid = String(bvid || "").toLowerCase();
        const cachedBvid = String(cache.bvid || "").toLowerCase();
        if (expectedBvid && cachedBvid !== expectedBvid) return false;
        const targetCid = Number(cid || 0);
        const cacheCid = Number(cache.cid || 0);
        if (targetCid > 0) return targetCid === cacheCid;
        return Number(partCount || cache.partCount || 0) === 1
            && normalPart(tid) === "1"
            && (cacheCid > 0 || cache.pendingSinglePart === true);
    }

    function mergePart(directory, part) {
        if (Number(part.cid || 0) > 0 && Number(directory.cid || 0) === Number(part.cid || 0)) {
            return { ...directory, ...part };
        }
        return {
            bvid: directory.bvid,
            schemaVersion: directory.schemaVersion,
            updatedAt: directory.updatedAt,
            ...part,
            parts: directory.parts,
            subtitleVariants: directory.subtitleVariants
        };
    }

    function preserveSubtitle(cache, current) {
        const hasRows = (entry) => entry?.rawSubtitle?.length || entry?.processedSubtitle?.length;
        const cid = Number(current?.cid || 0);
        if (!(cid > 0) || !hasRows(current)) return cache;
        if (!cache) return current;
        if (!matchesPart(cache, current)) return cache;
        const older = Number(cache.updatedAt || 0) > 0 && Number(cache.updatedAt) < Number(current.updatedAt || 0);
        if (hasRows(cache) && !older) return cache;
        const next = { ...cache, updatedAt: Math.max(Number(cache.updatedAt || 0), Number(current.updatedAt || 0)) };
        for (const field of ["rawSubtitle", "processedSubtitle", "rawHash", "processedHash",
            "subtitleLanguage", "subtitleLanguageLabel", "subtitleSource", "subtitleUrl"]) {
            next[field] = current[field];
        }
        return next;
    }

    function projectSummaryFormat(part, format = "classic") {
        if (!part || part.summaryFormat === format) return part;
        const raw = part.summaryFormat
            ? part.parts?.[String(part.bvid).toLowerCase() + "::" + (part.cid || "single-pending")]
            : part;
        const source = format === "classic" ? raw : part.summaryVariants?.[format];
        return {
            ...part, summaryFormat: format,
            summary: source?.summary || "",
            summaryCacheSource: source?.summaryCacheSource || "",
            summaryDraft: source?.summaryDraft || null,
            summaryModel: source?.summaryModel || "",
            summaryUpdatedAt: source?.summaryUpdatedAt || 0,
            summaryUpvotes: source?.summaryUpvotes || 0,
            summaryDownvotes: source?.summaryDownvotes || 0
        };
    }

    function videoPrompt(prompt, tab, bvid = tab?.activeBvid, cid = tab?.activeCid) {
        const choice = tab?.summaryChoice;
        if (!choice || prompt?.mode === "custom" || choice.defaultFormat !== (prompt?.guided?.format || "classic")
            || choice.bvid !== String(bvid || "").toLowerCase() || choice.cid !== Number(cid || 0)) return prompt;
        return { ...prompt, guided: { ...prompt?.guided, format: choice.format } };
    }

    globalThis.BilitatoPartCache = { matchesPart, mergePart, preserveSubtitle, projectSummaryFormat, videoPrompt };
})();
