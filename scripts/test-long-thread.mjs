import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { extname, join, normalize, resolve } from "node:path";

const root = resolve(".");
const host = "127.0.0.1";
const edgeCandidates = [
  process.env.EDGE_PATH,
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe"
].filter(Boolean);
const useHeadless = process.env.CGLF_HEADLESS !== "0";
const fixtureTurns = Math.min(
  1000,
  Math.max(20, Number(process.env.CGLF_FIXTURE_TURNS || 240))
);

const contentTypes = new Map([
  [".css", "text/css; charset=utf-8"],
  [".html", "text/html; charset=utf-8"],
  [".js", "text/javascript; charset=utf-8"],
  [".json", "application/json; charset=utf-8"]
]);

function assert(condition, message) {
  if (!condition) {
    throw new Error(message);
  }
}

function sleep(ms) {
  return new Promise((resolveSleep) => {
    setTimeout(resolveSleep, ms);
  });
}

function findEdge() {
  const edgePath = edgeCandidates.find((candidate) => existsSync(candidate));

  if (!edgePath) {
    throw new Error("Microsoft Edge was not found. Set EDGE_PATH to a Chromium-compatible browser.");
  }

  return edgePath;
}

function resolveRequestPath(url) {
  const parsedUrl = new URL(url, "http://localhost");
  const decodedPath = decodeURIComponent(parsedUrl.pathname);
  const safePath = normalize(decodedPath).replace(/^(\.\.[/\\])+/, "");
  const filePath = resolve(join(root, safePath));

  if (!filePath.startsWith(root)) {
    return null;
  }

  return decodedPath.endsWith("/") ? join(filePath, "index.html") : filePath;
}

function startStaticServer() {
  const server = createServer(async (request, response) => {
    const filePath = resolveRequestPath(request.url || "/");

    if (!filePath) {
      response.writeHead(403);
      response.end("Forbidden");
      return;
    }

    try {
      const body = await readFile(filePath);
      response.writeHead(200, {
        "Content-Type": contentTypes.get(extname(filePath)) || "application/octet-stream"
      });
      response.end(body);
    } catch (_error) {
      response.writeHead(404);
      response.end("Not found");
    }
  });

  return new Promise((resolveServer, reject) => {
    server.once("error", reject);
    server.listen(0, host, () => {
      const address = server.address();
      resolveServer({
        origin: `http://${host}:${address.port}`,
        close: () =>
          new Promise((resolveClose) => {
            server.close(resolveClose);
          })
      });
    });
  });
}

async function fetchJson(url, timeoutMs = 10_000) {
  const startedAt = Date.now();
  let lastError;

  while (Date.now() - startedAt < timeoutMs) {
    try {
      const response = await fetch(url);

      if (response.ok) {
        return response.json();
      }

      lastError = new Error(`HTTP ${response.status}`);
    } catch (error) {
      lastError = error;
    }

    await sleep(100);
  }

  throw lastError || new Error(`Timed out fetching ${url}`);
}

function connect(webSocketDebuggerUrl) {
  const socket = new WebSocket(webSocketDebuggerUrl);
  let nextId = 1;
  const pending = new Map();

  socket.addEventListener("message", (event) => {
    const message = JSON.parse(event.data);

    if (!message.id || !pending.has(message.id)) {
      return;
    }

    const { resolve: resolvePending, reject } = pending.get(message.id);
    pending.delete(message.id);

    if (message.error) {
      reject(new Error(message.error.message));
    } else {
      resolvePending(message.result);
    }
  });

  return new Promise((resolveSocket, reject) => {
    socket.addEventListener("open", () => {
      resolveSocket({
        send(method, params = {}) {
          const id = nextId;
          nextId += 1;

          socket.send(JSON.stringify({ id, method, params }));

          return new Promise((resolveMethod, rejectMethod) => {
            const timeout = setTimeout(() => {
              pending.delete(id);
              rejectMethod(new Error(`Timed out waiting for CDP method ${method}.`));
            }, 10_000);

            pending.set(id, {
              resolve(value) {
                clearTimeout(timeout);
                resolveMethod(value);
              },
              reject(error) {
                clearTimeout(timeout);
                rejectMethod(error);
              }
            });
          });
        },
        close() {
          socket.close();
        }
      });
    });
    socket.addEventListener("error", reject);
  });
}

