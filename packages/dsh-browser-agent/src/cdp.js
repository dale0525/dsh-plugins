/**
 * CDP attachment to the user's own Chrome.
 *
 * The plugin attaches to a browser the user started with
 * `--remote-debugging-port`; it never launches one and never closes one. That
 * distinction is load-bearing twice over: a launched browser cannot carry login
 * state (launch mode hard-codes `--isolated`, whose documented meaning is
 * "do not save the profile to disk"), and closing the connection at the end of
 * a run must leave the user's windows and tabs untouched.
 *
 * Attaching through Playwright hides *where* a failure happened: its
 * `connectOverCDP` wraps the HTTP, WebSocket and per-page CDP handshakes in one
 * deadline and rethrows a bare "Timeout Nms exceeded". A dead tab renderer and
 * a wrong start command look identical. {@link diagnoseCdp} therefore re-probes
 * the endpoint in layers on the failure path only, so the message names the
 * stage that actually broke instead of always suggesting a restart.
 *
 * @module @logictan/dsh-browser-agent/cdp
 */
import { chromium } from 'playwright-core';

/** Default CDP endpoint; the dedicated-profile Chrome listens here. */
export const DEFAULT_ENDPOINT = 'http://127.0.0.1:9222';

/** How long a connection attempt may take before it is reported as unreachable. */
const CONNECT_TIMEOUT_MS = 10_000;

/** How long each diagnostic HTTP/WebSocket handshake probe may take. */
const PROBE_TIMEOUT_MS = 2_000;

/** How long each diagnostic CDP command may take before the stage is called dead. */
const CDP_PROBE_TIMEOUT_MS = 1_500;

/** How long opening a tab may take; a hung browser never returns from it. */
const NEW_PAGE_TIMEOUT_MS = 10_000;

/**
 * Instructions for making the endpoint reachable.
 *
 * Included in every connection failure because the cause is almost always
 * "Chrome is not listening" rather than a plugin fault, and the exact
 * `--user-data-dir` requirement is the part users get wrong: Chrome refuses
 * the debugging port on its default profile.
 */
export const START_INSTRUCTIONS = [
  'Start Chrome with a dedicated profile and a debugging port:',
  '  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \\',
  '    --remote-debugging-port=9222 \\',
  '    --user-data-dir="$HOME/.dsh/chrome-agent-profile"',
  'Chrome refuses --remote-debugging-port on its DEFAULT profile, so --user-data-dir is required.',
  'Log in to the sites you need once; that dedicated profile persists across restarts.',
].join('\n');

/**
 * Attach to the browser behind `endpoint`.
 *
 * @param endpoint - CDP HTTP endpoint.
 * @returns the browser connection; the caller disconnects it, never closes it.
 * @throws {Error} an actionable message naming the endpoint and the stage that failed.
 */
export async function attach(endpoint = DEFAULT_ENDPOINT) {
  try {
    return await chromium.connectOverCDP(endpoint, { timeout: CONNECT_TIMEOUT_MS });
  } catch (cause) {
    const diagnosis = formatDiagnosis(await probeCdp(endpoint));
    throw new Error(
      `browser_agent: could not attach to Chrome at ${endpoint} (${cause instanceof Error ? cause.message : String(cause)}).\n\n${diagnosis}`,
    );
  }
}

/**
 * The page a run should drive: a fresh one of its own.
 *
 * A run navigates the page it drives, so reusing any existing tab destroys
 * whatever the user had there. There is no way to pick the tab they are looking
 * at instead: Playwright's connection turns on focus emulation, which makes
 * EVERY tab report `document.visibilityState === 'visible'`. Measured on the
 * real profile — three tabs, one active — all three read `visible` while
 * attached, and only read the truth once
 * `Emulation.setFocusEmulationEnabled(false)` reached each page. Rather than
 * guess, the run opens its own page and leaves the user's tabs untouched.
 *
 * The first context is the browser's default one, which is where a
 * CDP-attached Chrome puts the profile's tabs.
 *
 * A browser whose renderer processes are dead can accept the connection (there
 * are no pages to initialize) yet never return from `newPage`, so the open is
 * bounded and, on timeout, carries the same staged diagnosis as {@link attach}.
 *
 * @param browser - the connection from {@link attach}.
 * @param endpoint - the endpoint, used only to diagnose a hung tab open.
 * @returns a new page, owned by the run.
 */
