const DEFAULT_SETTINGS = Object.freeze({
  enabled: true,
  keepLastTurns: 10,
  minCharactersToPark: 220,
  optimizeHeavyBlocks: true,
  showBadge: true
});

const PRESETS = Object.freeze({
  conservative: Object.freeze({
    id: "conservative",
    label: "Conservative",
    keepLastTurns: 20,
    minCharactersToPark: 480,
    optimizeHeavyBlocks: false,
    showBadge: true,
    description: "Lighter touch: keeps 20 recent turns live and parks older turns over 480 chars."
  }),
  balanced: Object.freeze({
    id: "balanced",
    label: "Balanced",
    keepLastTurns: DEFAULT_SETTINGS.keepLastTurns,
    minCharactersToPark: DEFAULT_SETTINGS.minCharactersToPark,
    optimizeHeavyBlocks: DEFAULT_SETTINGS.optimizeHeavyBlocks,
    showBadge: DEFAULT_SETTINGS.showBadge,
    description: "Default balance: keeps 10 recent turns live and optimizes heavy blocks."
  }),
  aggressive: Object.freeze({
    id: "aggressive",
    label: "Aggressive",
    keepLastTurns: 5,
    minCharactersToPark: 80,
    optimizeHeavyBlocks: true,
    showBadge: true,
    description: "Maximum parking: keeps 5 recent turns live and parks older turns from 80 chars."
  })
});

const CHATGPT_URL_PATTERN = /^https:\/\/(chatgpt\.com|chat\.openai\.com)\//;
const STATS_REFRESH_DELAY_MS = 90;

const controls = {
  popup: document.querySelector(".popup"),
  statePill: document.querySelector("#statePill"),
  enabled: document.querySelector("#enabled"),
  keepLastTurns: document.querySelector("#keepLastTurns"),
  keepLastTurnsValue: document.querySelector("#keepLastTurnsValue"),
  minCharactersToPark: document.querySelector("#minCharactersToPark"),
  minCharactersToParkValue: document.querySelector("#minCharactersToParkValue"),
  optimizeHeavyBlocks: document.querySelector("#optimizeHeavyBlocks"),
  showBadge: document.querySelector("#showBadge"),
  status: document.querySelector("#status"),
  statCounts: document.querySelector("#statCounts"),
  statPercent: document.querySelector("#statPercent"),
  ratioTrack: document.querySelector("#ratioTrack"),
  ratioFill: document.querySelector("#ratioFill"),
  statDetail: document.querySelector("#statDetail"),
  presetBadge: document.querySelector("#presetBadge"),
  presetGroup: document.querySelector(".preset-group"),
  presetButtons: Array.from(document.querySelectorAll(".preset-btn[data-preset]")),
  presetSummary: document.querySelector("#presetSummary"),
  resetDefaults: document.querySelector("#resetDefaults"),
  togglePause: document.querySelector("#togglePause"),
  pauseHint: document.querySelector("#pauseHint"),
  runNow: document.querySelector("#runNow"),
  expandAll: document.querySelector("#expandAll"),
  storageNotice: document.querySelector("#storageNotice")
};

let settings = { ...DEFAULT_SETTINGS };
let lastStats = null;
// Reported by the connected tab; null when the tab did not report a pause state.
let tabPaused = null;
let connectionState = "loading";
let connectionReason = "";
let refreshTimer = null;
let requestSeq = 0;
let lastPersistedSignature = "";

function clampNumber(value, min, max, fallback) {
  const parsed = Number(value);

  if (!Number.isFinite(parsed)) {
    return fallback;
  }

  return Math.min(max, Math.max(min, parsed));
}

function sanitizeSettings(raw) {
  const source = raw && typeof raw === "object" ? raw : {};

  return {
    enabled:
      typeof source.enabled === "boolean" ? source.enabled : DEFAULT_SETTINGS.enabled,
    keepLastTurns: Math.round(
      clampNumber(source.keepLastTurns, 2, 40, DEFAULT_SETTINGS.keepLastTurns)
    ),
    minCharactersToPark: Math.round(
      clampNumber(
        source.minCharactersToPark,
        80,
        1200,
        DEFAULT_SETTINGS.minCharactersToPark
      )
    ),
    optimizeHeavyBlocks:
      typeof source.optimizeHeavyBlocks === "boolean"
        ? source.optimizeHeavyBlocks
        : DEFAULT_SETTINGS.optimizeHeavyBlocks,
    showBadge:
      typeof source.showBadge === "boolean"
        ? source.showBadge
        : DEFAULT_SETTINGS.showBadge
  };
}

