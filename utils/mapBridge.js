chrome.runtime.onMessage.addListener((message, sender, reply) => {
    if (message?.action !== "MAP_BRIDGE") return false;
    const { bvid, cid, tid, theme } = message;
    const fromMap = sender.url?.startsWith(chrome.runtime.getURL("content/map.html") + "?");
    const tabId = fromMap ? Number(new URL(sender.url).searchParams.get("tabId")) : sender.tab?.id || message.tabId;
    Promise.resolve().then(async () => {
        if (!Number.isInteger(tabId) || tabId <= 0 || !/^BV[\w]+$/i.test(bvid)) throw new Error("请先打开视频");
        if (message.op === "open" && !fromMap) {
            const url = new URL(chrome.runtime.getURL("content/map.html"));
            url.search = new URLSearchParams({ tabId, bvid, cid, tid, theme });
            await chrome.tabs.create({ url: url.href });
            return;
        }
        if (message.op !== "seek" || !fromMap) throw new Error("不支持的导图操作");
        const result = await chrome.tabs.sendMessage(tabId, {
            action: "SIDE_PANEL_CONTENT_ACTION", command: "map-seek", bvid, cid, tid, ref: message.ref
        }).catch(() => null);
        if (!result?.ok) throw new Error(result?.error || "原视频已关闭，请重新打开视频");
        const tab = await chrome.tabs.update(tabId, { active: true });
        if (chrome.windows) await chrome.windows.update(tab.windowId, { focused: true });
    }).then(() => reply({ ok: true }), error => reply({ ok: false, error: error.message }));
    return true;
});
