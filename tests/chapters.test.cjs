const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');
const path = require('node:path');

function loadScript(name, globals = {}) {
  const context = vm.createContext({ AbortSignal, URL, console, ...globals });
  vm.runInContext(fs.readFileSync(path.join(__dirname, '..', name), 'utf8'), context);
  return context;
}

for (const provider of ['gemini', 'openai', 'anthropic']) {
  test(`${provider} maps returned caption IDs to real times`, async () => {
    const requests = [];
    const json = JSON.stringify({ chapters: [
      { boundaryCaptionId: 0, title: 'Introduction' },
      { boundaryCaptionId: 1, title: 'Demonstration' }
    ] });
    const context = loadScript('chapter-generator.js', { fetch: async (url, options) => {
      requests.push({ url, body: JSON.parse(options.body) });
      const result = provider === 'gemini' ? { output_text: json } : provider === 'openai'
        ? { output: [{ type: 'message', content: [{ type: 'output_text', text: json }] }] }
        : { content: [{ type: 'text', text: json }] };
      return { ok: true, json: async () => result };
    } });
    const result = await context.ytopAIChapterGenerator.generate({
      duration: 100, provider, model: 'test', apiKey: 'test',
      providedCaptions: [{ start: 0, text: 'Hello' }, { start: 42, text: 'Now a demo' }]
    });
    assert.deepEqual(JSON.parse(JSON.stringify(result.chapters)), [
      { startTime: 0, title: 'Introduction' }, { startTime: 42, title: 'Demonstration' }
    ]);
    assert.equal(requests.length, 2);
    if (provider === 'openai') assert.match(requests[0].url, /\/v1\/responses$/);
  });
}

test('missing captions reports a recoverable error', async () => {
  const context = loadScript('chapter-generator.js');
  await assert.rejects(context.ytopAIChapterGenerator.generate({ duration: 100, providedCaptions: [] }),
    error => error.code === 'CAPTIONS_UNAVAILABLE');
});

test('Gemini video fallback sends a YouTube URL and validates chapter times', async () => {
  let request;
  const context = loadScript('chapter-generator.js', { fetch: async (url, options) => {
    request = { url, body: JSON.parse(options.body), headers: options.headers };
    return { ok: true, json: async () => ({ candidates: [{ content: { parts: [{
      text: JSON.stringify({ chapters: [
        { startTime: 42, title: 'Demonstration' }, { startTime: 0, title: 'Introduction' },
        { startTime: 200, title: 'Outside video' }
      ] })
    }] } }] }) };
  } });
  const result = await context.ytopAIChapterGenerator.generateFromVideo({
    videoId: 'abcdefghijk', duration: 100, apiKey: 'example', model: 'gemini-3.5-flash-lite'
  });
  assert.match(request.url, /gemini-3\.5-flash-lite:generateContent$/);
  assert.equal(request.body.contents[0].parts[0].fileData.fileUri, 'https://www.youtube.com/watch?v=abcdefghijk');
  assert.equal(request.headers['x-goog-api-key'], 'example');
  assert.deepEqual(JSON.parse(JSON.stringify(result.chapters)), [
    { startTime: 0, title: 'Introduction' }, { startTime: 42, title: 'Demonstration' }
  ]);
});

test('video fallback rejects a missing opening chapter', async () => {
  const context = loadScript('chapter-generator.js', { fetch: async () => ({
    ok: true, json: async () => ({ candidates: [{ content: { parts: [{
      text: '{"chapters":[{"startTime":42,"title":"Topic"}]}'
    }] } }] })
  }) });
  await assert.rejects(context.ytopAIChapterGenerator.generateFromVideo({
    videoId: 'abcdefghijk', duration: 100, apiKey: 'example', model: 'test'
  }), /opening chapter/);
});

for (const [isUnlisted, isPrivate, expected] of [[false, false, true], [true, false, false], [false, true, false]]) {
  test('only confirmed public videos qualify for video fallback ' + [isUnlisted, isPrivate], async () => {
    const player = {
      videoDetails: { videoId: 'abcdefghijk', isPrivate },
      microformat: { playerMicroformatRenderer: { isUnlisted } }
    };
    const document = {
      scripts: [{ textContent: 'var ytInitialPlayerResponse = ' + JSON.stringify(player) }],
      querySelectorAll: () => []
    };
    const context = loadScript('caption-reader.js', {
      document, location: { search: '?v=abcdefghijk' }, URLSearchParams,
      fetch: async () => ({ ok: false })
    });
    const result = await context.ytopAICaptionReader.readAvailableText('abcdefghijk', 100);
    assert.equal(result.publicVideo, expected);
    assert.equal(result.rows.length, 0);
  });
}

