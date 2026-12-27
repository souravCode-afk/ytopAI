<p align="center">
  <img src="icons/icon128.png" alt="ytopAI logo" width="128" height="128">
</p>

<h1 align="center">ytopAI</h1>

ytopAI adds AI-generated chapter timestamps to YouTube videos without native chapters. Chapters appear in YouTube's chapter panel. It also marks and automatically skips sponsor segments. Sponsor skipping does not require an API key.

Chapters are generated from available YouTube transcripts. The extension opens YouTube’s transcript panel when available and reads its timestamped segments. If the transcript cannot be read, it falls back to timed captions. If both are unavailable, it sends a confirmed public YouTube URL to selected AI model for chapter timestamps. Save the API key to enable this fallback, including when using another provider for captions.

Generated chapters are cached locally for 24 hours.

## API keys

Choose Google Gemini, OpenAI, or Anthropic in the extension popup and enter your own API key. Keys are stored in the browser extension's local storage and sent directly to the selected provider. Chapter generation does not require a ytopAI backend.

## Install and load unpacked

1. Download the latest extension ZIP from GitHub Releases and extract it.
2. Open `chrome://extensions` in Chrome or `brave://extensions` in Brave.
3. Turn on **Developer mode** and click **Load unpacked**.
4. Select the extracted folder that contains `manifest.json`.

The ZIP must be extracted first; the browser does not load the ZIP directly.
