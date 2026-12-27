# ytopAI Privacy Policy

ytopAI generates chapter timestamps for YouTube videos without native chapters and can mark and skip sponsor segments. Sponsor skipping does not require a user API key.

## API keys

You choose Google Gemini, OpenAI, or Anthropic and provide your own API key. The extension stores the key in local browser extension storage and sends it directly to the selected provider over HTTPS. Browser extension storage is not an encrypted vault, so protect access to your device and browser profile.

## Video, caption, and chapter data

For chapter generation, the extension retrieves available timed captions or transcript data from YouTube and sends the text, timestamps, and a chapter prompt directly to the selected provider. It uses the selected caption boundaries for chapter times. When both are unavailable, the extension sends the confirmed public YouTube URL and a chapter prompt to Google Gemini using the saved Gemini key. Google processes the video URL. The extension does not download or upload video audio itself. Generated chapters and cached results are stored in local extension storage.

## Sponsor skipping

Sponsor skipping uses a public sponsor-segment data service and does not require a user API key. The extension sends the first four characters of a SHA-256 hash of the video ID to request possible segments, then matches the response to the full video ID locally in the browser.

## Storage and sharing

API keys remain in the browser's extension storage until the extension data is cleared or the extension is removed. Chapter results expire after 24 hours and are removed when the extension next runs or its cleanup alarm fires. Data sent to Google, OpenAI, Anthropic, YouTube, or the sponsor-segment data service is handled by those services under their respective policies.