test('background uses Gemini video only when captions are missing and video is public', async () => {
  const calls = [];
  const stored = {
    ytai_api_provider: 'openai', ytai_api_key_openai: 'openai-key',
    ytai_api_model_openai: 'test-openai', ytai_api_key_gemini: 'gemini-key'
  };
  const listener = { addListener: () => {} };
  const chrome = {
    storage: { local: {
      get: async key => key === null || Array.isArray(key) ? stored : { [key]: stored[key] },
      set: async values => Object.assign(stored, values), remove: async () => {}
    } },
    alarms: { onAlarm: listener, create: async () => {}, clear: async () => {} },
    runtime: { onStartup: listener, onInstalled: listener, onMessage: listener }
  };
  const generator = {
    generateFromVideo: async input => { calls.push(['video', input]); return { chapters: [{ startTime: 0, title: 'Intro' }] }; },
    generate: async input => { calls.push(['captions', input]); return { chapters: [{ startTime: 0, title: 'Intro' }] }; }
  };
  const context = loadScript('background.js', {
    chrome, importScripts: () => {}, crypto: require('node:crypto').webcrypto, TextEncoder,
    ytopAIChapterGenerator: generator
  });
  const base = { videoId: 'abcdefghijk', duration: 100, publicVideo: true };
  assert.equal((await context.generateOrLoadCached({ ...base, providedCaptions: [] })).ok, true);
  assert.equal(calls[0][0], 'video');
  assert.equal(calls[0][1].apiKey, 'gemini-key');
  assert.equal(calls[0][1].model, 'gemini-3.5-flash-lite');
  assert.equal((await context.generateOrLoadCached({ ...base, providedCaptions: [{ start: 0, text: 'Hello' }] })).ok, true);
  assert.equal(calls[1][0], 'captions');
  assert.equal(calls[1][1].provider, 'openai');
  assert.equal((await context.generateOrLoadCached({ ...base, publicVideo: false, providedCaptions: [] })).ok, false);
  assert.equal(calls.length, 2);
});

test('caption reader fetches transcripts without opening the window', async () => {
  const requests = [];
  const source = 'ytcfg.set({"INNERTUBE_CONTEXT":{"client":{"clientName":"WEB"}},' +
    '"INNERTUBE_API_KEY":"example"}); var ytInitialData = ' +
    '{"command":{"getTranscriptEndpoint":{"params":"transcript-params"}}};';
  const document = { scripts: [], querySelectorAll: () => [] };
  const context = loadScript('caption-reader.js', {
    document, location: { search: '?v=abcdefghijk' }, URLSearchParams,
    fetch: async (url, options) => {
      requests.push({ url: String(url), options });
      if (String(url).includes('/watch?')) return { ok: true, text: async () => source };
      return { ok: true, json: async () => ({ actions: [{ transcriptSegmentRenderer: {
        startMs: '12000', endMs: '15000', snippet: { runs: [{ text: 'A new topic' }] }
      } }] }) };
    }
  });
  const result = await context.ytopAICaptionReader.readAvailableText('abcdefghijk', 100);
  assert.equal(result.source, 'transcript');
  assert.equal(result.rows[0].start, 12);
  assert.equal(result.rows[0].text, 'A new topic');
  assert.equal(requests.length, 2);
  assert.match(requests[1].url, /get_transcript/);
  assert.equal(JSON.parse(requests[1].options.body).params, 'transcript-params');
});