function settingsSignature(value) {
  return JSON.stringify([
    value.enabled,
    value.keepLastTurns,
    value.minCharactersToPark,
    value.optimizeHeavyBlocks,
    value.showBadge
  ]);
}

function detectPreset(current) {
  for (const preset of Object.values(PRESETS)) {
    if (
      current.keepLastTurns === preset.keepLastTurns &&
      current.minCharactersToPark === preset.minCharactersToPark &&
      current.optimizeHeavyBlocks === preset.optimizeHeavyBlocks &&
      current.showBadge === preset.showBadge
    ) {
      return preset.id;
    }
  }

  return "custom";
}

function sanitizeStats(raw) {
  if (!raw || typeof raw !== "object") {
    return null;
  }

  if (!Number.isFinite(raw.totalTurns) || !Number.isFinite(raw.parkedTurns)) {
    return null;
  }

  const totalTurns = Math.max(0, Math.round(raw.totalTurns));
  const parkedTurns = Math.min(totalTurns, Math.max(0, Math.round(raw.parkedTurns)));
  const liveTurns = Math.max(0, totalTurns - parkedTurns);
  const ratio = totalTurns > 0 ? Math.round((parkedTurns / totalTurns) * 100) : 0;

  return {
    totalTurns,
    parkedTurns,
    liveTurns,
    ratio
  };
}

function isPermissionError(error) {
  const text = String(error?.message || error || "");
  return /permission|denied|cannot access|not allowed|missing host|unauthorized/i.test(text);
}

async function callChrome(apiObj, methodName, ...args) {
  const fn = apiObj?.[methodName];

  if (typeof fn !== "function") {
    const error = new Error(`chrome.${methodName} is unavailable`);
    error.code = "API_UNAVAILABLE";
    throw error;
  }

  try {
    return await fn.apply(apiObj, args);
  } catch (error) {
    if (error instanceof TypeError && fn.length > args.length) {
      return await new Promise((resolve, reject) => {
        try {
          fn.call(apiObj, ...args, (result) => {
            const lastError = globalThis.chrome?.runtime?.lastError;
            if (lastError) {
              reject(new Error(lastError.message || String(lastError)));
            } else {
              resolve(result);
            }
          });
        } catch (callbackError) {
          reject(callbackError);
        }
      });
    }

    throw error;
  }
}

function setStatus(text) {
  controls.status.textContent = text;
}

function setStorageNotice(text) {
  if (!text) {
    controls.storageNotice.hidden = true;
    controls.storageNotice.textContent = "";
    return;
  }

  controls.storageNotice.textContent = text;
  controls.storageNotice.hidden = false;
}

function setRatioVisual(percent, valueText) {
  const safePercent = Math.min(100, Math.max(0, Math.round(percent)));
  controls.ratioFill.style.width = `${safePercent}%`;
  controls.ratioTrack.setAttribute("aria-valuenow", String(safePercent));
  controls.ratioTrack.setAttribute("aria-valuetext", valueText);
}

function getPauseHint(paused) {
  if (connectionState === "loading") {
    return "Checking active tab...";
  }

  if (connectionState !== "connected") {
    return "Unavailable until a ChatGPT tab is connected.";
  }

  if (paused === null) {
    return "Reload this ChatGPT tab to use pause.";
  }

  if (!settings.enabled) {
    return paused
      ? "Thread Optimizer is off. This tab stays paused when you turn it back on."
      : "Thread Optimizer is off, so there is nothing to pause.";
  }

  return paused
    ? "Older turns stay live here. Resume, or reload the page, to park them again."
    : "Restores parked turns for find, copy, and screen readers until you resume or reload.";
}

function renderPauseState() {
  const paused = connectionState === "connected" ? tabPaused : null;
  const canToggle = paused !== null && settings.enabled;
  const isPaused = canToggle && paused;

  controls.popup.dataset.tabPaused = String(isPaused);
  controls.statePill.textContent = !settings.enabled ? "Off" : isPaused ? "Tab paused" : "Active";
  controls.togglePause.disabled = !canToggle;
  controls.togglePause.textContent = paused ? "Resume in this tab" : "Pause in this tab";
  controls.pauseHint.textContent = getPauseHint(paused);
  // Nothing is parked while paused, and expanding would outlast the pause.
  controls.expandAll.disabled = isPaused;
}

