(() => {
  "use strict";

  // Runs in the page's world so YouTube's current watch data is available.
  function findTranscriptParams(root) {
    const pending = [root];
    const seen = new WeakSet();
    let visited = 0;
    while (pending.length && visited++ < 100000) {
      const node = pending.pop();
      if (!node || typeof node !== "object") continue;
      if (seen.has(node)) continue;
      seen.add(node);
      const params = node.getTranscriptEndpoint?.params;
      if (typeof params === "string" && params) return params;
      for (const child of Object.values(node)) {
        if (child && typeof child === "object") pending.push(child);
      }
    }
    return "";
  }

  document.addEventListener("ytopai-request-transcript-metadata", (event) => {
    let request;
    try { request = JSON.parse(event.detail); } catch { return; }
    if (!request || new URLSearchParams(location.search).get("v") !== request.videoId) return;
    try {
      const config = globalThis.ytcfg;
      if (typeof config?.get !== "function") return;
      const context = config.get("INNERTUBE_CONTEXT");
      const apiKey = config.get("INNERTUBE_API_KEY");
      if (!context || typeof apiKey !== "string") return;
      const watch = document.querySelector("ytd-watch-flexy");
      const roots = [
        document.querySelector("ytd-video-description-transcript-section-renderer")?.data,
        watch?.data,
        watch?.__data?.data
      ];
      const initialId = globalThis.ytInitialData?.currentVideoEndpoint?.watchEndpoint?.videoId ||
        globalThis.ytInitialPlayerResponse?.videoDetails?.videoId;
      if (initialId === request.videoId) roots.push(globalThis.ytInitialData);
      let params = "";
      for (const root of roots) {
        params = findTranscriptParams(root);
        if (params) break;
      }
      document.dispatchEvent(new CustomEvent("ytopai-transcript-metadata", {
        detail: JSON.stringify({ id: request.id, params, context, apiKey,
          clientName: config.get("INNERTUBE_CONTEXT_CLIENT_NAME"),
          clientVersion: config.get("INNERTUBE_CONTEXT_CLIENT_VERSION") })
      }));
    } catch {}
  });
})();