async function evaluate(client, expression) {
  const result = await client.send("Runtime.evaluate", {
    expression,
    returnByValue: true,
    awaitPromise: true
  });

  if (result.exceptionDetails) {
    const description = result.exceptionDetails.exception?.description;
    const value = result.exceptionDetails.exception?.value;
    throw new Error(description || value || result.exceptionDetails.text || "Browser evaluation failed.");
  }

  return result.result.value;
}

async function waitFor(client, expression, timeoutMs = 10_000) {
  const startedAt = Date.now();
  let value;

  while (Date.now() - startedAt < timeoutMs) {
    value = await evaluate(client, expression);

    if (value) {
      return value;
    }

    await sleep(100);
  }

  throw new Error(`Timed out waiting for: ${expression}`);
}

function readStatsExpression() {
  return `(() => {
    const turns = Array.from(document.querySelectorAll('[data-testid^="conversation-turn-"]'));
    const parked = Array.from(document.querySelectorAll('.cglf-parked'));
    const contained = Array.from(document.querySelectorAll('.cglf-contained-turn'));
    const badge = document.querySelector('.cglf-badge-label');
    const firstParked = parked[0];

    return {
      installed: document.documentElement.dataset.cglfInstalled === 'true',
      totalTurns: turns.length,
      parkedTurns: parked.length,
      containedTurns: contained.length,
      badgeText: badge ? badge.textContent : null,
      firstParkedId: firstParked ? firstParked.dataset.testid : null,
      firstParkedRole: firstParked ? firstParked.dataset.cglfRole : null,
      firstParkedPreviewLength: firstParked?.dataset.cglfPreview?.length || 0,
      lastTenParked: turns.slice(-10).filter((turn) => turn.classList.contains('cglf-parked')).length,
      addButtonExists: Boolean(document.querySelector('#add-turn'))
    };
  })()`;
}

function readPopupExpression() {
  return `(() => {
    const doc = document.querySelector('#popup-frame')?.contentDocument;
    const button = doc?.querySelector('#togglePause');
    const text = (selector) => doc?.querySelector(selector)?.textContent.trim();

    return {
      status: text('#status'),
      pill: text('#statePill'),
      preset: text('#presetBadge'),
      pauseLabel: text('#togglePause'),
      pauseDisabled: button?.disabled,
      pauseFocused: Boolean(button) && doc.activeElement === button,
      expandDisabled: doc?.querySelector('#expandAll')?.disabled,
      enabled: doc?.querySelector('#enabled')?.checked,
      parkedTurns: document.querySelectorAll('.cglf-parked').length,
      diagOpen: Boolean(doc?.querySelector('#diagnosticsPanel')?.open),
      diagTag: text('#diagnosticsTag'),
      diagReason: text('#diagnosticsReason'),
      diagListHidden: Boolean(doc?.querySelector('#diagnosticsList')?.hidden),
      diagContained: text('#diagContained'),
      diagRecent: text('#diagRecent'),
      diagShort: text('#diagShort'),
      diagExpanded: text('#diagExpanded'),
      diagInUse: text('#diagInUse'),
      diagInUseHidden: Boolean(doc?.querySelector('#diagInUseRow')?.hidden),
      diagEligiblePaused: text('#diagEligiblePaused'),
      diagEligiblePausedHidden: Boolean(doc?.querySelector('#diagEligiblePausedRow')?.hidden)
    };
  })()`;
}

function clickPopupExpression(selector) {
  return `(() => {
    const control = document.querySelector('#popup-frame').contentDocument.querySelector('${selector}');
    control.focus();
    control.click();
  })()`;
}

async function waitForPopupStatus(client, status) {
  await waitFor(client, `${readPopupExpression()}.status === ${JSON.stringify(status)}`);
  return evaluate(client, readPopupExpression());
}