function renderStatusAndStats() {
  controls.popup.dataset.connection = connectionState;
  renderPauseState();

  if (connectionState === "loading") {
    setStatus("Checking active tab...");
    controls.statCounts.textContent = "— / —";
    controls.statPercent.textContent = "—";
    setRatioVisual(0, "Checking active tab");
    controls.statDetail.textContent = "Connecting to the current tab...";
    return;
  }

  if (connectionState === "connected") {
    if (!lastStats) {
      const label = !settings.enabled ? "Off" : tabPaused ? "Paused in this tab" : "Connected";
      setStatus(`${label} · no stats yet`);
      controls.statCounts.textContent = "— / —";
      controls.statPercent.textContent = "—";
      setRatioVisual(0, "No turn stats reported yet");
      controls.statDetail.textContent =
        "Connected to ChatGPT, but no turn stats were reported yet. Try Rescan.";
      return;
    }

    const { parkedTurns, totalTurns, liveTurns, ratio } = lastStats;

    controls.statCounts.textContent = `${parkedTurns} / ${totalTurns}`;
    controls.statPercent.textContent = `${ratio}%`;
    setRatioVisual(
      ratio,
      totalTurns > 0
        ? `${parkedTurns} parked of ${totalTurns} turns (${ratio}%)`
        : "No conversation turns detected"
    );

    if (!settings.enabled) {
      setStatus(totalTurns > 0 ? `Off · ${totalTurns} turns live` : "Off");
      controls.statDetail.textContent =
        totalTurns > 0
          ? `Optimizer is off. All ${totalTurns} detected turns stay live.`
          : "Optimizer is off. Toggle on to park older turns.";
      return;
    }

    if (tabPaused) {
      setStatus(
        totalTurns > 0 ? `Paused in this tab · ${liveTurns} turns live` : "Paused in this tab"
      );
      controls.statDetail.textContent =
        "Parking is paused in this tab only. Your saved settings are unchanged.";
      return;
    }

    if (totalTurns === 0) {
      setStatus("Connected · 0 turns detected");
      controls.statDetail.textContent =
        "No conversation turns detected on this page yet.";
      return;
    }

    if (parkedTurns === 0) {
      setStatus(`0 parked of ${totalTurns} turns`);
      controls.statDetail.textContent =
        `All ${totalTurns} turns are live (within recent window, short, expanded, or in use).`;
      return;
    }

    setStatus(`${parkedTurns} parked of ${totalTurns} turns`);
    controls.statDetail.textContent =
      `${parkedTurns} parked · ${liveTurns} live on this tab.`;
    return;
  }

  controls.statCounts.textContent = "— / —";
  controls.statPercent.textContent = "—";
  setRatioVisual(0, "Turn stats unavailable on this tab");

  switch (connectionReason) {
    case "not-chatgpt":
      setStatus("Open ChatGPT to connect");
      controls.statDetail.textContent =
        "Active tab is not ChatGPT. Settings still save and apply on chatgpt.com.";
      break;
    case "no-tab":
      setStatus("No active tab found");
      controls.statDetail.textContent =
        "Switch to a ChatGPT tab to inspect turns. Settings still save for later.";
      break;
    case "needs-refresh":
      setStatus("Refresh ChatGPT to connect");
      controls.statDetail.textContent =
        "Page optimizer not connected yet. Reload the ChatGPT tab, then click Rescan.";
      break;
    case "permission":
      setStatus("Tab permission unavailable");
      controls.statDetail.textContent =
        "Could not access this tab. Check extension site access for chatgpt.com.";
      break;
    case "api-unavailable":
      setStatus("Tab connection unavailable");
      controls.statDetail.textContent =
        "Browser tab APIs are unavailable here. Settings can still be adjusted.";
      break;
    default:
      setStatus("Unable to connect to tab");
      controls.statDetail.textContent =
        "Could not reach the current tab. Reload ChatGPT or click Rescan.";
      break;
  }
}

function readSettingsFromControls() {
  return sanitizeSettings({
    enabled: controls.enabled.checked,
    keepLastTurns: Number(controls.keepLastTurns.value),
    minCharactersToPark: Number(controls.minCharactersToPark.value),
    optimizeHeavyBlocks: controls.optimizeHeavyBlocks.checked,
    showBadge: controls.showBadge.checked
  });
}

