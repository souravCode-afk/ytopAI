importScripts("chapter-generator.js");

const CACHE_PREFIX = "ytai_chapters_captions_v18_";
const SPONSORBLOCK_API = "https://sponsor.ajay.app/api/skipSegments";
const SPONSOR_CACHE_PREFIX = "ytai_sponsorblock_v1_";
const PROVIDER_SETTINGS_KEYS = [
  "ytai_api_provider",
  "ytai_api_key",
  "ytai_api_model",
  "ytai_api_model_gemini",
  "ytai_api_model_openai",
  "ytai_api_model_anthropic",
  "ytai_api_key_gemini",
  "ytai_api_key_openai",
  "ytai_api_key_anthropic",
  "ytai_use_own_gemini_key",
  "ytai_gemini_api_key"
];
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const CHAPTER_CACHE_ALARM = "ytai_expire_chapter_cache";
const SPONSOR_CACHE_TTL_MS = 12 * 60 * 60 * 1000;
const DEFAULT_GEMINI_MODEL = "gemini-3.5-flash-lite";
const PREVIOUS_DEFAULT_GEMINI_MODEL = "gemini-3.8-flash";
let chapterCacheCleanup = Promise.resolve();

function queueChapterCacheCleanup() {
  chapterCacheCleanup = chapterCacheCleanup.then(async () => {
    const stored = await chrome.storage.local.get(null);
    const now = Date.now();
    const expired = [];
    let nextExpiry = Infinity;
    for (const [key, value] of Object.entries(stored)) {
      if (!key.startsWith("ytai_chapters_")) continue;
      const expiresAt = Number(value?.savedAt) + CACHE_TTL_MS;
      if (!Number.isFinite(expiresAt) || expiresAt <= now) expired.push(key);
      else nextExpiry = Math.min(nextExpiry, expiresAt);
    }
    if (expired.length) await chrome.storage.local.remove(expired);
    if (Number.isFinite(nextExpiry)) {
      await chrome.alarms.create(CHAPTER_CACHE_ALARM, { when: Math.max(nextExpiry, Date.now() + 1000) });
    } else {
      await chrome.alarms.clear(CHAPTER_CACHE_ALARM);
    }
  }).catch(() => {});
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name === CHAPTER_CACHE_ALARM) queueChapterCacheCleanup();
});
chrome.runtime.onStartup.addListener(queueChapterCacheCleanup);
queueChapterCacheCleanup();

chrome.runtime.onInstalled.addListener(() => {
  migrateGeminiModelPreference().catch(() => {});
  queueChapterCacheCleanup();
});

async function migrateGeminiModelPreference() {
  const settings = await chrome.storage.local.get([
    "ytai_api_provider",
    "ytai_api_model",
    "ytai_api_model_gemini"
  ]);
  const updates = {};
  if (settings.ytai_api_model_gemini === PREVIOUS_DEFAULT_GEMINI_MODEL) {
    updates.ytai_api_model_gemini = DEFAULT_GEMINI_MODEL;
  }
  if (
    settings.ytai_api_provider === "gemini" &&
    settings.ytai_api_model === PREVIOUS_DEFAULT_GEMINI_MODEL
  ) {
    updates.ytai_api_model = DEFAULT_GEMINI_MODEL;
  }
  if (Object.keys(updates).length) await chrome.storage.local.set(updates);
}

chrome.runtime.onMessage.addListener((message, sender, sendResponse) => {
  if (sender.id !== chrome.runtime.id) return false;

  if (message?.type === "YT_AI_GET_SPONSOR_SEGMENTS") {
    getSponsorBlockSegments(message.videoId)
      .then((segments) => sendResponse({ ok: true, segments }))
      .catch(() => sendResponse({ ok: true, segments: [] }));
    return true;
  }

  if (message?.type !== "YT_AI_GENERATE_CHAPTERS") return false;

  generateOrLoadCached(message)
    .then((result) => sendResponse(result))
    .catch(() => sendResponse({ ok: false, error: "Chapter generation failed." }));
  return true;
});

