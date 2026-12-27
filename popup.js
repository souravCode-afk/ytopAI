(() => {
  "use strict";

  const AUTO_GENERATE_STORAGE_KEY = "ytai_auto_generate_chapters";
  const PROVIDERS = ["gemini", "openai", "anthropic"];
  const PROVIDER_NAMES = {
    gemini: "Gemini",
    openai: "OpenAI",
    anthropic: "Anthropic"
  };
  const DEFAULT_MODELS = {
    gemini: "gemini-3.5-flash-lite",
    openai: "gpt-5.6-luna",
    anthropic: "claude-haiku-4-5-20251001"
  };
  const MODEL_OPTIONS = {
    gemini: [
      { id: "gemini-3.5-flash-lite", label: "Gemini 3.5 Flash-Lite · Recommended" }
    ],
    openai: [
      { id: "gpt-5.6-luna", label: "GPT-5.6 Luna · Recommended" },
      { id: "gpt-6.1-sol", label: "GPT-6.1 Sol" },
      { id: "gpt-6.2-astra", label: "GPT-6.2 Astra" }
    ],
    anthropic: [
      { id: "claude-haiku-4-5-20251001", label: "Claude Haiku 4.5 · Recommended" },
      { id: "claude-sonnet-5", label: "Claude Sonnet 5" },
      { id: "claude-opus-5", label: "Claude Opus 5" }
    ]
  };
  const PROVIDER_SETTINGS_KEYS = [
    "ytai_api_provider",
    "ytai_api_key",
    "ytai_api_model",
    "ytai_api_key_gemini",
    "ytai_api_key_openai",
    "ytai_api_key_anthropic",
    "ytai_api_model_gemini",
    "ytai_api_model_openai",
    "ytai_api_model_anthropic",
    "ytai_use_own_gemini_key",
    "ytai_gemini_api_key"
  ];

  const checkbox = document.querySelector("#auto-generate");
  const generateButton = document.querySelector("#generate");
  const status = document.querySelector("#status");
  const apiKeyInput = document.querySelector("#api-key");
  const toggleApiKeyVisibilityButton = document.querySelector("#toggle-api-key-visibility");
  const modelSelect = document.querySelector("#model");
  const providerHeading = document.querySelector("#provider-heading");
  const saveSettingsButton = document.querySelector("#save-settings");
  const providerCards = [...document.querySelectorAll(".provider-card")];
  const providerKeys = {};
  const providerModels = {};
  let selectedProvider = "gemini";

  function showStatus(message, state = "") {
    status.textContent = message;
    if (state) status.dataset.state = state;
    else delete status.dataset.state;
  }

  async function loadPreference() {
    try {
      const settings = await chrome.storage.local.get(AUTO_GENERATE_STORAGE_KEY);
      checkbox.checked = settings[AUTO_GENERATE_STORAGE_KEY] === true;
      if (settings[AUTO_GENERATE_STORAGE_KEY] === undefined) {
        await chrome.storage.local.set({ [AUTO_GENERATE_STORAGE_KEY]: false });
      }
    } catch {
      checkbox.checked = false;
      showStatus("Could not load your setting.", "error");
    }
  }

  function renderProviderSettings() {
    apiKeyInput.type = "password";
    toggleApiKeyVisibilityButton.textContent = "Show";
    toggleApiKeyVisibilityButton.setAttribute("aria-label", "Show API key");
    toggleApiKeyVisibilityButton.setAttribute("aria-pressed", "false");
    for (const card of providerCards) {
      card.setAttribute("aria-pressed", String(card.dataset.provider === selectedProvider));
    }
    providerHeading.textContent = `${PROVIDER_NAMES[selectedProvider]} settings`;
    apiKeyInput.placeholder = `Paste your ${PROVIDER_NAMES[selectedProvider]} API key`;
    apiKeyInput.value = providerKeys[selectedProvider] || "";

    const options = MODEL_OPTIONS[selectedProvider];
    const savedModel = providerModels[selectedProvider] || DEFAULT_MODELS[selectedProvider];
    modelSelect.replaceChildren(...options.map(({ id, label }) => {
      const option = document.createElement("option");
      option.value = id;
      option.textContent = label;
      return option;
    }));
    modelSelect.value = options.some((option) => option.id === savedModel)
      ? savedModel
      : DEFAULT_MODELS[selectedProvider];
  }

  toggleApiKeyVisibilityButton.addEventListener("click", () => {
    const reveal = apiKeyInput.type === "password";
    apiKeyInput.type = reveal ? "text" : "password";
    toggleApiKeyVisibilityButton.textContent = reveal ? "Hide" : "Show";
    toggleApiKeyVisibilityButton.setAttribute("aria-label", `${reveal ? "Hide" : "Show"} API key`);
    toggleApiKeyVisibilityButton.setAttribute("aria-pressed", String(reveal));
    if (reveal) {
      apiKeyInput.focus();
      apiKeyInput.select();
    }
  });

  for (const card of providerCards) {
    card.addEventListener("click", () => {
      providerKeys[selectedProvider] = apiKeyInput.value.trim();
      providerModels[selectedProvider] = modelSelect.value;
      selectedProvider = card.dataset.provider;
      renderProviderSettings();
    });
  }

  async function loadProviderSettings() {
    try {
      const settings = await chrome.storage.local.get(PROVIDER_SETTINGS_KEYS);
      const storedProvider = settings.ytai_api_provider;
      selectedProvider = PROVIDERS.includes(storedProvider) ? storedProvider : "gemini";
      const legacyGeminiKey = settings.ytai_use_own_gemini_key === true
        ? String(settings.ytai_gemini_api_key || "")
        : "";

      for (const provider of PROVIDERS) {
        providerKeys[provider] = settings[`ytai_api_key_${provider}`] || "";
        providerModels[provider] = settings[`ytai_api_model_${provider}`] || "";
      }
      if (storedProvider === selectedProvider) {
        providerKeys[selectedProvider] ||= settings.ytai_api_key || "";
        providerModels[selectedProvider] ||= settings.ytai_api_model || DEFAULT_MODELS[selectedProvider];
      }
      providerModels.openai = ({ "gpt-6-luna": "gpt-5.6-luna", "gpt-6.2-sol": "gpt-6.1-sol", "gpt-6.3-astra": "gpt-6.2-astra" })[providerModels.openai] || providerModels.openai;
      providerKeys.gemini ||= legacyGeminiKey;
      renderProviderSettings();
    } catch {
      renderProviderSettings();
      showStatus("Could not load provider settings.", "error");
    }
  }

  saveSettingsButton.addEventListener("click", async () => {
    const apiKey = apiKeyInput.value.trim();
    const model = modelSelect.value;
    if (!apiKey) {
      showStatus(`Enter your ${PROVIDER_NAMES[selectedProvider]} API key.`, "error");
      apiKeyInput.focus();
      return;
    }

    saveSettingsButton.disabled = true;
    try {
      await chrome.storage.local.set({
        ytai_api_provider: selectedProvider,
        ytai_api_key: apiKey,
        [`ytai_api_key_${selectedProvider}`]: apiKey,
        ytai_api_model: model,
        [`ytai_api_model_${selectedProvider}`]: model
      });
      providerKeys[selectedProvider] = apiKey;
      providerModels[selectedProvider] = model;
      showStatus("Provider and model settings saved on this device.", "success");
    } catch {
      showStatus("Could not save provider settings.", "error");
    } finally {
      saveSettingsButton.disabled = false;
    }
  });

  checkbox.addEventListener("change", async () => {
    checkbox.disabled = true;
    try {
      await chrome.storage.local.set({ [AUTO_GENERATE_STORAGE_KEY]: checkbox.checked });
      showStatus(checkbox.checked ? "Auto-generation is on." : "Auto-generation is off.", "success");
    } catch {
      checkbox.checked = !checkbox.checked;
      showStatus("Could not save your setting.", "error");
    } finally {
      checkbox.disabled = false;
    }
  });

  generateButton.addEventListener("click", async () => {
    generateButton.disabled = true;
    showStatus("Starting chapter generation…");
    try {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab?.id || !/^https?:\/\/(?:www\.|m\.)?youtube\.com\/watch\b/.test(tab.url || "")) {
        showStatus("Open a YouTube video first.", "error");
        return;
      }

      const response = await chrome.tabs.sendMessage(tab.id, {
        type: "YT_AI_GENERATE_CURRENT_VIDEO"
      });
      if (!response?.ok) {
        showStatus(response?.error || "Could not start chapter generation.", "error");
        return;
      }
      showStatus("Generating chapters in the YouTube player…", "success");
    } catch {
      showStatus("Refresh the YouTube tab, then try again.", "error");
    } finally {
      generateButton.disabled = false;
    }
  });

  loadPreference();
  loadProviderSettings();
})();
