(function () {
    const params = new URLSearchParams(location.search);
    const options = globalThis.BilitatoMapClient.options({
        bvid: params.get("bvid"), tid: Number(params.get("tid")), cid: Number(params.get("cid")),
        tabId: Number(params.get("tabId")), theme: params.get("theme"), standalone: true, root: document.body
    });
    globalThis.BilitatoMindMap.open(options);
})();