export async function runPage(browser, endpoint = DEFAULT_ENDPOINT) {
  const context = browser.contexts()[0];
  if (context === undefined) {
    throw new Error('browser_agent: the attached Chrome exposes no browser context.');
  }

  const opening = context.newPage();
  // If the open settles after the race below has already timed out, its result
  // (usually a rejection) must not surface as an unhandled rejection.
  opening.catch(() => {});

  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`browser_agent: opening a tab timed out after ${NEW_PAGE_TIMEOUT_MS}ms.`)),
      NEW_PAGE_TIMEOUT_MS,
    );
  });

  try {
    return await Promise.race([opening, timeout]);
  } catch (error) {
    if (error instanceof Error && error.message.includes('opening a tab timed out')) {
      const diagnosis = formatDiagnosis(await probeCdp(endpoint));
      throw new Error(`${error.message}\n\n${diagnosis}`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Probe the endpoint in layers and describe what is broken.
 *
 * Never throws for an unreachable or unresponsive endpoint: each stage's failure
 * becomes data that {@link formatDiagnosis} turns into a verdict.
 *
 * @param endpoint - CDP HTTP endpoint.
 * @returns a structured observation of how far CDP answers.
 */
export async function probeCdp(endpoint = DEFAULT_ENDPOINT) {
  const base = endpoint.replace(/\/+$/, '');

  let version;
  try {
    version = await fetchJson(`${base}/json/version`, PROBE_TIMEOUT_MS);
  } catch (error) {
    return { http: 'error', error: describeError(error) };
  }

  const wsUrl = version?.webSocketDebuggerUrl;
  const browserString = version?.Browser;
  if (!wsUrl) {
    return { http: 'ok', browserString, ws: 'error', error: 'the endpoint exposed no webSocketDebuggerUrl' };
  }

  let ws;
  try {
    ws = await openSocket(wsUrl, PROBE_TIMEOUT_MS);
  } catch (error) {
    return { http: 'ok', browserString, ws: 'error', error: describeError(error) };
  }

  const client = connectClient(ws);
  try {
    try {
      await client.send('Browser.getVersion', { timeoutMs: CDP_PROBE_TIMEOUT_MS });
    } catch (error) {
      return { http: 'ok', browserString, ws: 'ok', browser: 'error', error: describeError(error) };
    }

    let targetInfos;
    try {
      ({ targetInfos } = await client.send('Target.getTargets', { timeoutMs: CDP_PROBE_TIMEOUT_MS }));
    } catch (error) {
      return { http: 'ok', browserString, ws: 'ok', browser: 'error', error: describeError(error) };
    }

    const pages = (targetInfos ?? [])
      .filter((target) => target.type === 'page')
      .map((target) => ({ targetId: target.targetId, url: target.url, title: target.title }));
    const probed = await Promise.all(pages.map((page) => probePage(client, page)));

    return { http: 'ok', browserString, ws: 'ok', browser: 'ok', pages: probed };
  } finally {
    client.dispose();
  }
}

/**
 * Attach to one page target and read its `document.readyState`.
 *
 * `Target.attachToTarget` and `Browser`/`Target` commands answer from the
 * browser process even when renderers are dead, so a command that is addressed
 * to the *page session* is what separates "browser alive" from "this renderer
 * is gone".
 *
 * @param client - the browser-level CDP client.
 * @param page - the target's `{ targetId, url, title }`.
 * @returns the page plus `ok` and either its `readyState` or the failure.
 */
async function probePage(client, page) {
  let sessionId;
  try {
    ({ sessionId } = await client.send('Target.attachToTarget', {
      params: { targetId: page.targetId, flatten: true },
      timeoutMs: CDP_PROBE_TIMEOUT_MS,
    }));
  } catch (error) {
    return { ...page, ok: false, error: describeError(error) };
  }

  try {
    const { result } = await client.send('Runtime.evaluate', {
      params: { expression: 'document.readyState', returnByValue: true },
      sessionId,
      timeoutMs: CDP_PROBE_TIMEOUT_MS,
    });
    return { ...page, ok: true, readyState: result?.value };
  } catch (error) {
    return { ...page, ok: false, error: describeError(error) };
  } finally {
    if (sessionId !== undefined) {
      client.send('Target.detachFromTarget', { params: { sessionId }, timeoutMs: CDP_PROBE_TIMEOUT_MS }).catch(() => {});
    }
  }
}

/**
 * Turn a {@link probeCdp} observation into a verdict naming the real cause.
 *
 * The start command is attached to exactly one verdict — the endpoint did not
 * answer at all. Every later stage answered HTTP and/or CDP, so the start
 * command cannot be the fault and suggesting a restart with it would send the
 * reader down the wrong path.
 *
 * @param probe - the observation from {@link probeCdp}.
 * @returns a multi-line diagnosis.
 */
export function formatDiagnosis(probe) {
  if (probe.http === 'error') {
    return [
      'Diagnosis: the DevTools HTTP endpoint did not answer, so Chrome is not listening on this port.',
      `  (${probe.error})`,
      '',
      START_INSTRUCTIONS,
    ].join('\n');
  }

  const evidence = [`DevTools HTTP answered${probe.browserString ? ` (${probe.browserString})` : ''}.`];

  if (probe.ws === 'error') {
    evidence.push(`WebSocket handshake failed: ${probe.error}.`);
    return formatVerdict(
      'the DevTools endpoint answers but the WebSocket handshake failed (often a rejected Origin or an unstable browser); attachment cannot succeed until it does.',
      evidence,
    );
  }

  if (probe.browser === 'error') {
    evidence.push(`Browser-level CDP did not answer: ${probe.error}.`);
    return formatVerdict(
      'the socket opened but the browser main process does not answer browser-level CDP; treat the browser as hung and restart it.',
      evidence,
    );
  }

  evidence.push('Browser-level CDP responds.');

  const pages = probe.pages ?? [];
  evidence.push(`${pages.length} page target(s) open.`);
  const alive = pages.filter((page) => page.ok);
  const dead = pages.filter((page) => !page.ok);
  if (alive.length > 0) {
    evidence.push(`Responsive tab(s): ${alive.map((page) => `${page.url} (readyState=${page.readyState})`).join('; ')}.`);
  }
  if (dead.length > 0) {
    evidence.push(`Non-responsive tab(s): ${dead.map((page) => `${page.url} [${page.targetId}] — ${page.error}`).join('; ')}.`);
  }

  if (pages.length === 0) {
    return formatVerdict(
      'the browser is alive and has no tabs, so a dead renderer cannot be the cause; a hang here points at new-tab creation. Restart the browser if a retry still hangs.',
      evidence,
    );
  }
  if (dead.length === 0) {
    return formatVerdict(
      `the browser is healthy — all ${pages.length} open tab(s) answered a page-level probe. The attach timeout is not a dead renderer; retry, and if it keeps timing out the timeout may be too tight for this machine.`,
      evidence,
    );
  }
  return formatVerdict(
    'the browser main process is alive but the tab renderer(s) above do not answer page-level CDP. Playwright attaches to every open tab before connectOverCDP returns, so a single dead tab blocks the whole attach and raising the timeout will not help. Close the listed tab(s), or restart this Chrome instance.',
    evidence,
  );
}

/** Format a verdict line followed by an indented evidence list. */
function formatVerdict(verdict, evidence) {
  return [`Diagnosis: ${verdict}`, ...evidence.map((line) => `  - ${line}`)].join('\n');
}

/** GET a JSON body with a bounded wait. */
async function fetchJson(url, timeoutMs) {
  const response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!response.ok) throw new Error(`HTTP ${response.status} from ${url}`);
  return await response.json();
}

/** Open a WebSocket, failing if the handshake does not finish in time. */
function openSocket(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(url);
    const timer = setTimeout(() => {
      ws.close();
      reject(new Error(`the WebSocket did not open within ${timeoutMs}ms`));
    }, timeoutMs);
    ws.addEventListener(
      'open',
      () => {
        clearTimeout(timer);
        resolve(ws);
      },
      { once: true },
    );
    ws.addEventListener(
      'error',
      () => {
        clearTimeout(timer);
        reject(new Error('WebSocket error during open'));
      },
      { once: true },
    );
  });
}

