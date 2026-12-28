(() => {
  const INSTALL_FLAG = "__chatgptThreadLiteInstalled";

  if (window[INSTALL_FLAG]) {
    return;
  }

  window[INSTALL_FLAG] = true;

  const DEFAULT_SETTINGS = Object.freeze({
    enabled: true,
    keepLastTurns: 10,
    minCharactersToPark: 220,
    optimizeHeavyBlocks: true,
    showBadge: true
  });

  const MESSAGE_SELECTORS = [
    'article[data-testid^="conversation-turn-"]',
    '[data-testid^="conversation-turn-"]',
    'article:has([data-message-author-role])'
  ];

  const COMBINED_MESSAGE_SELECTOR = MESSAGE_SELECTORS.join(",");
  const NON_WHITESPACE_PATTERN = /\S/;

  const OPEN_EDITOR_SELECTOR = [
    "textarea:not([readonly]):not([disabled])",
    '[contenteditable=""]',
    '[contenteditable="true"]',
    '[contenteditable="plaintext-only"]'
  ].join(",");

  // turn -> Map(attribute name -> { original, applied }), held only while parked.
  const attributeOverrides = new WeakMap();

  const state = {
    settings: { ...DEFAULT_SETTINGS },
    // Lives only in this document, so a page reload always resumes parking.
    paused: false,
    observer: null,
    scheduled: false,
    badge: null,
    stats: {
      totalTurns: 0,
      parkedTurns: 0,
      containedTurns: 0,
      recentProtectedTurns: 0,
      userExpandedTurns: 0,
      shortTurns: 0,
      inUseTurns: 0,
      eligiblePausedTurns: 0,
      lastRunAt: null
    }
  };

  document.documentElement.dataset.cglfInstalled = "true";

  function getStorage() {
    return globalThis.chrome?.storage?.sync;
  }

  function normalizeText(value) {
    return String(value || "")
      .replace(/\s+/g, " ")
      .trim();
  }

  function clampNumber(value, min, max, fallback) {
    const parsed = Number(value);

    if (!Number.isFinite(parsed)) {
      return fallback;
    }

    return Math.min(max, Math.max(min, parsed));
  }

  function sanitizeSettings(settings) {
    return {
      enabled: Boolean(settings.enabled),
      keepLastTurns: clampNumber(
        settings.keepLastTurns,
        2,
        40,
        DEFAULT_SETTINGS.keepLastTurns
      ),
      minCharactersToPark: clampNumber(
        settings.minCharactersToPark,
        80,
        1200,
        DEFAULT_SETTINGS.minCharactersToPark
      ),
      optimizeHeavyBlocks: Boolean(settings.optimizeHeavyBlocks),
      showBadge: Boolean(settings.showBadge)
    };
  }

  async function loadSettings() {
    const storage = getStorage();

    if (!storage) {
      return { ...DEFAULT_SETTINGS };
    }

    return new Promise((resolve) => {
      storage.get(DEFAULT_SETTINGS, (settings) => {
        resolve(sanitizeSettings(settings));
      });
    });
  }

  function getConversationRoot() {
    return document.querySelector("main") || document.body;
  }

  function getObserverRoot() {
    return document.body || document.documentElement;
  }

  function compareDocumentPosition(a, b) {
    if (a === b) {
      return 0;
    }

    return a.compareDocumentPosition(b) & Node.DOCUMENT_POSITION_PRECEDING ? 1 : -1;
  }

  // Every candidate is a descendant of root, so the walk can stop there.
  function removeNestedCandidates(candidates, root) {
    return [...candidates].filter((candidate) => {
      let ancestor = candidate.parentElement;

      while (ancestor && ancestor !== root) {
        if (candidates.has(ancestor)) {
          return false;
        }

        ancestor = ancestor.parentElement;
      }

      return true;
    });
  }

  function getConversationTurns() {
    const root = getConversationRoot();
    const candidates = new Set();
    let needsSort = false;
    const collect = (selector) => {
      root.querySelectorAll(selector).forEach((node) => {
        if (node instanceof HTMLElement) candidates.add(node);
      });
    };
    try {
      // The combined selector returns unique matches in document order.
      collect(COMBINED_MESSAGE_SELECTOR);
    } catch (_error) {
      // Some Chromium builds disable :has() in extension contexts.
      needsSort = true;
      for (const selector of MESSAGE_SELECTORS) {
        try { collect(selector); } catch (_innerError) { /* Skip unsupported selector. */ }
      }
    }
    const turns = removeNestedCandidates(candidates, root)
      .filter((node) => NON_WHITESPACE_PATTERN.test(node.textContent || ""));
    return needsSort ? turns.sort(compareDocumentPosition) : turns;
  }

  function getTurnRole(turn) {
    const roleNode = turn.querySelector("[data-message-author-role]");
    const role = roleNode?.getAttribute("data-message-author-role");

    if (role === "user") {
      return "You";
    }

    if (role === "assistant") {
      return "ChatGPT";
    }

    return "Turn";
  }

  function getTurnPreview(text) {
    if (!text) {
      return "Parked conversation turn";
    }

    return text.length > 180 ? `${text.slice(0, 177)}...` : text;
  }

  function hasSelectedText(turn) {
    const selection = window.getSelection();

    return Boolean(selection && !selection.isCollapsed && selection.containsNode(turn, true));
  }

  function isTurnInUse(turn) {
    const active = document.activeElement;
    const isParked = turn.classList.contains("cglf-parked");
    // Focus on an already parked placeholder is keyboard navigation, not use of its content.
    const isPlaceholderFocus = active === turn && isParked;

    return (
      (turn.contains(active) && !isPlaceholderFocus) ||
      (!isParked && hasSelectedText(turn)) ||
      turn.querySelector(OPEN_EDITOR_SELECTOR) !== null
    );
  }

  function containTurn(turn) {
    turn.classList.add("cglf-contained-turn");

    if (state.settings.optimizeHeavyBlocks) {
      turn.dataset.cglfOptimizeHeavyBlocks = "true";
    } else {
      delete turn.dataset.cglfOptimizeHeavyBlocks;
    }
  }

  function overrideAttribute(turn, name, value) {
    const overrides = attributeOverrides.get(turn) ?? new Map();
    const previous = overrides.get(name);
    const current = turn.getAttribute(name);
    // A value we did not apply belongs to the page, including updates made while parked.
    const original = previous && current === previous.applied ? previous.original : current;

    overrides.set(name, { original, applied: value });
    attributeOverrides.set(turn, overrides);
    turn.setAttribute(name, value);
  }

  function handleExpandedTurnBlur(event) {
    const turn = event.currentTarget;

    if (!turn.classList.contains("cglf-parked")) {
      restoreAttributes(turn, true);
    }
  }

  function restoreAttributes(turn, keepFocus = false) {
    const overrides = attributeOverrides.get(turn);

    overrides?.forEach(({ original, applied }, name) => {
      const isApplied = turn.getAttribute(name) === applied;

      // Dropping tabindex from the focused turn would lose focus, so wait until it moves on.
      // The window losing focus also fires blur; activeElement is unchanged, so this re-arms.
      if (
        keepFocus &&
        isApplied &&
        name === "tabindex" &&
        original === null &&
        document.activeElement === turn
      ) {
        turn.addEventListener("blur", handleExpandedTurnBlur, { once: true });
        return;
      }

      overrides.delete(name);

      if (!isApplied) {
        return;
      }

      if (original === null) {
        turn.removeAttribute(name);
      } else {
        turn.setAttribute(name, original);
      }
    });

    if (!overrides?.size) {
      attributeOverrides.delete(turn);
    }
  }

  function parkTurn(turn, normalizedText) {
    if (!turn.dataset.cglfPreview) {
      turn.dataset.cglfPreview = getTurnPreview(normalizedText);
    }

    turn.dataset.cglfRole = getTurnRole(turn);
    turn.classList.add("cglf-parked");
    turn.classList.remove("cglf-expanded-once");
    overrideAttribute(turn, "tabindex", "0");
    overrideAttribute(
      turn,
      "aria-label",
      `${turn.dataset.cglfRole} parked conversation turn. Press Enter to expand.`
    );
  }

  function unparkTurn(turn, rememberExpansion = false) {
    turn.classList.remove("cglf-parked");
    turn.classList.add("cglf-expanded-once");

    if (rememberExpansion) {
      turn.dataset.cglfUserExpanded = "true";
    }

    restoreAttributes(turn, true);
  }

  function resetTurn(turn) {
    restoreAttributes(turn);
    turn.classList.remove("cglf-parked", "cglf-contained-turn", "cglf-expanded-once");
    delete turn.dataset.cglfPreview;
    delete turn.dataset.cglfRole;
    delete turn.dataset.cglfUserExpanded;
    delete turn.dataset.cglfOptimizeHeavyBlocks;
  }

  function ensureBadge() {
    if (
      !state.settings.showBadge ||
      !state.settings.enabled ||
      state.stats.totalTurns === 0 ||
      state.stats.parkedTurns === 0
    ) {
      state.badge?.remove();
      state.badge = null;
      return;
    }

    if (!state.badge) {
      const badge = document.createElement("div");
      const dot = document.createElement("span");
      const label = document.createElement("span");

      badge.className = "cglf-badge";
      dot.className = "cglf-badge-dot";
      label.className = "cglf-badge-label";

      badge.append(dot, label);
      document.documentElement.append(badge);
      state.badge = badge;
    }

    const label = state.badge.querySelector(".cglf-badge-label");

    if (label) {
      label.textContent = `${state.stats.parkedTurns} parked`;
    }
  }

  function runOptimizer() {
    state.scheduled = false;

    try {
      const turns = getConversationTurns();
      const totalTurns = turns.length;
      const recentBoundary = totalTurns - state.settings.keepLastTurns;
      const minChars = state.settings.minCharactersToPark;
      let parkedTurns = 0;
      let containedTurns = 0;
      let recentProtectedTurns = 0;
      let userExpandedTurns = 0;
      let shortTurns = 0;
      let inUseTurns = 0;
      let eligiblePausedTurns = 0;

      for (let index = 0; index < totalTurns; index += 1) {
        const turn = turns[index];

        if (!state.settings.enabled) {
          resetTurn(turn);
          continue;
        }

        containTurn(turn);
        containedTurns += 1;

        const rawText = String(turn.textContent || "");
        let normalizedText = null;
        let shouldPark = false;

        if (index >= recentBoundary) {
          recentProtectedTurns += 1;
        } else if (turn.dataset.cglfUserExpanded === "true") {
          userExpandedTurns += 1;
        } else if (rawText.length < minChars) {
          shortTurns += 1;
        } else if (state.paused) {
          eligiblePausedTurns += 1;
        } else {
          normalizedText = normalizeText(rawText);

          if (normalizedText.length < minChars) {
            shortTurns += 1;
          } else if (isTurnInUse(turn)) {
            inUseTurns += 1;
          } else {
            shouldPark = true;
          }
        }

        if (shouldPark) {
          parkTurn(turn, normalizedText);
          parkedTurns += 1;
        } else {
          unparkTurn(turn);
        }
      }

      state.stats = {
        totalTurns,
        parkedTurns,
        containedTurns,
        recentProtectedTurns,
        userExpandedTurns,
        shortTurns,
        inUseTurns,
        eligiblePausedTurns,
        lastRunAt: new Date().toISOString()
      };

      ensureBadge();
    } catch (error) {
      console.warn("[ChatGPT Thread Lite] Optimizer skipped a run.", error);
    }
  }

  function scheduleOptimizer() {
    if (state.scheduled) {
      return;
    }

    state.scheduled = true;
    window.requestAnimationFrame(runOptimizer);
  }

  function expandAll() {
    getConversationTurns().forEach((turn) => {
      unparkTurn(turn, true);
    });

    scheduleOptimizer();
  }

  function handleTurnActivation(event) {
    const turn = event.target instanceof Element ? event.target.closest(".cglf-parked") : null;

    if (!turn) {
      return;
    }

    if (event.type === "keydown" && !["Enter", " "].includes(event.key)) {
      return;
    }

    event.preventDefault();
    unparkTurn(turn, true);
    scheduleOptimizer();
  }

  function getStatus() {
    return {
      settings: state.settings,
      stats: state.stats,
      paused: state.paused
    };
  }

  function handleMessages(message, _sender, sendResponse) {
    if (message?.type === "CGLF_GET_STATUS") {
      sendResponse(getStatus());
      return true;
    }

    if (message?.type === "CGLF_APPLY_SETTINGS") {
      state.settings = sanitizeSettings({ ...state.settings, ...message.settings });
      scheduleOptimizer();
      sendResponse(getStatus());
      return true;
    }

    if (message?.type === "CGLF_SET_PAUSED") {
      state.paused = message.paused === true;
      // Run now so the reply carries the resulting counts, not the previous ones.
      runOptimizer();
      sendResponse(getStatus());
      return true;
    }

    if (message?.type === "CGLF_EXPAND_ALL") {
      expandAll();
      sendResponse(getStatus());
      return true;
    }

    if (message?.type === "CGLF_RUN_NOW") {
      scheduleOptimizer();
      sendResponse(getStatus());
      return true;
    }

    return false;
  }

  async function start() {
    state.settings = await loadSettings();

    document.addEventListener("click", handleTurnActivation, true);
    document.addEventListener("keydown", handleTurnActivation, true);

    globalThis.chrome?.runtime?.onMessage?.addListener(handleMessages);
    globalThis.chrome?.storage?.onChanged?.addListener((changes, areaName) => {
      if (areaName !== "sync") {
        return;
      }

      const nextSettings = { ...state.settings };

      Object.keys(DEFAULT_SETTINGS).forEach((key) => {
        if (changes[key]) {
          nextSettings[key] = changes[key].newValue;
        }
      });

      state.settings = sanitizeSettings(nextSettings);
      scheduleOptimizer();
    });

    state.observer = new MutationObserver(scheduleOptimizer);
    state.observer.observe(getObserverRoot(), {
      childList: true,
      subtree: true
    });

    scheduleOptimizer();
  }

  start();
})();