function renderPresetState() {
  const activePreset = detectPreset(settings);

  controls.presetBadge.dataset.preset = activePreset;
  controls.presetBadge.textContent =
    activePreset === "custom" ? "Custom" : PRESETS[activePreset].label;

  controls.presetButtons.forEach((button) => {
    const isMatch = button.dataset.preset === activePreset;
    button.setAttribute("aria-pressed", String(isMatch));
  });

  controls.resetDefaults.disabled = activePreset === "balanced";

  if (activePreset === "custom") {
    const blocksNote = settings.optimizeHeavyBlocks ? "heavy blocks on" : "heavy blocks off";
    const badgeNote = settings.showBadge ? "badge on" : "badge off";
    controls.presetSummary.textContent =
      `Custom: ${settings.keepLastTurns} recent live, park over ${settings.minCharactersToPark} chars (${blocksNote}, ${badgeNote}).`;
  } else {
    controls.presetSummary.textContent = PRESETS[activePreset].description;
  }
}

function renderSettings(nextSettings) {
  settings = sanitizeSettings({ ...settings, ...nextSettings });

  controls.enabled.checked = settings.enabled;
  controls.keepLastTurns.value = String(settings.keepLastTurns);
  controls.keepLastTurnsValue.value = String(settings.keepLastTurns);
  controls.minCharactersToPark.value = String(settings.minCharactersToPark);
  controls.minCharactersToParkValue.value = String(settings.minCharactersToPark);
  controls.optimizeHeavyBlocks.checked = settings.optimizeHeavyBlocks;
  controls.showBadge.checked = settings.showBadge;

  controls.popup.dataset.enabled = String(settings.enabled);

  renderPresetState();
  renderStatusAndStats();
}

async function loadStoredSettings() {
  try {
    const stored = await callChrome(
      globalThis.chrome?.storage?.sync,
      "get",
      DEFAULT_SETTINGS
    );
    setStorageNotice("");
    return sanitizeSettings(stored);
  } catch (error) {
    if (error?.code !== "API_UNAVAILABLE") {
      setStorageNotice("Could not load saved settings; using defaults for this session.");
    }
    return { ...DEFAULT_SETTINGS };
  }
}

async function persistSettings(nextSettings) {
  try {
    await callChrome(globalThis.chrome?.storage?.sync, "set", nextSettings);
    setStorageNotice("");
  } catch (error) {
    if (error?.code !== "API_UNAVAILABLE") {
      setStorageNotice("Could not save settings to Chrome sync storage.");
    }
  }
}

async function sendToActiveTab(message) {
  const seq = ++requestSeq;
  let tabs;

  try {
    tabs = await callChrome(globalThis.chrome?.tabs, "query", {
      active: true,
      currentWindow: true
    });
  } catch (error) {
    if (seq !== requestSeq) {
      return null;
    }

    lastStats = null;
    connectionState = "error";
    if (error?.code === "API_UNAVAILABLE") {
      connectionReason = "api-unavailable";
    } else if (isPermissionError(error)) {
      connectionReason = "permission";
    } else {
      connectionReason = "unknown";
    }
    renderStatusAndStats();
    return null;
  }

  if (seq !== requestSeq) {
    return null;
  }

  const tab = Array.isArray(tabs) ? tabs[0] : null;

  if (!tab?.id) {
    lastStats = null;
    connectionState = "disconnected";
    connectionReason = "no-tab";
    renderStatusAndStats();
    return null;
  }

  if (!CHATGPT_URL_PATTERN.test(tab.url || "")) {
    lastStats = null;
    connectionState = "disconnected";
    connectionReason = "not-chatgpt";
    renderStatusAndStats();
    return null;
  }

  try {
    const response = await callChrome(
      globalThis.chrome?.tabs,
      "sendMessage",
      tab.id,
      message
    );

    if (seq !== requestSeq) {
      return null;
    }

    connectionState = "connected";
    connectionReason = "";
    lastStats = sanitizeStats(response?.stats);
    tabPaused = typeof response?.paused === "boolean" ? response.paused : null;
    renderStatusAndStats();
    return response;
  } catch (error) {
    if (seq !== requestSeq) {
      return null;
    }

    lastStats = null;
    connectionState = "error";
    connectionReason = isPermissionError(error) ? "permission" : "needs-refresh";
    renderStatusAndStats();
    return null;
  }
}

function scheduleStatsRefresh() {
  if (refreshTimer !== null) {
    clearTimeout(refreshTimer);
  }

  refreshTimer = setTimeout(async () => {
    refreshTimer = null;
    await sendToActiveTab({ type: "CGLF_GET_STATUS" });
  }, STATS_REFRESH_DELAY_MS);
}

