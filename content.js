(() => {
  "use strict";

  const PREFIX = "ytai-";

  let currentVideoId = "";
  let currentPlayer = null;
  let currentVideo = null;
  let chapters = [];
  let sponsorSegments = [];
  let sponsorLookupVideoId = "";
  let sponsorLookupRequestId = 0;
  let duration = 0;
  let panel = null;
  let chapterList = null;
  let indicator = null;
  let timeline = null;
  let scheduled = false;
  let setupNotBefore = 0;
  let generationStatus = "idle";
  let generationRequestId = 0;
  let panelOpen = false;
  let autoGenerateChapters = false;
  let autoGeneratePreferenceLoaded = false;
  let observer = null;

  const AUTO_GENERATE_STORAGE_KEY = "ytai_auto_generate_chapters";

  function videoIdFromLocation() {
    if (location.pathname !== "/watch") return "";
    return new URLSearchParams(location.search).get("v") || "";
  }

  function formatTime(seconds) {
    const value = Math.max(0, Math.floor(Number(seconds) || 0));
    const hours = Math.floor(value / 3600);
    const minutes = Math.floor((value % 3600) / 60);
    const remainder = value % 60;
    if (hours) return `${hours}:${String(minutes).padStart(2, "0")}:${String(remainder).padStart(2, "0")}`;
    return `${minutes}:${String(remainder).padStart(2, "0")}`;
  }

  function findNativeChapters(player) {
    if (!player) return false;

    const title = player.querySelector(".ytp-chapter-title-content");
    if (title && title.textContent.trim() && title.getClientRects().length) return true;

    const nativeSegments = player.querySelectorAll(".ytp-chapter-segment");
    if (nativeSegments.length > 1) return true;

    const description = document.querySelector(
      "#description-inline-expander, #description-inner, ytd-text-inline-expander#description-inline-expander"
    );
    if (!description) return false;

    const textTimes = [...description.textContent.matchAll(/^\s*((?:\d{1,2}:)?\d{1,2}:\d{2})\s+\S.+$/gm)]
      .map((match) => parseTimestamp(match[1]))
      .filter((time) => Number.isFinite(time));
    const linkTimes = [...description.querySelectorAll('a[href*="t="]')]
      .map((anchor) => {
        try {
          const value = new URL(anchor.href, location.origin).searchParams.get("t");
          return parseTimestamp(value || "");
        } catch {
          return NaN;
        }
      })
      .filter((time) => Number.isFinite(time));
    const timestampLines = textTimes.length >= 3 ? textTimes : [...new Set(linkTimes)].sort((a, b) => a - b);

    return timestampLines.length >= 3 && timestampLines[0] === 0 && timestampLines.every((time, index) => (
      index === 0 || time - timestampLines[index - 1] >= 10
    ));
  }

  function parseTimestamp(value) {
    if (/^\d+(?:\.\d+)?$/.test(value)) return Number(value);
    const youtubeTime = value.match(/^(?:(\d+)h)?(?:(\d+)m)?(?:(\d+(?:\.\d+)?)s)?$/);
    if (youtubeTime && youtubeTime[0]) {
      return Number(youtubeTime[1] || 0) * 3600 + Number(youtubeTime[2] || 0) * 60 + Number(youtubeTime[3] || 0);
    }
    const parts = value.split(":").map(Number);
    if (parts.some((part) => !Number.isFinite(part))) return NaN;
    if (parts.length === 2) return parts[0] * 60 + parts[1];
    if (parts.length === 3) return parts[0] * 3600 + parts[1] * 60 + parts[2];
    return NaN;
  }

  function normalizeGeneratedChapters(input, videoDuration) {
    if (!Array.isArray(input) || input.length < 1 || input.length > 100) {
      throw new Error("The provider returned an invalid chapter count.");
    }

    const normalized = input.map((chapter) => ({
      startTime: Number(chapter.startTime),
      title: String(chapter.title || "").trim().slice(0, 90),
      kind: "chapter"
    })).filter((chapter) => (
      Number.isFinite(chapter.startTime) &&
      chapter.startTime >= 0 &&
      chapter.startTime < videoDuration &&
      chapter.title.length > 0
    )).sort((a, b) => a.startTime - b.startTime);

    const spaced = [];
    for (const chapter of normalized) {
      if (!spaced.length) {
        spaced.push(chapter);
        continue;
      }
      const previous = spaced[spaced.length - 1];
      if (chapter.startTime > previous.startTime) spaced.push(chapter);
    }

    if (spaced.length < 1) {
      throw new Error("The provider returned no usable chapter boundaries.");
    }

    return spaced.map((chapter, index) => ({
      ...chapter,
      endTime: spaced[index + 1]?.startTime ?? videoDuration
    }));
  }

  function normalizeSponsorSegments(input, videoDuration) {
    if (!Array.isArray(input)) return [];
    const valid = input.map((segment) => ({
      startTime: Math.floor(Number(segment.startTime)),
      endTime: Math.floor(Number(segment.endTime))
    })).filter((segment) => (
      Number.isInteger(segment.startTime) &&
      Number.isInteger(segment.endTime) &&
      segment.startTime >= 0 &&
      segment.endTime <= videoDuration &&
      segment.endTime - segment.startTime >= 5
    )).sort((a, b) => a.startTime - b.startTime);

    const merged = [];
    for (const segment of valid) {
      const previous = merged[merged.length - 1];
      if (previous && segment.startTime < previous.endTime) {
        previous.endTime = Math.max(previous.endTime, segment.endTime);
      } else {
        merged.push(segment);
      }
    }
    return merged;
  }

  async function requestSponsorSegments(videoId, videoDuration) {
    if (!videoId || sponsorLookupVideoId === videoId) return;
    sponsorLookupVideoId = videoId;
    const requestId = ++sponsorLookupRequestId;

    try {
      if (!globalThis.chrome?.runtime?.sendMessage) return;
      const response = await chrome.runtime.sendMessage({
        type: "YT_AI_GET_SPONSOR_SEGMENTS",
        videoId
      });
      if (requestId !== sponsorLookupRequestId || currentVideoId !== videoId || !response?.ok) return;

      sponsorSegments = normalizeSponsorSegments(
        [...sponsorSegments, ...(Array.isArray(response.segments) ? response.segments : [])],
        videoDuration
      );
      renderChapterRows();
      ensureTimeline();
      skipSponsorIfNeeded();
    } catch {
    }
  }

  function seekPastSponsor(endTime) {
    if (!currentVideo || !Number.isFinite(endTime)) return;
    const videoDuration = Number(currentVideo.duration) || duration;
    const target = Math.min(videoDuration, endTime + 0.2);
    if (target > currentVideo.currentTime) currentVideo.currentTime = target;
  }

  function skipSponsorIfNeeded() {
    if (!currentVideo || currentVideo.paused || currentVideo.seeking) return;
    const time = currentVideo.currentTime;
    const sponsorSegment = sponsorSegments.find((segment) => time >= segment.startTime && time < segment.endTime);
    if (sponsorSegment) {
      seekPastSponsor(sponsorSegment.endTime);
      return;
    }
  }

  function isSponsorChapter(chapter) {
    if (/\b(sponsor(?:ed|ship)?|paid promotion|paid partnership|advertisement|ad break|ad read)\b/i.test(chapter.title)) {
      return true;
    }
    return sponsorSegments.some((segment) => (
      chapter.startTime >= segment.startTime && chapter.startTime < segment.endTime
    ));
  }

  function activeChapterIndex(time = currentVideo?.currentTime || 0) {
    let index = -1;
    for (let i = 0; i < chapters.length; i += 1) {
      if (time < chapters[i].startTime) break;
      if (!isSponsorChapter(chapters[i])) index = i;
    }
    if (index < 0) index = chapters.findIndex((chapter) => !isSponsorChapter(chapter));
    return index;
  }

  function activeChapter(time) {
    return chapters[activeChapterIndex(time)];
  }

  function makeElement(tag, className, text) {
    const element = document.createElement(tag);
    element.className = className;
    if (text !== undefined) element.textContent = text;
    return element;
  }

  function createPanel(videoId) {
    const root = makeElement("section", `${PREFIX}panel`);
    root.hidden = true;
    root.setAttribute("aria-label", "Chapters");

    const header = makeElement("div", `${PREFIX}panel-header`);
    header.appendChild(makeElement("h2", `${PREFIX}panel-title`, "Chapters"));
    const close = makeElement("button", `${PREFIX}close`, "×");
    close.type = "button";
    close.setAttribute("aria-label", "Close chapters");
    close.addEventListener("click", () => setPanelOpen(false));
    header.appendChild(close);
    root.appendChild(header);

    chapterList = makeElement("div", `${PREFIX}chapter-list`);
    chapterList.setAttribute("role", "list");
    root.appendChild(chapterList);

    root.dataset.videoId = videoId;
    return root;
  }

  function ensureGeneratedPanel(videoId, player, video, videoDuration) {
    const needsPanel = !panel || panel.dataset.videoId !== videoId;
    if (needsPanel) {
      removeInjectedUI();
      currentPlayer = player;
      currentVideo = video;
      currentVideoId = videoId;
      duration = videoDuration;
      chapters = [];
      panel = createPanel(videoId);
      panelOpen = false;
    }

    ensureIndicator();
    ensureTimeline();
    updateActiveState();
    placePanel();
    return needsPanel;
  }

  function renderChapterRows() {
    if (!chapterList || !currentVideoId) return;
    chapterList.replaceChildren();
    const thumbnail = `https://i.ytimg.com/vi/${encodeURIComponent(currentVideoId)}/mqdefault.jpg`;

    chapters.forEach((chapter, index) => {
      if (isSponsorChapter(chapter)) return;
      const row = makeElement("button", `${PREFIX}chapter-row`);
      row.type = "button";
      row.dataset.index = String(index);
      row.dataset.kind = chapter.kind;
      row.setAttribute("role", "listitem");
      row.setAttribute("aria-label", `${formatTime(chapter.startTime)} ${chapter.title}`);
      row.addEventListener("click", () => {
        if (!currentVideo) return;
        currentVideo.currentTime = chapter.startTime;
        updateActiveState();
      });

      const image = document.createElement("img");
      image.className = `${PREFIX}thumbnail`;
      image.src = thumbnail;
      image.alt = "";
      image.loading = "lazy";
      row.appendChild(image);

      const copy = makeElement("span", `${PREFIX}chapter-copy`);
      copy.appendChild(makeElement("span", `${PREFIX}chapter-title`, chapter.title));
      copy.appendChild(makeElement("span", `${PREFIX}timestamp`, formatTime(chapter.startTime)));
      row.appendChild(copy);
      chapterList.appendChild(row);
    });
    updateActiveState();
  }

  function ensureIndicator() {
    if (!currentPlayer) return;
    const leftControls = currentPlayer.querySelector(".ytp-left-controls");
    if (!leftControls) return;
    if (indicator?.isConnected && indicator.parentElement === leftControls) return;
    indicator?.remove();

    indicator = makeElement("button", `${PREFIX}chapter-indicator`);
    indicator.type = "button";
    indicator.setAttribute("aria-label", "Open chapter navigation");
    indicator.appendChild(makeElement("span", `${PREFIX}indicator-title`));
    indicator.appendChild(makeElement("span", `${PREFIX}indicator-chevron`, "›"));
    indicator.addEventListener("click", (event) => {
      event.preventDefault();
      event.stopPropagation();
      setPanelOpen(!panelOpen);
    });

    const timeDisplay = leftControls.querySelector(".ytp-time-display");
    if (timeDisplay?.parentElement === leftControls) timeDisplay.after(indicator);
    else leftControls.appendChild(indicator);
  }

  function updateIndicator() {
    if (!indicator) return;
    const chapter = activeChapter();
    const text = indicator.querySelector(`.${PREFIX}indicator-title`);
    const fallback = generationStatus === "loading"
      ? "Generating chapters…"
      : generationStatus === "error" ? "Chapters unavailable" : "Chapters";
    const title = chapter?.title || fallback;
    if (text && text.textContent !== title) text.textContent = title;
    indicator.setAttribute("aria-label", chapter ? `Current chapter: ${chapter.title}. Open chapters` : "Open chapter navigation");
  }

  function ensureTimeline() {
    if (!currentPlayer) return;
    const timelineDuration = Number(currentVideo?.duration) || duration;
    if ((!chapters.length && !sponsorSegments.length) || !Number.isFinite(timelineDuration) || timelineDuration <= 0) {
      timeline?.remove();
      timeline = null;
      return;
    }
    const progressBar = currentPlayer.querySelector(".ytp-progress-bar");
    if (!progressBar) return;
    if (getComputedStyle(progressBar).position === "static") progressBar.style.position = "relative";

    if (timeline?.isConnected && timeline.parentElement !== progressBar) timeline.remove();
    if (!timeline || !timeline.isConnected) {
      timeline = makeElement("div", `${PREFIX}timeline`);
      timeline.setAttribute("aria-hidden", "true");
      progressBar.appendChild(timeline);
    }

    const signature = `${timelineDuration}|${chapters.filter((chapter) => !isSponsorChapter(chapter)).map((chapter) => `${chapter.startTime}:${chapter.endTime}:${chapter.kind}`).join(",")}|${sponsorSegments.map((segment) => `${segment.startTime}:${segment.endTime}`).join(",")}`;
    if (timeline.dataset.signature === signature) return;
    timeline.replaceChildren();
    chapters.filter((chapter) => !isSponsorChapter(chapter)).forEach((chapter) => {
      const segment = makeElement("span", `${PREFIX}segment`);
      segment.dataset.kind = chapter.kind || "chapter";
      segment.style.left = `${(chapter.startTime / timelineDuration) * 100}%`;
      segment.style.width = `${((chapter.endTime - chapter.startTime) / timelineDuration) * 100}%`;
      timeline.appendChild(segment);
    });
    sponsorSegments.forEach((sponsor) => {
      const segment = makeElement("span", `${PREFIX}segment`);
      segment.dataset.kind = "sponsor";
      segment.style.left = `${(sponsor.startTime / timelineDuration) * 100}%`;
      segment.style.width = `${((sponsor.endTime - sponsor.startTime) / timelineDuration) * 100}%`;
      timeline.appendChild(segment);
    });
    timeline.dataset.signature = signature;
  }

  function updateActiveState() {
    if (!chapters.length) {
      updateIndicator();
      return;
    }
    const index = activeChapterIndex();
    if (chapterList) {
      chapterList.querySelectorAll(`.${PREFIX}chapter-row`).forEach((row) => {
        const selected = Number(row.dataset.index) === index;
        row.classList.toggle("is-active", selected);
        row.setAttribute("aria-current", selected ? "true" : "false");
      });
    }
    updateIndicator();
  }

  function isFullscreen() {
    if (!currentPlayer) return false;
    return currentPlayer.classList.contains("ytp-fullscreen") || Boolean(
      document.fullscreenElement && currentPlayer.contains(document.fullscreenElement)
    );
  }

  function panelMountPoint() {
    if (isFullscreen()) return currentPlayer;
    return document.querySelector("#secondary-inner") || document.querySelector("#secondary") || currentPlayer;
  }

  function placePanel() {
    if (!panel) return;
    const fullscreen = isFullscreen();
    panel.classList.toggle(`${PREFIX}fullscreen-panel`, fullscreen);
    const mount = panelMountPoint();
    if (panel.parentElement !== mount) {
      if (fullscreen || mount === currentPlayer) mount.appendChild(panel);
      else mount.insertBefore(panel, mount.firstChild);
    }
  }

  function setPanelOpen(open) {
    panelOpen = Boolean(open);
    if (!panel) return;
    placePanel();
    panel.hidden = !panelOpen;
  }

  function handleTimelineHover(event) {
    if (!chapters.length || !currentPlayer) return;
    const progress = event.target.closest?.(".ytp-progress-bar");
    if (!progress || !currentPlayer.contains(progress)) return;
    const rect = progress.getBoundingClientRect();
    if (!rect.width) return;
    const ratio = Math.min(1, Math.max(0, (event.clientX - rect.left) / rect.width));
    const time = ratio * duration;
    const chapter = activeChapter(time);
    if (!chapter) return;

    requestAnimationFrame(() => {
      const tooltipText = currentPlayer?.querySelector(".ytp-tooltip-text");
      const tooltip = `${formatTime(time)}  ${chapter.title}`;
      if (tooltipText && tooltipText.getClientRects().length && tooltipText.textContent !== tooltip) {
        tooltipText.textContent = tooltip;
      }
    });
  }

  function removeInjectedUI() {
    panel?.remove();
    indicator?.remove();
    timeline?.remove();
    panel = null;
    chapterList = null;
    indicator = null;
    timeline = null;
    chapters = [];
    panelOpen = false;
    generationStatus = "idle";
    generationRequestId += 1;
  }

  function renderGenerationStatus(message, canRetry = false) {
    if (!chapterList) return;
    chapterList.replaceChildren();
    const status = makeElement("div", `${PREFIX}status`, message);
    chapterList.appendChild(status);
    if (canRetry) {
      const retry = makeElement("button", `${PREFIX}retry`, "Try again");
      retry.type = "button";
      retry.addEventListener("click", () => requestChapters(currentVideoId, duration));
      chapterList.appendChild(retry);
    }
    updateIndicator();
  }

  async function requestChapters(videoId, videoDuration) {
    if (!panel || !videoId || generationStatus === "loading") return;
    const requestId = ++generationRequestId;
    generationStatus = "loading";
    renderGenerationStatus("Generating chapters from this video…");

    try {
      if (!globalThis.chrome?.runtime?.sendMessage) throw new Error("Extension messaging is unavailable.");
      const textResult = await globalThis.ytopAICaptionReader.readAvailableText(videoId, videoDuration);
      if (requestId !== generationRequestId || currentVideoId !== videoId || videoIdFromLocation() !== videoId) return;
      if (!textResult.rows.length && textResult.publicVideo) {
        renderGenerationStatus("Requesting chapters from Gemini using the public video URL…");
      }
      const response = await chrome.runtime.sendMessage({
        type: "YT_AI_GENERATE_CHAPTERS",
        videoId,
        duration: videoDuration,
        providedCaptions: textResult.rows,
        captionSource: textResult.source,
        publicVideo: textResult.publicVideo === true
      });
      if (requestId !== generationRequestId || currentVideoId !== videoId) return;
      if (response?.code === "CAPTIONS_UNAVAILABLE") {
        generationStatus = "error";
        renderGenerationStatus(textResult.reason || "YouTube’s captions or transcript could not be read for this video.", true);
        return;
      }
      if (!response?.ok) throw new Error(response?.error || "Chapter generation failed.");

      chapters = normalizeGeneratedChapters(response.chapters, videoDuration);
      generationStatus = "ready";
      renderChapterRows();
      ensureTimeline();
      updateActiveState();
    } catch (error) {
      if (requestId !== generationRequestId || currentVideoId !== videoId) return;
      generationStatus = "error";
      const detail = error instanceof Error && error.message ? ` ${error.message}` : "";
      renderGenerationStatus(`Could not generate chapters.${detail}`, true);
    }
  }

  function startManualChapterGeneration() {
    const videoId = videoIdFromLocation();
    const player = document.querySelector("#movie_player");
    const video = player?.querySelector("video");
    const videoDuration = Number(video?.duration);
    if (!videoId || !player || !video || !Number.isFinite(videoDuration) || videoDuration < 30) {
      return { ok: false, error: "Open a YouTube video first." };
    }
    if (findNativeChapters(player)) {
      return { ok: false, error: "This video already has chapters." };
    }

    if (currentVideoId && currentVideoId !== videoId) resetForNavigation();
    currentPlayer = player;
    currentVideo = video;
    currentVideoId = videoId;
    duration = videoDuration;
    requestSponsorSegments(videoId, videoDuration);

    const created = ensureGeneratedPanel(videoId, player, video, videoDuration);
    setPanelOpen(true);
    if (created || generationStatus === "idle" || generationStatus === "error") {
      requestChapters(videoId, videoDuration);
    }
    return { ok: true };
  }

  function configureVideo(videoId, player, video) {
    currentPlayer = player;
    currentVideo = video;
    const nextDuration = Number.isFinite(video.duration) ? video.duration : 0;
    if (!nextDuration) return;
    duration = nextDuration;
    requestSponsorSegments(videoId, nextDuration);

    if (findNativeChapters(player)) {
      if (panel || indicator) removeInjectedUI();
      ensureTimeline();
      return;
    }

    if (!autoGeneratePreferenceLoaded) return;
    if (!autoGenerateChapters && !panel) {
      ensureTimeline();
      return;
    }

    if (!panel && Date.now() < setupNotBefore) {
      setTimeout(scheduleRefresh, setupNotBefore - Date.now());
      return;
    }

    const created = ensureGeneratedPanel(videoId, player, video, nextDuration);
    if (created) requestChapters(videoId, nextDuration);
  }

  function loadAutoGeneratePreference() {
    if (!globalThis.chrome?.storage?.local) {
      autoGeneratePreferenceLoaded = true;
      scheduleRefresh();
      return;
    }
    chrome.storage.local.get(AUTO_GENERATE_STORAGE_KEY).then((settings) => {
      autoGenerateChapters = settings[AUTO_GENERATE_STORAGE_KEY] === true;
      autoGeneratePreferenceLoaded = true;
      scheduleRefresh();
    }).catch(() => {
      autoGeneratePreferenceLoaded = true;
      scheduleRefresh();
    });
  }

  function attachExtensionMessages() {
    if (!globalThis.chrome?.runtime?.onMessage) return;
    chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
      if (sender.id !== chrome.runtime.id || message?.type !== "YT_AI_GENERATE_CURRENT_VIDEO") return false;
      sendResponse(startManualChapterGeneration());
      return false;
    });

    chrome.storage.onChanged.addListener((changes, areaName) => {
      if (areaName !== "local" || !changes[AUTO_GENERATE_STORAGE_KEY]) return;
      autoGenerateChapters = changes[AUTO_GENERATE_STORAGE_KEY].newValue === true;
      autoGeneratePreferenceLoaded = true;
      scheduleRefresh();
    });
  }

  function resetForNavigation() {
    removeInjectedUI();
    currentVideoId = "";
    currentPlayer = null;
    currentVideo = null;
    duration = 0;
    sponsorSegments = [];
    sponsorLookupVideoId = "";
    sponsorLookupRequestId += 1;
    setupNotBefore = 0;
  }

  function refresh() {
    scheduled = false;
    const videoId = videoIdFromLocation();
    if (!videoId) {
      if (currentVideoId) resetForNavigation();
      return;
    }

    if (currentVideoId && currentVideoId !== videoId) resetForNavigation();
    const player = document.querySelector("#movie_player");
    const video = player?.querySelector("video");
    if (!player || !video) return;
    if (!currentVideoId) setupNotBefore = Date.now() + 1200;
    currentVideoId = videoId;
    configureVideo(videoId, player, video);
  }

  function scheduleRefresh() {
    if (scheduled) return;
    scheduled = true;
    setTimeout(refresh, 180);
  }

  function attachListeners() {
    document.addEventListener("timeupdate", (event) => {
      if (event.target === currentVideo) {
        skipSponsorIfNeeded();
        updateActiveState();
      }
    }, true);
    document.addEventListener("loadedmetadata", (event) => {
      if (event.target === currentVideo) scheduleRefresh();
    }, true);
    document.addEventListener("seeked", (event) => {
      if (event.target === currentVideo) {
        skipSponsorIfNeeded();
        updateActiveState();
      }
    }, true);
    document.addEventListener("play", (event) => {
      if (event.target === currentVideo) skipSponsorIfNeeded();
    }, true);
    document.addEventListener("pointermove", handleTimelineHover, true);
    document.addEventListener("fullscreenchange", () => {
      placePanel();
      scheduleRefresh();
    });
    document.addEventListener("webkitfullscreenchange", () => {
      placePanel();
      scheduleRefresh();
    });
    document.addEventListener("yt-navigate-finish", scheduleRefresh);
    window.addEventListener("popstate", scheduleRefresh);
    window.addEventListener("resize", () => {
      ensureTimeline();
      placePanel();
    });

    observer = new MutationObserver(scheduleRefresh);
    observer.observe(document.documentElement, { childList: true, subtree: true });
  }

  attachExtensionMessages();
  attachListeners();
  loadAutoGeneratePreference();
  scheduleRefresh();
})();
