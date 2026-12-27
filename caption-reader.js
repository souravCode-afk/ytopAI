(() => {
  "use strict";

  const MAX_ROWS = 30000;
  const MAX_TEXT = 4000000;
  const YOUTUBE_ORIGIN = globalThis.location?.origin === "https://m.youtube.com"
    ? "https://m.youtube.com" : "https://www.youtube.com";

  function parseTime(value) {
    const parts = String(value || "").replace(",", ".").split(":").map(Number);
    if (parts.length < 2 || parts.length > 3 || parts.some((part) => !Number.isFinite(part) || part < 0)) return NaN;
    if (parts[parts.length - 1] >= 60 || (parts.length === 3 && parts[1] >= 60)) return NaN;
    return parts.reduce((total, part) => total * 60 + part, 0);
  }

  function normalizeRows(rows, duration) {
    if (!Array.isArray(rows) || rows.length > MAX_ROWS) return [];
    const sorted = rows.map((row) => ({
      start: Number(row?.start),
      end: Number(row?.end),
      text: String(row?.text || "").replace(/\s+/g, " ").trim()
    })).filter((row) => Number.isFinite(row.start) && row.start >= 0 &&
      (!Number.isFinite(duration) || row.start < duration) && row.text && row.text !== "♪")
      .sort((a, b) => a.start - b.start);
    const unique = [];
    for (const row of sorted) {
      const last = unique[unique.length - 1];
      if (last && last.start === row.start) {
        if (last.text !== row.text) last.text += " " + row.text;
        continue;
      }
      unique.push(row);
    }
    return unique.map((row, id) => ({
      id,
      start: row.start,
      end: Number.isFinite(row.end) && row.end > row.start ? row.end :
        (unique[id + 1]?.start ?? (Number.isFinite(duration) ? duration : row.start)),
      text: row.text
    }));
  }

  function parseTrack(body, duration) {
    if (!body || body.length > MAX_TEXT) return [];
    try {
      const data = JSON.parse(body);
      if (Array.isArray(data.events)) {
        return normalizeRows(data.events.filter((event) => event.tStartMs != null).map((event) => ({
          start: Number(event.tStartMs) / 1000,
          end: event.dDurationMs ? (Number(event.tStartMs) + Number(event.dDurationMs)) / 1000 : NaN,
          text: (event.segs || []).map((part) => part.utf8 || "").join("")
        })), duration);
      }
    } catch {}
    if (typeof DOMParser === "undefined" || !/^\s*</.test(body)) return [];
    const xml = new DOMParser().parseFromString(body, "text/xml");
    if (xml.querySelector("parsererror")) return [];
    return normalizeRows([...xml.querySelectorAll("transcript > text, timedtext p")].map((node) => {
      const seconds = node.hasAttribute("start");
      const start = Number(node.getAttribute(seconds ? "start" : "t")) / (seconds ? 1 : 1000);
      const length = Number(node.getAttribute(seconds ? "dur" : "d")) / (seconds ? 1 : 1000);
      return { start, end: length > 0 ? start + length : NaN, text: node.textContent };
    }), duration);
  }

  function readRenderedTranscript(videoId, duration) {
    if (new URLSearchParams(location.search).get("v") !== videoId) return [];
    const rows = [];
    for (const segment of document.querySelectorAll("transcript-segment-view-model, yt-transcript-segment-view-model, ytd-transcript-segment-renderer")) {
      if (!segment.getClientRects().length ||
          segment.closest('[hidden], [aria-hidden="true"], [visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]')) continue;
      const timestamp = segment.querySelector(".ytwTranscriptSegmentViewModelTimestamp, .segment-timestamp, #segment-timestamp, #start-offset, time")?.textContent?.trim();
      const text = segment.querySelector(".segment-text, #segment-text, .ytwTranscriptSegmentViewModelText, [role='text']")?.textContent?.trim();
      if (timestamp && text) rows.push({ start: parseTime(timestamp), text });
      if (rows.length > MAX_ROWS) return [];
    }
    return normalizeRows(rows, duration);
  }

  function balancedObject(source, start) {
    let depth = 0, quoted = false, escaped = false;
    for (let i = start; i < source.length; i++) {
      const char = source[i];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
      } else if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) return source.slice(start, i + 1);
    }
    return null;
  }

  function findPlayer(source, videoId) {
    for (const marker of ["ytInitialPlayerResponse =", "ytInitialPlayerResponse=", '"ytInitialPlayerResponse":']) {
      let offset = 0;
      while (offset < source.length) {
        const index = source.indexOf(marker, offset);
        if (index < 0) break;
        const start = source.indexOf("{", index + marker.length);
        if (start < 0) break;
        const object = balancedObject(source, start);
        if (object) {
          try {
            const player = JSON.parse(object);
            if (player.videoDetails?.videoId === videoId) return player;
          } catch {}
        }
        offset = start + 1;
      }
    }
    return null;
  }

  function pagePlayer(videoId) {
    for (const script of document.scripts) {
      const source = script.textContent || "";
      if (!source.includes("ytInitialPlayerResponse")) continue;
      const player = findPlayer(source, videoId);
      if (player) return player;
    }
    return null;
  }

  async function readTimedCaptions(videoId, duration, getWatchSource) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return [];
    const seen = new Set();
    async function readTracks(player) {
      const tracks = player?.captions?.playerCaptionsTracklistRenderer?.captionTracks;
      if (!Array.isArray(tracks)) return [];
      const score = (track) => {
        const language = String(track.languageCode || "").toLowerCase();
        return (language === "en" || language.startsWith("en-") ? 100 : 0) + (track.kind === "asr" ? 0 : 10);
      };
      for (const track of [...tracks].sort((a, b) => score(b) - score).slice(0, 4)) {
        if (!track?.baseUrl) continue;
        try {
          const url = new URL(track.baseUrl, "https://www.youtube.com");
          if (url.protocol !== "https:" || url.hostname !== "www.youtube.com") continue;
          url.searchParams.set("fmt", "json3");
          if (seen.has(url.href)) continue;
          seen.add(url.href);
          const response = await fetch(url, { credentials: "same-origin", signal: AbortSignal.timeout(10000) });
          if (!response.ok) continue;
          const rows = parseTrack(await response.text(), duration);
          if (rows.length) return rows;
        } catch {}
      }
      return [];
    }
    let rows = await readTracks(pagePlayer(videoId));
    if (rows.length) return rows;
    try {
      rows = await readTracks(findPlayer(await getWatchSource(), videoId));
    } catch {}
    return rows;
  }

  async function readAvailableText(videoId, duration) {
    if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return { rows: [], source: "" };
    const openTranscript = readRenderedTranscript(videoId, duration);
    if (openTranscript.length) return { rows: openTranscript, source: "transcript" };
    let displayedTranscript = [];
    try {
      displayedTranscript = await openAndReadTranscript(videoId, duration);
    } catch {
      // YouTube's transcript controls can change while the page loads.
    }
    if (displayedTranscript.length) return { rows: displayedTranscript, source: "transcript" };
    const diagnostic = {};
    let pageMetadata = null;
    try { pageMetadata = await readPageMetadata(videoId); } catch {}
    if (pageMetadata) {
      const rows = await fetchTranscript(pageMetadata, duration, videoId, diagnostic);
      if (rows.length) return { rows, source: "transcript" };
    }
    let watchSource;
    const getWatchSource = () => watchSource ||= (async () => {
      try {
        const response = await fetch(YOUTUBE_ORIGIN + "/watch?v=" + videoId, {
          headers: { Accept: "text/html" }, credentials: "same-origin", signal: AbortSignal.timeout(15000)
        });
        return response.ok ? await response.text() : "";
      } catch { return ""; }
    })();
    const captions = await readTimedCaptions(videoId, duration, getWatchSource);
    if (captions.length) return { rows: captions, source: "captions" };
    const transcript = await readBackgroundTranscript(await getWatchSource(), duration, videoId, diagnostic);
    if (transcript.length) return { rows: transcript, source: "transcript" };
    const players = [pagePlayer(videoId), findPlayer(await getWatchSource(), videoId)].filter(Boolean);
    const publicVideo = !players.some((player) => player.videoDetails?.isPrivate === true ||
      player.microformat?.playerMicroformatRenderer?.isUnlisted === true) &&
      players.some((player) => player.microformat?.playerMicroformatRenderer?.isUnlisted === false ||
        player.microformat?.playerMicroformatRenderer?.privacyStatus === "public");
    return { rows: [], source: "", publicVideo,
      reason: diagnostic.reason || "YouTube did not provide readable transcript data." };
  }

  function visible(element) {
    return Boolean(element?.getClientRects().length &&
      !element.closest('[hidden], [aria-hidden="true"], [visibility="ENGAGEMENT_PANEL_VISIBILITY_HIDDEN"]'));
  }

  function findTranscriptButton() {
    const button = [...document.querySelectorAll(
      "ytd-video-description-transcript-section-renderer button, ytd-video-description-transcript-section-renderer tp-yt-paper-button"
    )].find(visible);
    if (button) return button;
    return [...document.querySelectorAll("button, tp-yt-paper-button")].find((element) => {
      if (!visible(element)) return false;
      const label = (element.getAttribute("aria-label") || element.getAttribute("title") || element.textContent || "").trim();
      return /^show transcript$/i.test(label);
    });
  }

  async function openAndReadTranscript(videoId, duration) {
    if (typeof document.querySelectorAll !== "function") return [];
    let expanded = false;
    let opened = false;
    const deadline = Date.now() + 12000;
    while (Date.now() < deadline && new URLSearchParams(location.search).get("v") === videoId) {
      const rows = readRenderedTranscript(videoId, duration);
      if (rows.length) return rows;
      if (!opened) {
        const button = findTranscriptButton();
        if (button) {
          button.click();
          opened = true;
        } else if (!expanded) {
          const expand = [...document.querySelectorAll(
            "#description-inline-expander #expand, ytd-text-inline-expander #expand"
          )].find(visible);
          if (expand) {
            expand.click();
            expanded = true;
          } else return [];
        }
      }
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    return [];
  }

  function readPageMetadata(videoId) {
    if (typeof document.addEventListener !== "function" || typeof CustomEvent === "undefined") return Promise.resolve(null);
    return new Promise((resolve) => {
      const id = Math.random().toString(36).slice(2);
      const finish = (value) => {
        clearTimeout(timer);
        document.removeEventListener("ytopai-transcript-metadata", receive);
        resolve(value);
      };
      const receive = (event) => {
        try {
          const data = JSON.parse(event.detail);
          if (data.id === id) finish(data);
        } catch {}
      };
      const timer = setTimeout(() => finish(null), 500);
      document.addEventListener("ytopai-transcript-metadata", receive);
      document.dispatchEvent(new CustomEvent("ytopai-request-transcript-metadata", {
        detail: JSON.stringify({ id, videoId })
      }));
    });
  }

  function assignedObjects(source, pattern) {
    const objects = [];
    for (const match of source.matchAll(pattern)) {
      const start = match.index + match[0].length;
      const json = balancedObject(source, start);
      if (!json) continue;
      try { objects.push(JSON.parse(json)); } catch {}
    }
    return objects;
  }

  function* walkObjects(root) {
    const pending = [root];
    let count = 0;
    while (pending.length && count++ < 200000) {
      const value = pending.pop();
      if (!value || typeof value !== "object") continue;
      yield value;
      const children = Object.values(value);
      for (let index = children.length - 1; index >= 0; index--) {
        if (children[index] && typeof children[index] === "object") pending.push(children[index]);
      }
    }
  }

  function transcriptText(value) {
    if (typeof value === "string") return value;
    return value?.simpleText || value?.content || (Array.isArray(value?.runs)
      ? value.runs.map((run) => run.text || "").join("") : "");
  }

  async function readBackgroundTranscript(source, duration, videoId, diagnostic) {
    if (!source || source.length > 20000000) return [];
    try {
      const data = assignedObjects(source, /\bytInitialData\s*=\s*(?=\{)/g);
      const config = Object.assign({}, ...assignedObjects(source, /\bytcfg\.set\s*\(\s*(?=\{)/g));
      if (!config.INNERTUBE_CONTEXT || !config.INNERTUBE_API_KEY) return [];
      let params;
      for (const object of data) {
        for (const node of walkObjects(object)) {
          if (typeof node.getTranscriptEndpoint?.params === "string") {
            params = node.getTranscriptEndpoint.params;
            break;
          }
        }
        if (params) break;
      }
      if (!params) {
        const match = source.match(/"getTranscriptEndpoint"\s*:\s*\{\s*"params"\s*:\s*("(?:\\.|[^"\\])*")/);
        if (match) params = JSON.parse(match[1]);
      }
      return await fetchTranscript({
        params, context: config.INNERTUBE_CONTEXT, apiKey: config.INNERTUBE_API_KEY,
        clientName: config.INNERTUBE_CONTEXT_CLIENT_NAME, clientVersion: config.INNERTUBE_CONTEXT_CLIENT_VERSION
      }, duration, videoId, diagnostic);
    } catch { return []; }
  }

  async function fetchTranscript(metadata, duration, videoId, diagnostic) {
    try {
      if (!metadata?.context || !metadata.apiKey) return [];
      const headers = { "Content-Type": "application/json" };
      if (metadata.clientName != null) headers["X-YouTube-Client-Name"] = String(metadata.clientName);
      if (metadata.clientVersion) headers["X-YouTube-Client-Version"] = String(metadata.clientVersion);
      const context = { ...metadata.context, client: { ...metadata.context.client,
        originalUrl: YOUTUBE_ORIGIN + "/watch?v=" + videoId } };
      let params = metadata.params;
      if (!params) {
        const next = await fetch(YOUTUBE_ORIGIN + "/youtubei/v1/next?key=" +
          encodeURIComponent(metadata.apiKey), {
          method: "POST", headers, credentials: "same-origin", signal: AbortSignal.timeout(15000),
          body: JSON.stringify({ context, videoId })
        });
        if (!next.ok) {
          diagnostic.reason = "YouTube’s video metadata request failed (HTTP " + next.status + ").";
          return [];
        }
        for (const node of walkObjects(await next.json())) {
          if (typeof node.getTranscriptEndpoint?.params === "string") {
            params = node.getTranscriptEndpoint.params;
            break;
          }
        }
        if (!params) {
          diagnostic.reason = "YouTube did not return a background transcript reference.";
          return [];
        }
      }
      const response = await fetch(YOUTUBE_ORIGIN + "/youtubei/v1/get_transcript?key=" +
        encodeURIComponent(metadata.apiKey), {
        method: "POST", headers,
        credentials: "same-origin", signal: AbortSignal.timeout(15000),
        body: JSON.stringify({ context, params })
      });
      if (!response.ok) {
        diagnostic.reason = "YouTube’s background transcript request failed (HTTP " + response.status + ").";
        return [];
      }
      const rows = [];
      for (const node of walkObjects(await response.json())) {
        const segment = node.transcriptSegmentRenderer || node.transcriptSegmentViewModel;
        if (!segment || segment.startMs == null) continue;
        rows.push({
          start: Number(segment.startMs) / 1000,
          end: segment.endMs != null ? Number(segment.endMs) / 1000 :
            segment.durationMs != null ? (Number(segment.startMs) + Number(segment.durationMs)) / 1000 : NaN,
          text: transcriptText(segment.snippet || segment.text)
        });
        if (rows.length > MAX_ROWS) return [];
      }
      const normalized = normalizeRows(rows, duration);
      if (!normalized.length) diagnostic.reason = "YouTube returned no readable transcript segments.";
      return normalized;
    } catch {
      diagnostic.reason = "The background transcript request could not be completed.";
      return [];
    }
  }

  globalThis.ytopAICaptionReader = { readAvailableText };
})();