async function saveSettings(nextSettings) {
  const sanitized = sanitizeSettings(nextSettings ?? readSettingsFromControls());
  const signature = settingsSignature(sanitized);
  settings = sanitized;
  lastPersistedSignature = signature;

  await persistSettings(sanitized);

  if (signature !== lastPersistedSignature) {
    return;
  }

  const response = await sendToActiveTab({
    type: "CGLF_APPLY_SETTINGS",
    settings: sanitized
  });

  if (response) {
    scheduleStatsRefresh();
  }
}

async function applyPreset(presetId) {
  const preset = PRESETS[presetId];

  if (!preset) {
    return;
  }

  // Preserve current enabled state so choosing a preset never silently enables.
  const nextSettings = sanitizeSettings({
    enabled: settings.enabled,
    keepLastTurns: preset.keepLastTurns,
    minCharactersToPark: preset.minCharactersToPark,
    optimizeHeavyBlocks: preset.optimizeHeavyBlocks,
    showBadge: preset.showBadge
  });

  renderSettings(nextSettings);
  await saveSettings(nextSettings);
}

async function resetToDefaults() {
  // Restore Balanced default tuning while preserving the master enable toggle.
  const nextSettings = sanitizeSettings({
    enabled: settings.enabled,
    keepLastTurns: DEFAULT_SETTINGS.keepLastTurns,
    minCharactersToPark: DEFAULT_SETTINGS.minCharactersToPark,
    optimizeHeavyBlocks: DEFAULT_SETTINGS.optimizeHeavyBlocks,
    showBadge: DEFAULT_SETTINGS.showBadge
  });

  renderSettings(nextSettings);
  await saveSettings(nextSettings);
}

function handleControlChange() {
  const nextSettings = readSettingsFromControls();
  const nextSignature = settingsSignature(nextSettings);

  renderSettings(nextSettings);

  if (nextSignature !== lastPersistedSignature) {
    saveSettings(nextSettings);
  }
}

function handlePresetKeydown(event) {
  const target = event.target;
  const index = controls.presetButtons.indexOf(target);

  if (index === -1) {
    return;
  }

  let nextIndex = null;

  if (event.key === "ArrowRight" || event.key === "ArrowDown") {
    nextIndex = (index + 1) % controls.presetButtons.length;
  } else if (event.key === "ArrowLeft" || event.key === "ArrowUp") {
    nextIndex = (index - 1 + controls.presetButtons.length) % controls.presetButtons.length;
  } else if (event.key === "Home") {
    nextIndex = 0;
  } else if (event.key === "End") {
    nextIndex = controls.presetButtons.length - 1;
  }

  if (nextIndex !== null) {
    event.preventDefault();
    controls.presetButtons[nextIndex].focus();
  }
}

function bindControlEvents() {
  [
    controls.enabled,
    controls.keepLastTurns,
    controls.minCharactersToPark,
    controls.optimizeHeavyBlocks,
    controls.showBadge
  ].forEach((control) => {
    control.addEventListener("input", handleControlChange);
    control.addEventListener("change", handleControlChange);
  });

  controls.presetButtons.forEach((button) => {
    button.addEventListener("click", () => {
      applyPreset(button.dataset.preset);
    });
  });

  controls.presetGroup.addEventListener("keydown", handlePresetKeydown);

  controls.resetDefaults.addEventListener("click", () => {
    resetToDefaults();
  });

  controls.togglePause.addEventListener("click", () => {
    sendToActiveTab({ type: "CGLF_SET_PAUSED", paused: !tabPaused });
  });

  controls.runNow.addEventListener("click", async () => {
    const response = await sendToActiveTab({ type: "CGLF_RUN_NOW" });
    if (response) {
      scheduleStatsRefresh();
    }
  });

  controls.expandAll.addEventListener("click", async () => {
    const response = await sendToActiveTab({ type: "CGLF_EXPAND_ALL" });
    if (response) {
      scheduleStatsRefresh();
    }
  });
}

async function init() {
  const stored = await loadStoredSettings();
  lastPersistedSignature = settingsSignature(stored);
  renderSettings(stored);
  bindControlEvents();

  const response = await sendToActiveTab({ type: "CGLF_GET_STATUS" });

  if (response?.settings) {
    const synced = sanitizeSettings(response.settings);
    lastPersistedSignature = settingsSignature(synced);
    renderSettings(synced);
  }

  if (response?.stats?.lastRunAt === null) {
    scheduleStatsRefresh();
  }
}

init();
