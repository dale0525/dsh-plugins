/**
 * dsh-browser-agent — host half.
 *
 * Registers one thing: the `browser_agent` model tool that runs the decision
 * loop over CDP against the user's own Chrome.
 *
 * Configuration arrives as `apply`'s second argument. As of the 0.1.7-alpha.1
 * settings redesign the plugin's own `Config` schema is the only config surface
 * — `dsh-settings` derives the Plugins-page form from `entry.fiber.runtime.Config`,
 * keyed by the entry id — and every field of it is `volatile()`, so the Loader
 * hands `apply` one live `{ get() }` reference per field rather than a value.
 * The former `settings.register(ns, schema)` and `settings.get(ns)` seams were
 * removed in that generation, which is why this plugin failed to activate on it.
 *
 * `Config` is therefore re-exported from the package entry: that is the exact
 * object `dsh-settings` looks for, and a schema exported only from `./config.js`
 * would leave the entry with no form at all.
 *
 * The tool is registered through `ctx.get('tools')` rather than the `ctx.tools`
 * property. Cordis requires a declared `inject` before a service property may
 * be read, and `tools` is genuinely optional here — a headless deployment that
 * composes no tool registry still has a working configuration — so it must not
 * be injected. Reading it optionally is the same choice
 * `dsh-config-manager`'s `registerModelTools` makes, for the same reason.
 *
 * The TypeSafe key is read from the credentials service per call rather than
 * injected. A profile that mounts no credential provider must still get the
 * tool: it simply reports the key as unset. Injecting `credentials` would turn
 * "no provider mounted" into "this plugin never activates".
 *
 * @module @logictan/dsh-browser-agent
 */
import { defineTool } from '@deepseek-ai/dsh-tools';

import { attach, runPage } from './cdp.js';
import { resolveTextRoute } from './config.js';
import { run } from './loop.js';

export { Config } from './config.js';

/** Plugin row id; must equal the row id in `cordis.patch.yml`. */
export const name = 'browser-agent';

/**
 * Credential reference holding the TypeSafe API key.
 *
 * The reference grammar is `/^[A-Za-z_][A-Za-z0-9_]*$/`, so a POSIX-shell-style
 * name is required.
 */
export const API_KEY_REF = 'BROWSER_AGENT_TYPESAFE_KEY';

/**
 * Services this plugin needs before it can mount.
 *
 * `llm` is required: the TYPE_TEXT step cannot work without it, and a silent
 * degradation there would be worse than a load failure. `settings` is NOT
 * injected — the plugin neither reads nor registers a settings namespace any
 * more, and waiting on a service a profile does not provide is precisely what
 * left this entry `pending` (and took the whole Web UI's boot audit down) on
 * 0.1.7-alpha.1.
 */
export const inject = ['llm'];

/**
 * Register the `browser_agent` tool.
 *
 * @param ctx - the plugin context.
 * @param config - one live reference per {@link Config} field.
 */
export function apply(ctx, config) {
  const llm = ctx.llm;
  const tools = ctx.get('tools');

  /**
   * The configuration in effect right now, as plain values.
   *
   * Resolved at each use rather than captured at activation: the Loader commits
   * a Plugins-page edit into these very references (`loader/volatile-update`)
   * instead of remounting the plugin, so a snapshot taken here would pin the
   * values the profile started with and the card's save button would appear to
   * do nothing.
   *
   * @returns the resolved configuration.
   */
  function currentConfig() {
    return {
      typesafeEndpoint: config.typesafeEndpoint.get(),
      typesafeModel: config.typesafeModel.get(),
      cdpEndpoint: config.cdpEndpoint.get(),
      maxSteps: config.maxSteps.get(),
      textProvider: config.textProvider.get(),
      textModel: config.textModel.get(),
      textReasoningEffort: config.textReasoningEffort.get(),
    };
  }

  /**
   * Resolve the TypeSafe API key from the credentials store.
   *
   * Read per call, not captured: the key can be set, replaced or removed from
   * the Plugins page while the process runs, and a captured value would keep
   * signing with a revoked key until the next restart.
   *
   * @returns the key, or `''` when unset or no credential provider is mounted.
   */
  async function resolveApiKey() {
    const credentials = ctx.get('credentials');
    if (credentials === undefined || credentials === null) return '';
    const resolved = await credentials.resolve(API_KEY_REF);
    return resolved?.value ?? '';
  }

  const definition = defineTool({
    name: 'browser_agent',
    description:
      "Drive the user's own Chrome to accomplish a goal. Navigates to `url` and runs an observation/decision loop " +
      'until the goal is met, then returns a structured trace. Requires Chrome to be running with a debugging port ' +
      '(the dedicated-profile command is in the plugin README) and a TypeSafe API key in the plugin settings.',
    parameters: {
      url: { type: 'string', description: 'Page to open before starting.', required: true },
      goal: { type: 'string', description: 'What must be true when the task is finished.', required: true },
    },
    output: {
      schema: { type: 'json', description: 'Structured trace: status, steps, decision count, final url.' },
      render: (_args, value) => [{ type: 'text', text: JSON.stringify(value, null, 2) }],
    },
    async execute(args, exec) {
      const current = currentConfig();
      const typesafeApiKey = await resolveApiKey();
      // An unset optional field resolves to undefined; a cleared one to ''.
      if (typesafeApiKey === undefined || typesafeApiKey === '') {
        throw new Error(
          'browser_agent: no TypeSafe API key is configured. ' +
            'Open Settings → Plugins → browser-agent and paste a key from https://console.typesafe.ai/keys.',
        );
      }

      const browser = await attach(current.cdpEndpoint);
      let page;
      try {
        page = await runPage(browser, current.cdpEndpoint);
        // A run drives a page whose renderer can die mid-way; surface that as a
        // named crash instead of whatever a later evaluate happens to throw.
        const crashed = new Promise((_, reject) => {
          page.once('crash', () =>
            reject(
              new Error(
                'browser_agent: the page crashed during the run — its renderer process died. Restart this Chrome instance and retry.',
              ),
            ),
          );
        });
        const running = run({
          url: args.url,
          goal: args.goal,
          page,
          llm,
          config: {
            apiKey: typesafeApiKey,
            endpoint: current.typesafeEndpoint,
            model: current.typesafeModel,
            maxSteps: current.maxSteps,
            textRoute: resolveTextRoute(current, exec),
          },
          signal: exec.signal,
        });
        // When the crash wins the race the run promise is still live; keep its
        // eventual rejection from surfacing as unhandled.
        running.catch(() => {});
        return await Promise.race([running, crashed]);
      } finally {
        // Close the page this run opened — it is ours, and leaving it behind
        // would fill the user's window with one tab per run. Then disconnect,
        // never close: the browser is the user's, and closing it would take
        // their windows and tabs with it.
        await page?.close().catch(() => {});
        await browser.close();
      }
    },
  });

  if (tools === null || tools === undefined || typeof tools !== 'object') {
    ctx.logger?.warn?.('browser_agent: the tools service is unavailable; the tool was not registered.');
    return;
  }
  ctx.effect(() => tools.register(definition), 'browser-agent: browser_agent tool');
}