/**
 * A minimal flat CDP client: request/response by id, bounded per call.
 *
 * Only what the probes need — no event subscriptions, no session bookkeeping
 * beyond passing a `sessionId` through.
 *
 * @param ws - an open WebSocket.
 * @returns `{ send, dispose }`.
 */
function connectClient(ws) {
  let seq = 0;
  const pending = new Map();

  const onMessage = (event) => {
    let message;
    try {
      message = JSON.parse(event.data);
    } catch {
      return;
    }
    if (message.id === undefined) return;
    const entry = pending.get(message.id);
    if (entry === undefined) return;
    pending.delete(message.id);
    if (message.error) entry.reject(new Error(message.error.message ?? 'CDP error'));
    else entry.resolve(message.result);
  };
  ws.addEventListener('message', onMessage);

  return {
    send(method, { params = {}, sessionId, timeoutMs }) {
      return new Promise((resolve, reject) => {
        const id = ++seq;
        const timer = setTimeout(() => {
          pending.delete(id);
          reject(new Error(`${method} did not respond within ${timeoutMs}ms`));
        }, timeoutMs);
        pending.set(id, {
          resolve: (result) => {
            clearTimeout(timer);
            resolve(result);
          },
          reject: (error) => {
            clearTimeout(timer);
            reject(error);
          },
        });
        const payload = { id, method, params };
        if (sessionId !== undefined) payload.sessionId = sessionId;
        try {
          ws.send(JSON.stringify(payload));
        } catch (error) {
          clearTimeout(timer);
          pending.delete(id);
          reject(error);
        }
      });
    },
    dispose() {
      ws.removeEventListener('message', onMessage);
      ws.close();
    },
  };
}

/** A one-line cause from an unknown error. */
function describeError(error) {
  return error instanceof Error ? error.message || error.name : String(error);
}