async function run() {
  const server = await startStaticServer();
  const port = 9333 + Math.floor(Math.random() * 400);
  const profileDir = resolve(root, ".test-profiles", `long-thread-${Date.now()}`);
  const edgePath = findEdge();
  let browserProcess;
  let browserClient;
  let pageClient;

  await mkdir(profileDir, { recursive: true });

  try {
    console.log(`Serving demo from ${server.origin}/demo/index.html`);
    console.log(`Launching Edge on remote debugging port ${port}`);

    const browserArgs = [
      "--disable-gpu",
      "--no-first-run",
      "--no-default-browser-check",
      `--user-data-dir=${profileDir}`,
      `--remote-debugging-port=${port}`,
      "--remote-allow-origins=*",
      "about:blank"
    ];

    if (useHeadless) {
      browserArgs.unshift("--headless=new");
    }

    browserProcess = spawn(edgePath, browserArgs, {
      stdio: "ignore"
    });

    browserProcess.once("exit", (code, signal) => {
      if (code !== null && code !== 0) {
        console.error(`Edge exited with code ${code}.`);
      }

      if (signal) {
        console.error(`Edge exited with signal ${signal}.`);
      }
    });

    const version = await fetchJson(`http://${host}:${port}/json/version`);
    browserClient = await connect(version.webSocketDebuggerUrl);
    const demoUrl = `${server.origin}/demo/index.html?turns=${fixtureTurns}`;
    const defaultParkedTurns = fixtureTurns - 10;
    const aggressiveParkedTurns = fixtureTurns - 5;
    const appendedTurns = fixtureTurns + 1;
    const appendedAggressiveParkedTurns = appendedTurns - 5;
    console.log(`Opening ${demoUrl}`);
    const { targetId } = await browserClient.send("Target.createTarget", {
      url: demoUrl
    });

    const targets = await fetchJson(`http://${host}:${port}/json`);
    const target = targets.find((item) => item.id === targetId);
    assert(target, "Created browser target was not found.");

    pageClient = await connect(target.webSocketDebuggerUrl);
    await pageClient.send("Runtime.enable");
    await pageClient.send("Page.enable");

    console.log("Waiting for extension optimizer to run");
    await waitFor(pageClient, "document.readyState === 'complete'");
    await waitFor(pageClient, "document.documentElement.dataset.cglfInstalled === 'true'");
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${defaultParkedTurns}`);

    console.log("Checking default optimization state");
    const initial = await evaluate(pageClient, readStatsExpression());
    assert(initial.totalTurns === fixtureTurns, `Expected ${fixtureTurns} turns, got ${initial.totalTurns}.`);
    assert(initial.parkedTurns === defaultParkedTurns, `Expected ${defaultParkedTurns} parked turns, got ${initial.parkedTurns}.`);
    assert(initial.containedTurns === fixtureTurns, `Expected ${fixtureTurns} contained turns, got ${initial.containedTurns}.`);
    assert(initial.badgeText === `${defaultParkedTurns} parked`, `Expected badge "${defaultParkedTurns} parked", got ${initial.badgeText}.`);
    assert(initial.firstParkedRole === "ChatGPT", `Expected first parked role ChatGPT, got ${initial.firstParkedRole}.`);
    assert(initial.firstParkedPreviewLength > 80, "Expected parked turn preview text.");
    assert(initial.lastTenParked === 0, `Expected newest 10 turns to stay live, got ${initial.lastTenParked} parked.`);
    assert(initial.addButtonExists, "Expected the demo Add turn button.");

    console.log("Checking click-to-expand behavior");
    await evaluate(pageClient, `document.querySelector('.cglf-parked').click()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${defaultParkedTurns - 1}`);
    await waitFor(pageClient, `document.querySelector('.cglf-badge-label')?.textContent === '${defaultParkedTurns - 1} parked'`);

    const afterExpandOne = await evaluate(pageClient, readStatsExpression());
    assert(afterExpandOne.parkedTurns === defaultParkedTurns - 1, `Expected ${defaultParkedTurns - 1} parked turns after expanding one, got ${afterExpandOne.parkedTurns}.`);
    assert(afterExpandOne.badgeText === `${defaultParkedTurns - 1} parked`, `Expected badge "${defaultParkedTurns - 1} parked", got ${afterExpandOne.badgeText}.`);

    console.log("Checking disabled state");
    await evaluate(pageClient, `chrome.storage.sync.set({ enabled: false })`);
    await waitFor(pageClient, "document.querySelectorAll('.cglf-parked').length === 0");

    const disabled = await evaluate(pageClient, readStatsExpression());
    assert(disabled.containedTurns === 0, `Expected containment removed when disabled, got ${disabled.containedTurns}.`);
    assert(disabled.badgeText === null, `Expected badge hidden when disabled, got ${disabled.badgeText}.`);

    console.log("Checking aggressive settings");
    await evaluate(pageClient, `chrome.storage.sync.set({ enabled: true, keepLastTurns: 5, minCharactersToPark: 80 })`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${aggressiveParkedTurns}`);

    const aggressive = await evaluate(pageClient, readStatsExpression());
    assert(aggressive.parkedTurns === aggressiveParkedTurns, `Expected ${aggressiveParkedTurns} parked turns with aggressive settings, got ${aggressive.parkedTurns}.`);
    assert(aggressive.badgeText === `${aggressiveParkedTurns} parked`, `Expected badge "${aggressiveParkedTurns} parked", got ${aggressive.badgeText}.`);

    console.log("Checking dynamic appended turns");
    await evaluate(pageClient, `document.querySelector('#add-turn').click()`);
    await waitFor(pageClient, `document.querySelectorAll('[data-testid^="conversation-turn-"]').length === ${appendedTurns}`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${appendedAggressiveParkedTurns}`);

    const afterAppend = await evaluate(pageClient, readStatsExpression());
    assert(afterAppend.totalTurns === appendedTurns, `Expected ${appendedTurns} turns after append, got ${afterAppend.totalTurns}.`);
    assert(afterAppend.parkedTurns === appendedAggressiveParkedTurns, `Expected ${appendedAggressiveParkedTurns} parked turns after append, got ${afterAppend.parkedTurns}.`);

    console.log("Checking runtime Expand all message");
    await evaluate(pageClient, `window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_EXPAND_ALL' })`);
    await waitFor(pageClient, "document.querySelectorAll('.cglf-parked').length === 0");
    await waitFor(pageClient, "document.querySelector('.cglf-badge-label') === null");

    const expandedAll = await evaluate(pageClient, readStatsExpression());
    assert(expandedAll.containedTurns === appendedTurns, `Expected ${appendedTurns} contained turns after expand all, got ${expandedAll.containedTurns}.`);
    assert(expandedAll.badgeText === null, `Expected badge hidden after expand all, got ${expandedAll.badgeText}.`);

    console.log("Checking attribute restoration, in-use turns, and nested candidates");
    await evaluate(pageClient, `chrome.storage.sync.set({ enabled: false })`);
    await waitFor(pageClient, "document.querySelectorAll('.cglf-contained-turn').length === 0");
    await evaluate(pageClient, `(() => {
      const turns = Array.from(document.querySelector('#conversation').children);
      const live = turns[turns.length - 1];
      const button = document.createElement('button');
      const draft = document.createElement('textarea');
      const outer = document.createElement('div');
      const inner = document.createElement('div');

      turns[0].setAttribute('aria-label', 'Original label');
      turns[0].setAttribute('tabindex', '-1');
      turns[1].setAttribute('aria-label', '');
      live.setAttribute('aria-label', 'Live label');
      live.setAttribute('tabindex', '0');

      button.textContent = 'Fixture action';
      turns[3].append(button);
      turns[4].append(draft);

      outer.dataset.testid = 'conversation-turn-nested-outer';
      inner.dataset.testid = 'conversation-turn-nested-inner';
      inner.textContent = 'Nested fixture text. '.repeat(20);
      outer.append(inner);
      turns[5].append(outer);

      window.__cglfFixture = {
        turns,
        live,
        nested: [outer, inner],
        snapshot: () => JSON.stringify(turns.map((turn) => [
          turn.getAttribute('aria-label'),
          turn.getAttribute('tabindex'),
          turn.innerHTML
        ]))
      };
      window.__cglfFixture.before = window.__cglfFixture.snapshot();
      button.focus();
    })()`);

    // The focused turn and the turn with an open draft both stay live.
    await evaluate(pageClient, `chrome.storage.sync.set({ enabled: true })`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${appendedAggressiveParkedTurns - 2}`);

    const inUse = await evaluate(pageClient, `(() => {
      const { turns, live, nested } = window.__cglfFixture;
      const isParked = (turn) => turn.classList.contains('cglf-parked');

      return {
        labelledParked: isParked(turns[0]),
        parkedLabel: turns[0].getAttribute('aria-label'),
        parkedTabindex: turns[0].getAttribute('tabindex'),
        focusedParked: isParked(turns[3]),
        draftParked: isParked(turns[4]),
        nestedOwnerParked: isParked(turns[5]),
        nestedTouched: nested.some((node) => node.className !== ''),
        liveLabel: live.getAttribute('aria-label'),
        liveTabindex: live.getAttribute('tabindex')
      };
    })()`);
    assert(inUse.labelledParked, "Expected the labelled turn to be parked.");
    assert(inUse.parkedLabel.includes("Press Enter to expand"), `Unexpected parked label: ${inUse.parkedLabel}.`);
    assert(inUse.parkedTabindex === "0", `Expected parked tabindex 0, got ${inUse.parkedTabindex}.`);
    assert(!inUse.focusedParked, "Expected the focused turn to stay live.");
    assert(!inUse.draftParked, "Expected the turn with an open editor to stay live.");
    assert(inUse.nestedOwnerParked, "Expected the outermost nested candidate to be parked.");
    assert(!inUse.nestedTouched, "Expected nested candidates to be ignored.");
    assert(inUse.liveLabel === "Live label", `Expected live aria-label to survive, got ${inUse.liveLabel}.`);
    assert(inUse.liveTabindex === "0", `Expected live tabindex to survive, got ${inUse.liveTabindex}.`);

    // Moving focus to a placeholder releases the old turn without expanding the placeholder.
    await evaluate(pageClient, `(() => {
      const { turns } = window.__cglfFixture;
      turns[2].focus();
      turns[6].setAttribute('aria-label', 'Updated while parked');
      return window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_RUN_NOW' });
    })()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${appendedAggressiveParkedTurns - 1}`);

    const expanded = await evaluate(pageClient, `(() => {
      const { turns } = window.__cglfFixture;
      const read = (turn) => [turn.getAttribute('aria-label'), turn.getAttribute('tabindex')];
      const placeholderParked = turns[2].classList.contains('cglf-parked');
      const placeholderFocused = document.activeElement === turns[2];

      turns[0].dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
      turns[1].click();

      return { placeholderParked, placeholderFocused, labelled: read(turns[0]), emptyLabel: read(turns[1]) };
    })()`);
    assert(expanded.placeholderParked && expanded.placeholderFocused, "Expected a focused placeholder to stay parked and focused.");
    assert(
      JSON.stringify(expanded.labelled) === JSON.stringify(["Original label", "-1"]),
      `Expected original attributes after expand, got ${JSON.stringify(expanded.labelled)}.`
    );
    assert(
      JSON.stringify(expanded.emptyLabel) === JSON.stringify(["", null]),
      `Expected empty aria-label and no tabindex after expand, got ${JSON.stringify(expanded.emptyLabel)}.`
    );

    await evaluate(pageClient, `chrome.storage.sync.set({ enabled: false })`);
    await waitFor(pageClient, "document.querySelectorAll('.cglf-contained-turn').length === 0");

    const restored = await evaluate(pageClient, `(() => {
      const { turns, before, snapshot } = window.__cglfFixture;
      const updatedLabel = turns[6].getAttribute('aria-label');

      turns[6].removeAttribute('aria-label');
      return { updatedLabel, matches: snapshot() === before };
    })()`);
    assert(restored.updatedLabel === "Updated while parked", `Expected the page's own label update to survive, got ${restored.updatedLabel}.`);
    assert(restored.matches, "Expected attributes and content to match the original after disable.");

    console.log("Checking per-tab pause and resume");
    await evaluate(pageClient, `(() => {
      document.activeElement.blur();
      window.__cglfFixture.turns[4].querySelector('textarea').remove();
      return chrome.storage.sync.set({ enabled: true });
    })()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${appendedAggressiveParkedTurns}`);
    await evaluate(pageClient, `window.__cglfFixture.turns[0].click()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${appendedAggressiveParkedTurns - 1}`);

    const paused = await evaluate(pageClient, `(async () => {
      const { turns, live } = window.__cglfFixture;
      const selection = window.getSelection();
      const readStorage = async () => JSON.stringify(await chrome.storage.sync.get(null));
      const storageBefore = await readStorage();

      turns[2].focus();
      selection.selectAllChildren(live.querySelector('p'));
      const selectedBefore = selection.getRangeAt(0).toString();
      const response = await window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_SET_PAUSED', paused: true });

      return {
        response,
        parkedTurns: document.querySelectorAll('.cglf-parked').length,
        hiddenContent: turns.filter((turn) => getComputedStyle(turn.firstElementChild).display === 'none').length,
        badgeExists: document.querySelector('.cglf-badge') !== null,
        focusKept: document.activeElement === turns[2],
        focusedLabel: turns[2].getAttribute('aria-label'),
        selectionKept: selectedBefore.length > 0 && selection.getRangeAt(0).toString() === selectedBefore,
        storageUnchanged: await readStorage() === storageBefore
      };
    })()`);
    assert(paused.response.paused === true, "Expected the pause reply to report paused.");
    assert(paused.response.settings.enabled === true, "Expected pause to leave the global toggle on.");
    assert(paused.response.stats.parkedTurns === 0, `Expected the pause reply to report 0 parked, got ${paused.response.stats.parkedTurns}.`);
    assert(paused.response.stats.eligiblePausedTurns === appendedTurns - 5 - 1, `Expected eligiblePausedTurns to reflect paused eligible turns, got ${paused.response.stats.eligiblePausedTurns}.`);
    assert(paused.response.stats.userExpandedTurns === 1, `Expected 1 user-expanded turn while paused, got ${paused.response.stats.userExpandedTurns}.`);
    assert(paused.response.stats.recentProtectedTurns === 5, `Expected 5 recent protected turns while paused, got ${paused.response.stats.recentProtectedTurns}.`);
    assert(
      paused.response.stats.parkedTurns +
        paused.response.stats.recentProtectedTurns +
        paused.response.stats.userExpandedTurns +
        paused.response.stats.shortTurns +
        paused.response.stats.inUseTurns +
        paused.response.stats.eligiblePausedTurns ===
        paused.response.stats.totalTurns,
      "Expected paused diagnostic breakdown counts to sum to totalTurns."
    );
    assert(
      Object.entries(paused.response.stats).every(
        ([key, value]) => key === "lastRunAt" || typeof value === "number"
      ),
      "Expected diagnostics stats payload to contain only numeric counts and lastRunAt."
    );
    assert(paused.parkedTurns === 0, `Expected 0 parked turns while paused, got ${paused.parkedTurns}.`);
    assert(paused.hiddenContent === 0, `Expected no hidden turn content while paused, got ${paused.hiddenContent}.`);
    assert(!paused.badgeExists, "Expected the badge hidden while paused.");
    assert(paused.focusKept, "Expected focus to stay on the restored turn.");
    assert(paused.focusedLabel === null, `Expected the placeholder label removed, got ${paused.focusedLabel}.`);
    assert(paused.selectionKept, "Expected the text selection to survive pausing.");
    assert(paused.storageUnchanged, "Expected pausing not to write storage.");

    // The temporary tabindex goes away once focus leaves the restored turn.
    await evaluate(pageClient, `(() => {
      window.__cglfFixture.turns[2].blur();
      return window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_RUN_NOW' });
    })()`);
    await waitFor(pageClient, `window.__cglfFixture.turns[2].getAttribute('tabindex') === null`);

    // New turns and changed settings are processed, but nothing parks until resume.
    const pausedTotalTurns = appendedTurns + 1;
    await evaluate(pageClient, `document.querySelector('#add-turn').click()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-contained-turn').length === ${pausedTotalTurns}`);
    const parkedWhilePaused = await evaluate(pageClient, `(async () => {
      await chrome.storage.sync.set({ keepLastTurns: 8 });
      await new Promise((done) => requestAnimationFrame(() => requestAnimationFrame(done)));
      return document.querySelectorAll('.cglf-parked').length;
    })()`);
    assert(parkedWhilePaused === 0, `Expected no parking while paused, got ${parkedWhilePaused}.`);

    const resumed = await evaluate(pageClient, `(async () => {
      const { turns } = window.__cglfFixture;
      const isParked = (turn) => turn.classList.contains('cglf-parked');

      window.getSelection().selectAllChildren(turns[1].querySelector('p'));
      const response = await window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_SET_PAUSED', paused: false });

      return {
        response,
        parkedTurns: document.querySelectorAll('.cglf-parked').length,
        userExpandedParked: isParked(turns[0]),
        selectedParked: isParked(turns[1])
      };
    })()`);
    assert(resumed.response.paused === false, "Expected the resume reply to report not paused.");
    assert(!resumed.userExpandedParked, "Expected a user-expanded turn to stay expanded after resume.");
    assert(!resumed.selectedParked, "Expected a turn with selected text to stay live on resume.");
    assert(resumed.parkedTurns === pausedTotalTurns - 10, `Expected ${pausedTotalTurns - 10} parked turns after resume, got ${resumed.parkedTurns}.`);
    assert(resumed.response.stats.recentProtectedTurns === 8, `Expected 8 recent protected turns after resume, got ${resumed.response.stats.recentProtectedTurns}.`);
    assert(resumed.response.stats.userExpandedTurns === 1, `Expected 1 user-expanded turn after resume, got ${resumed.response.stats.userExpandedTurns}.`);
    assert(resumed.response.stats.inUseTurns === 1, `Expected 1 in-use turn after resume, got ${resumed.response.stats.inUseTurns}.`);
    assert(resumed.response.stats.eligiblePausedTurns === 0, `Expected 0 eligiblePausedTurns after resume, got ${resumed.response.stats.eligiblePausedTurns}.`);
    assert(
      resumed.response.stats.parkedTurns +
        resumed.response.stats.recentProtectedTurns +
        resumed.response.stats.userExpandedTurns +
        resumed.response.stats.shortTurns +
        resumed.response.stats.inUseTurns +
        resumed.response.stats.eligiblePausedTurns ===
        resumed.response.stats.totalTurns,
      "Expected resumed diagnostic breakdown counts to sum to totalTurns."
    );

    await evaluate(pageClient, `(() => {
      window.getSelection().removeAllRanges();
      return window.__cglfDemo.sendRuntimeMessage({ type: 'CGLF_RUN_NOW' });
    })()`);
    await waitFor(pageClient, `document.querySelectorAll('.cglf-parked').length === ${pausedTotalTurns - 9}`);

    console.log("Checking popup pause control and reload reset");
    const popupUrl = `${server.origin}/demo/popup.html?turns=${fixtureTurns}`;
    const activeStatus = `${defaultParkedTurns} parked of ${fixtureTurns} turns`;
    const pausedStatus = `Paused in this tab · ${fixtureTurns} turns live`;
    await pageClient.send("Page.navigate", { url: popupUrl });

    const popupActive = await waitForPopupStatus(pageClient, activeStatus);
    assert(popupActive.pill === "Active", `Expected Active pill, got ${popupActive.pill}.`);
    assert(popupActive.pauseLabel === "Pause in this tab", `Unexpected pause label: ${popupActive.pauseLabel}.`);
    assert(!popupActive.pauseDisabled && !popupActive.expandDisabled, "Expected popup actions enabled when connected.");
    assert(!popupActive.diagOpen, "Expected diagnostics panel collapsed by default.");
    assert(popupActive.diagTag === "Active", `Expected Active diagnostics tag, got ${popupActive.diagTag}.`);
    assert(!popupActive.diagListHidden, "Expected diagnostics breakdown list available in Active state.");
    assert(popupActive.diagContained === `${fixtureTurns} turns`, `Expected ${fixtureTurns} contained turns, got ${popupActive.diagContained}.`);
    assert(popupActive.diagRecent === "10", `Expected 10 recent protected turns, got ${popupActive.diagRecent}.`);
    assert(popupActive.diagShort === "0", `Expected 0 short turns, got ${popupActive.diagShort}.`);
    assert(popupActive.diagExpanded === "0", `Expected 0 manually expanded turns, got ${popupActive.diagExpanded}.`);
    assert(popupActive.diagInUse === "0" && !popupActive.diagInUseHidden, "Expected in-use row visible while active.");
    assert(popupActive.diagEligiblePausedHidden, "Expected paused-eligible row hidden while active.");

    await evaluate(pageClient, clickPopupExpression("#diagnosticsPanel > summary"));
    const popupDiagOpen = await evaluate(pageClient, readPopupExpression());
    assert(popupDiagOpen.diagOpen, "Expected clicking diagnostics summary to open the panel.");

    await evaluate(pageClient, clickPopupExpression("#togglePause"));
    const popupPaused = await waitForPopupStatus(pageClient, pausedStatus);
    assert(popupPaused.pill === "Tab paused", `Expected Tab paused pill, got ${popupPaused.pill}.`);
    assert(popupPaused.pauseLabel === "Resume in this tab", `Unexpected resume label: ${popupPaused.pauseLabel}.`);
    assert(popupPaused.pauseFocused && !popupPaused.pauseDisabled, "Expected the pause button to keep focus and stay enabled.");
    assert(popupPaused.expandDisabled, "Expected Expand all disabled while paused.");
    assert(popupPaused.enabled && popupPaused.preset === "Balanced", "Expected global toggle and preset unchanged by pause.");
    assert(popupPaused.parkedTurns === 0, `Expected 0 parked turns from popup pause, got ${popupPaused.parkedTurns}.`);
    assert(popupPaused.diagTag === "Paused", `Expected Paused diagnostics tag, got ${popupPaused.diagTag}.`);
    assert(!popupPaused.diagListHidden, "Expected diagnostics breakdown visible while paused.");
    assert(popupPaused.diagInUseHidden, "Expected in-use row hidden while paused.");
    assert(!popupPaused.diagEligiblePausedHidden && popupPaused.diagEligiblePaused === String(defaultParkedTurns), `Expected ${defaultParkedTurns} turns held live by pause, got ${popupPaused.diagEligiblePaused}.`);

    const popupStorage = await evaluate(pageClient, `chrome.storage.sync.get(null).then(JSON.stringify)`);
    assert(popupStorage === "{}", `Expected popup pause not to write storage, got ${popupStorage}.`);

    // The master toggle disables the control without clearing the tab's pause.
    await evaluate(pageClient, clickPopupExpression("#enabled"));
    const popupOff = await waitForPopupStatus(pageClient, `Off · ${fixtureTurns} turns live`);
    assert(popupOff.pill === "Off" && popupOff.pauseDisabled, "Expected pause unavailable while the optimizer is off.");
    assert(popupOff.diagTag === "Off" && popupOff.diagListHidden, "Expected Off diagnostics state with breakdown hidden.");
    await evaluate(pageClient, clickPopupExpression("#enabled"));
    const popupBackOn = await waitForPopupStatus(pageClient, pausedStatus);
    assert(popupBackOn.parkedTurns === 0 && !popupBackOn.pauseDisabled, "Expected the tab to stay paused after toggling the optimizer.");

    await evaluate(pageClient, clickPopupExpression("#togglePause"));
    const popupResumed = await waitForPopupStatus(pageClient, activeStatus);
    assert(popupResumed.parkedTurns === defaultParkedTurns, `Expected ${defaultParkedTurns} parked turns after popup resume, got ${popupResumed.parkedTurns}.`);

    await evaluate(pageClient, `window.__cglfDemo.setTabMode('not-chatgpt')`);
    await evaluate(pageClient, clickPopupExpression("#runNow"));
    const popupUnavailable = await waitForPopupStatus(pageClient, "Open ChatGPT to connect");
    assert(popupUnavailable.pauseDisabled, "Expected pause unavailable on a non-ChatGPT tab.");
    assert(popupUnavailable.diagTag === "Disconnected" && popupUnavailable.diagListHidden, "Expected Disconnected diagnostics state with breakdown hidden.");

    await evaluate(pageClient, `window.__cglfDemo.setTabMode('connected')`);
    await evaluate(pageClient, clickPopupExpression("#runNow"));
    await waitForPopupStatus(pageClient, activeStatus);
    await evaluate(pageClient, clickPopupExpression("#togglePause"));
    await waitForPopupStatus(pageClient, pausedStatus);

    // Navigating to the same URL loads a fresh document, as a reload does.
    await pageClient.send("Page.navigate", { url: popupUrl });
    const popupReloaded = await waitForPopupStatus(pageClient, activeStatus);
    assert(popupReloaded.pauseLabel === "Pause in this tab", "Expected a page reload to clear the pause.");
    assert(popupReloaded.parkedTurns === defaultParkedTurns, `Expected ${defaultParkedTurns} parked turns after reload, got ${popupReloaded.parkedTurns}.`);

    console.log("Long-thread simulation passed.");
    console.log(JSON.stringify({
      initial,
      afterExpandOne,
      disabled,
      aggressive,
      afterAppend,
      expandedAll,
      inUse,
      expanded,
      restored,
      paused,
      resumed,
      popupPaused,
      popupReloaded
    }, null, 2));
  } finally {
    pageClient?.close();

    if (browserClient) {
      try {
        await Promise.race([
          browserClient.send("Browser.close"),
          sleep(2_000)
        ]);
      } catch (_error) {
        // Browser may already be closed.
      }

      browserClient.close();
    }

    browserProcess?.kill();
    await server.close();

    if (profileDir.startsWith(resolve(root, ".test-profiles"))) {
      try {
        await rm(profileDir, {
          recursive: true,
          force: true
        });
      } catch (error) {
        if (error.code !== "EBUSY") {
          throw error;
        }

        console.warn(`Skipped locked temporary browser profile: ${profileDir}`);
      }
    }
  }
}

await run();