test('caption reader opens the transcript when available', async () => {
  let opened = false;
  const button = {
    getClientRects: () => [1], closest: () => null,
    click: () => { opened = true; }
  };
  const segment = {
    getClientRects: () => [1], closest: () => null,
    querySelector: selector => ({ textContent: selector.includes('Timestamp') ? '0:12' : 'A new topic' })
  };
  const document = {
    querySelectorAll: selector => selector.includes('transcript-segment-view-model')
      ? (opened ? [segment] : [])
      : selector.includes('ytd-video-description-transcript-section-renderer') ? [button] : []
  };
  const context = loadScript('caption-reader.js', {
    document, location: { search: '?v=abcdefghijk' }, URLSearchParams,
    setTimeout: fn => setTimeout(fn, 0),
    fetch: async () => { throw new Error('Unexpected background request'); }
  });
  const result = await context.ytopAICaptionReader.readAvailableText('abcdefghijk', 100);
  assert.equal(opened, true);
  assert.equal(result.source, 'transcript');
  assert.equal(result.rows[0].start, 12);
});

test('falls back to timed captions when the transcript cannot open', async () => {
  const player = {
    videoDetails: { videoId: 'abcdefghijk' },
    captions: { playerCaptionsTracklistRenderer: { captionTracks: [
      { languageCode: 'en', baseUrl: 'https://www.youtube.com/api/timedtext?v=abcdefghijk' }
    ] } }
  };
  const button = {
    getClientRects: () => [1], closest: () => null,
    click: () => { throw new Error('Transcript control disappeared'); }
  };
  const document = {
    scripts: [{ textContent: 'var ytInitialPlayerResponse = ' + JSON.stringify(player) }],
    querySelectorAll: selector => selector.includes('ytd-video-description-transcript-section-renderer') ? [button] : []
  };
  const context = loadScript('caption-reader.js', {
    document, location: { search: '?v=abcdefghijk' }, URLSearchParams,
    fetch: async () => ({ ok: true, text: async () => JSON.stringify({
      events: [{ tStartMs: 12000, dDurationMs: 3000, segs: [{ utf8: 'Caption text' }] }]
    }) })
  });
  const result = await context.ytopAICaptionReader.readAvailableText('abcdefghijk', 100);
  assert.equal(result.source, 'captions');
  assert.equal(result.rows[0].start, 12);
  assert.equal(result.rows[0].text, 'Caption text');
});

for (const hasParams of [true, false]) {
  test('active page metadata retrieves a transcript ' + (hasParams ? 'directly' : 'through next'), async () => {
    const listeners = new Map();
    class CustomEvent {
      constructor(type, options) { this.type = type; this.detail = options.detail; }
    }
    const document = {
      scripts: [], querySelectorAll: () => [],
      querySelector: selector => selector === 'ytd-watch-flexy'
        ? { data: hasParams ? { command: { getTranscriptEndpoint: { params: 'page-params' } } } : {} }
        : null,
      addEventListener: (type, fn) => listeners.set(type, [...(listeners.get(type) || []), fn]),
      removeEventListener: (type, fn) => listeners.set(type, (listeners.get(type) || []).filter(item => item !== fn)),
      dispatchEvent: event => { for (const fn of [...(listeners.get(event.type) || [])]) fn(event); }
    };
    const location = { origin: 'https://www.youtube.com', search: '?v=abcdefghijk' };
    const globals = { document, location, URLSearchParams, CustomEvent, setTimeout, clearTimeout };
    loadScript('page-transcript.js', {
      ...globals, ytcfg: { get: key => ({
        INNERTUBE_CONTEXT: { client: { clientName: 'WEB' } }, INNERTUBE_API_KEY: 'example'
      })[key] }
    });
    const requests = [];
    const reader = loadScript('caption-reader.js', { ...globals, fetch: async (url, options) => {
      requests.push(String(url));
      if (String(url).includes('/next?')) return { ok: true, json: async () => ({
        command: { getTranscriptEndpoint: { params: 'next-params' } }
      }) };
      assert.equal(JSON.parse(options.body).params, hasParams ? 'page-params' : 'next-params');
      return { ok: true, json: async () => ({ transcriptSegmentRenderer: {
        startMs: '12000', durationMs: '3000', snippet: { runs: [{ text: 'A topic' }] }
      } }) };
    } });
    const result = await reader.ytopAICaptionReader.readAvailableText('abcdefghijk', 100);
    assert.equal(result.source, 'transcript');
    assert.equal(result.rows[0].start, 12);
    assert.equal(result.rows[0].end, 15);
    assert.equal(requests.length, hasParams ? 1 : 2);
  });
}