async function generateOrLoadCached(message) {
  const videoId = String(message.videoId || "");
  const duration = Number(message.duration);
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId) || !Number.isFinite(duration) || duration < 30) {
    return { ok: false, error: "Invalid video information." };
  }

  const useVideoFallback = !Array.isArray(message.providedCaptions) || !message.providedCaptions.length;
  if (useVideoFallback && message.publicVideo !== true) {
    return { ok: false, error: "Video fallback requires a confirmed public YouTube video." };
  }
  const settings = await chrome.storage.local.get(PROVIDER_SETTINGS_KEYS);
  const provider = useVideoFallback ? "gemini" : ["gemini", "openai", "anthropic"].includes(settings.ytai_api_provider)
    ? settings.ytai_api_provider
    : "gemini";
  const legacyKey = settings.ytai_use_own_gemini_key === true
    ? String(settings.ytai_gemini_api_key || "").trim()
    : "";
  const apiKey = String(
    settings[`ytai_api_key_${provider}`] ||
    (settings.ytai_api_provider === provider ? settings.ytai_api_key : "") ||
    (provider === "gemini" ? legacyKey : "") ||
    ""
  ).trim();
  let model = String(
    settings[`ytai_api_model_${provider}`] ||
    (settings.ytai_api_provider === provider ? settings.ytai_api_model : "") ||
    (provider === "gemini" ? DEFAULT_GEMINI_MODEL : "")
  ).trim();
  if (provider === "gemini" && model === PREVIOUS_DEFAULT_GEMINI_MODEL) {
    model = DEFAULT_GEMINI_MODEL;
  }
  if (useVideoFallback) model = DEFAULT_GEMINI_MODEL;
  if (provider === "openai") {
    model = ({ "gpt-6-luna": "gpt-5.6-luna", "gpt-6.2-sol": "gpt-6.1-sol", "gpt-6.3-astra": "gpt-6.2-astra" })[model] || model;
  }
  if (!apiKey) {
    return { ok: false, error: useVideoFallback ? "Add a Gemini API key for video fallback." : "Add your API key" };
  }

  const source = useVideoFallback ? "youtube_video_gemini" : "youtube_captions";
  const keyScope = await createKeyScope(JSON.stringify({ provider, apiKey, model, source }));
  const cacheKey = `${CACHE_PREFIX}${keyScope}_${videoId}`;
  const saved = await chrome.storage.local.get(cacheKey);
  const cached = saved[cacheKey];
  if (cached && Date.now() - cached.savedAt < CACHE_TTL_MS && Array.isArray(cached.chapters)) {
    return {
      ok: true,
      chapters: cached.chapters,
      cached: true
    };
  }

  let result;
  try {
    result = useVideoFallback ? await globalThis.ytopAIChapterGenerator.generateFromVideo({
      videoId, duration, model, apiKey
    }) : await globalThis.ytopAIChapterGenerator.generate({
      duration,
      provider,
      model,
      apiKey,
      providedCaptions: message.providedCaptions
    });
  } catch (error) {
    const detail = error instanceof Error && error.message
      ? error.message.split(apiKey).join("[redacted]")
      : "Provider request failed. Try again later.";
    return { ok: false, error: shortenChapterError(detail), code: error?.code };
  }
  if (!Array.isArray(result.chapters)) {
    return { ok: false, error: "The AI provider returned an invalid chapter list." };
  }
  await chrome.storage.local.set({
    [cacheKey]: { chapters: result.chapters, savedAt: Date.now() }
  });
  queueChapterCacheCleanup();
  return { ok: true, chapters: result.chapters, cached: false };
}

function shortenChapterError(detail) {
  const status = Number(detail.match(/\bHTTP\s+(\d{3})\b/i)?.[1]);
  if ([500, 502, 503, 504].includes(status)) return "Service is busy. Try again later.";
  if (status === 429) return "Rate limit reached. Try again later.";
  if (status === 401 || status === 403) return "Check your API key and access.";
  if (status === 404) return "Selected model is unavailable. Check your settings.";
  if (status === 400) return `Request rejected. ${detail.slice(0, 350)}`;
  if (status) return "Provider request failed. Try again later.";
  return detail;
}

async function createKeyScope(apiKey) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(apiKey));
  return [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 16);
}

async function getSponsorBlockSegments(rawVideoId) {
  const videoId = String(rawVideoId || "");
  if (!/^[A-Za-z0-9_-]{11}$/.test(videoId)) return [];

  const cacheKey = `${SPONSOR_CACHE_PREFIX}${videoId}`;
  const saved = await chrome.storage.local.get(cacheKey);
  const cached = saved[cacheKey];
  if (cached && Date.now() - cached.savedAt < SPONSOR_CACHE_TTL_MS && Array.isArray(cached.segments)) {
    return cached.segments;
  }

  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(videoId));
  const hashPrefix = [...new Uint8Array(digest)]
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("")
    .slice(0, 4);
  const categories = encodeURIComponent(JSON.stringify(["sponsor"]));
  let response;
  try {
    response = await fetch(`${SPONSORBLOCK_API}/${hashPrefix}?categories=${categories}`, {
      headers: { Accept: "application/json" },
      signal: AbortSignal.timeout(12000)
    });
  } catch (error) {
    if (Array.isArray(cached?.segments)) return cached.segments;
    throw error;
  }

  if (response.status === 404) return cacheSponsorSegments(cacheKey, []);
  if (!response.ok) throw new Error(`SponsorBlock returned ${response.status}.`);

  let rows;
  try {
    rows = await response.json();
  } catch (error) {
    if (Array.isArray(cached?.segments)) return cached.segments;
    throw error;
  }
  const matchingVideo = Array.isArray(rows)
    ? rows.find((row) => row?.videoID === videoId)
    : null;
  const segments = Array.isArray(matchingVideo?.segments)
    ? matchingVideo.segments
      .filter((segment) => segment?.category === "sponsor" && Array.isArray(segment.segment))
      .map((segment) => ({
        startTime: Number(segment.segment[0]),
        endTime: Number(segment.segment[1])
      }))
      .filter((segment) => Number.isFinite(segment.startTime) && Number.isFinite(segment.endTime))
    : [];

  return cacheSponsorSegments(cacheKey, segments);
}

async function cacheSponsorSegments(cacheKey, segments) {
  await chrome.storage.local.set({ [cacheKey]: { segments, savedAt: Date.now() } });
  return segments;
}
