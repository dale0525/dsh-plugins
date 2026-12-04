/**
 * dsh-stitch-designer — host half.
 *
 * Google Stitch (AI UI generation) as a first-class part of the harness. It
 * registers the same 15 `mcp__stitch__*` tools the retired `mcp-stitch` patch
 * row used to provide.
 *
 * Three design choices are load-bearing, and each replaces something that was
 * tried and failed elsewhere in this repository:
 *
 *  - **The Stitch transport lives here, not in `@deepseek-ai/dsh-mcp-client`.**
 *    Stitch's tool schemas are outside the subset `dsh-tools` accepts — 11 of
 *    15 input schemas and 13 of 15 output schemas are rejected by
 *    `assertSupportedJsonSchema` — so the bridge has to decide per field what
 *    to keep. Owning the transport is also what keeps the API key out of a
 *    patch row (see below).
 *
 *  - **The API key is a credential, not configuration.** It lives in
 *    `$DSH_HOME/.credentials.yaml` under the ref `STITCH_API_KEY`, resolved
 *    through `ctx.credentials` on every call. A `role('secret')` Config field
 *    would have been the obvious alternative, but it stores the value in the
 *    profile's `cordis.patch.yml` as plaintext — which is exactly how the
 *    previous generation leaked secrets into config-sync snapshots. As a
 *    credential it is still carried by config sync (the `credentialsStatus`
 *    section exports refs from the credentials file), and it never appears in a
 *    patch row.
 *
 *  - **The tools half waits for the services it needs.** `ctx.get(name)`
 *    returns only a service whose providing fiber is already ACTIVE, and
 *    providers come up asynchronously — so a service read once in `apply` can
 *    silently be `undefined`. The registration therefore nests under
 *    `ctx.inject` so it waits for its own providers; it waits for `credentials`
 *    in particular, because its first `tools/list` needs the key and nothing
 *    re-fires that fetch at boot (the initial attempt ran before the credential
 *    store was live and failed as "key not configured"). The key itself is read
 *    at call time, so setting it later still works.
 *
 * @module @logictan/dsh-stitch-designer
 */
import { createCanvasClient } from './canvas.js';
import { createStitchClient } from './stitch.js';
import { createInvoker } from './conventions.js';
import { SKILL_DESCRIPTION, SKILL_NAME, STITCH_GUIDANCE } from './guidance.js';
import { createOutput, createToolDefinition, publicToolName, retryWithBackoff } from './tools.js';

/**
 * Name of this plugin's toolset in the `get_tools` catalog.
 *
 * Model-facing: the model passes this name to `get_tools`.
 */
const TOOLSET_NAME = 'stitch_design';

/** Model-facing when-to-use line for the toolset, printed beside its catalog entry. */
const TOOLSET_DESCRIPTION =
  'Google Stitch UI design: projects, screens (list, get, generate, edit, variants), '
  + 'design systems, file download, canvas removal. Load when the task is to design a UI with Stitch.';

/**
 * The one tool Stitch does not offer, built here rather than from `tools/list`.
 *
 * Stitch has no screen-delete route (`stitch delete screen` answers
 * `UNSUPPORTED_RESOURCE`, `DELETE .../screens/<id>` answers 404), so the bridge
 * performs the removal itself through one project-level PATCH. The tool takes a
 * list because the canvas is one field: N removals are one write, and a single
 * removal is just the one-element list.
 *
 * It travels with the toolset like every other tool: nothing here needs the
 * upstream catalog, but every path to the canvas needs the API key, so it can
 * only ever be usable exactly when the toolset is. Its `parameters` stay
 * verbatim, which is why it does not go through `defineTool`.
 *
 * @param canvas - the Canvas REST client.
 * @returns a registry-ready tool definition.
 */
function removeScreensTool(canvas) {
  return {
    name: publicToolName(SERVER_NAME, 'remove_screens_from_canvas'),
    description:
      'Remove one or more screens from a Stitch project canvas. Stitch has no screen-delete API, so '
        + 'this rewrites the project\'s canvas without those screens — always in a single write, '
        + 'however many ids you pass. The screen objects themselves are not destroyed; they disappear '
        + 'from the project, which is what clears abandoned screens out. Use '
        + 'mcp__stitch__list_screens to find screen ids first. Ids that are not on the canvas are '
        + 'reported back rather than failing the whole call.',
    parameters: {
      type: 'object',
      properties: {
        projectId: {
          type: 'string',
          description: 'Stitch project id (bare id, not "projects/<id>").',
        },
        screenIds: {
          type: 'array',
          items: { type: 'string' },
          description: 'Ids of the screens to remove from the canvas. One id is the normal single-removal case.',
        },
      },
      required: ['projectId', 'screenIds'],
    },
    output: createOutput(undefined),
    async execute(args, exec) {
      const result = await canvas.removeScreens(args.projectId, args.screenIds, exec);
      const remaining = Array.isArray(result?.screenInstances) ? result.screenInstances.length : 0;
      const lines = [
        `Removed ${result.removed.length} screen(s) from project ${args.projectId}: ${result.removed.join(', ')}.`,
        `The canvas now holds ${remaining} screen(s).`,
      ];
      if (result.missing.length > 0) {
        lines.push(`Not on the canvas (left alone): ${result.missing.join(', ')}.`);
      }
      return { content: [{ type: 'text', text: lines.join(' ') }] };
    },
  };
}

/** Plugin row id; must equal the row id in `cordis.patch.yml`. */
export const name = 'stitch-designer';

/**
 * The `ctx.toolsets` service carries this plugin's entire tool surface.
 *
 * Declared at module level (not only inside `apply`) because cordis reads
 * `inject` off the plugin value it is handed, and a host without the mechanism
 * cannot serve a single Stitch tool — so the honest outcome is "the plugin is
 * not mounted", not a guidance section announcing seventeen tools no catalog
 * lists.
 */
export const inject = ['toolsets'];

/**
 * Credential reference holding the Stitch API key.
 *
 * The reference grammar is `/^[A-Za-z_][A-Za-z0-9_]*$/`, so a POSIX-shell-style
 * name is required; `STITCH_API_KEY` also matches the convention the other
 * providers in this repository use for their keys.
 */
export const API_KEY_REF = 'STITCH_API_KEY';

/** Server namespace embedded in every public tool name (`mcp__stitch__*`). */
export const SERVER_NAME = 'stitch';

/**
 * How the boot-time `tools/list` is retried before the tools are given up on.
 *
 * The definitions are not shipped statically — they ARE the upstream catalogs —
 * so registration happens only after a successful `tools/list`, and that fetch
 * is the one thing that can fail transiently at boot: the credential store may
 * not be live yet on a cold start, or the network hiccups. The credential-update
 * event covers the "key set later" case, but a key already present at boot never
 * fires it, so without a self-retry a single failed fetch left the tools
 * unregistered for the whole process lifetime while the system prompt still
 * claimed they existed — the model then called `mcp__stitch__*` and got
 * "unknown tool" (observed live 2026-11-13: 18 tools reachable via the API, yet
 * none registered because the one boot fetch failed).
 *
 * Bounded exponential backoff, then give up with a warning: an unrecoverable
 * failure (wrong key, Stitch down) must not spin forever. The credential-update
 * event remains the recovery path after that point.
 */
const SYNC_RETRY_DELAYS_MS = [500, 1000, 2000, 4000, 8000];

/**
 * Register the Stitch tools and announce the design conventions.
 *
 * @param ctx - the plugin context.
 */
export function apply(ctx) {
  /**
   * Resolve the Stitch API key at each call.
   *
   * Read per call rather than captured: the credential can be set, replaced or
   * removed from the Plugins page while the process runs, and a captured value
   * would keep signing with a revoked key until the next restart.
   *
   * @returns the key, or `''` when unset.
   */
  const resolveApiKey = async () => {
    const credentials = ctx.get('credentials');
    if (credentials === undefined) return '';
    const resolved = await credentials.resolve(API_KEY_REF);
    return resolved?.value ?? '';
  };

  const stitch = createStitchClient({ resolveApiKey });
  const canvas = createCanvasClient({ resolveApiKey });

  // One code project ↔ one Stitch project is enforced here rather than merely
  // announced: this wrapper is the only seam that sees which code project a
  // call belongs to, and therefore the only one that can refuse a second
  // `create_project`. The other two conventions are prose and live in the
  // system-prompt section below. See `src/conventions.js`.
  const invoke = createInvoker({ stitch });

  // ---------------------------------------------------------------- tools
  // The upstream descriptors ARE the tool contract — names, descriptions and
  // input schemas all come from Stitch — so registration follows a successful
  // `tools/list` rather than a copy of the list kept in this repository.
  //
  // That fetch needs the API key, which means a freshly installed plugin has
  // no tools until a key exists. The credential-change event is what closes
  // that gap: setting the key in the Plugins page registers the tools in the
  // running process, with no restart. Without it the tools would appear only
  // after the user happened to restart, which reads as "the plugin is broken".
  ctx.inject(['toolsets', 'credentials'], (toolsCtx) => {
    const toolsets = toolsCtx.get('toolsets');

    toolsCtx.effect(() => {
      let disposed = false;
      let disposers = [];
      let cancelRetry;

      const registerListed = async () => {
        const listed = await stitch.listTools();
        if (disposed) return;
        const next = listed.map((tool) =>
          createToolDefinition({
            name: publicToolName(SERVER_NAME, tool.name),
            description: tool.description ?? '',
            inputSchema: tool.inputSchema,
            outputSchema: tool.outputSchema,
            call: (args, exec) => invoke(tool.name, args, exec),
          }),
        );
        next.push(removeScreensTool(canvas));
        // `toolsets.register` is NOT idempotent — a second registration of one
        // name throws `toolset name "..." is already registered`. Exactly one
        // registration can exist here because the only two ways into this
        // function are the boot attempt and the credential listener below, and
        // that listener is guarded on `disposers.length > 0` — once a sync has
        // succeeded there is no path back into it for the life of the fiber.
        // (A failed attempt leaves `disposers` empty, so a retry or a later key
        // fix registers for the first time, not a second time.)
        disposers = [toolsets.register({
          name: TOOLSET_NAME,
          description: TOOLSET_DESCRIPTION,
          // The rules travel with the load, not with the system prompt: an
          // agent that never designs anything pays nothing for them, and the
          // one that loads the Stitch tools reads them in the same result.
          guidance: STITCH_GUIDANCE,
          tools: next,
        })];
        toolsCtx.logger.info(`stitch-designer: toolset ${TOOLSET_NAME} carries ${next.length} mcp__${SERVER_NAME}__* tools`);
      };

      // One attempt plus bounded backoff, so the boot fetch that failed
      // transiently (credential store not live yet, network hiccup) heals
      // itself instead of leaving the tools missing for the process lifetime.
      // A failure that persists through every retry is logged once and left to
      // the credential-update event; an unrecoverable one (wrong key) stops
      // here rather than spinning. Each new run cancels any pending backoff so
      // a mid-flight credential update cannot race an in-progress retry.
      const syncWithRetry = () => {
        cancelRetry?.();
        cancelRetry = retryWithBackoff(registerListed, SYNC_RETRY_DELAYS_MS, {
          shouldStop: () => disposed,
          onRetry: (error, delay) =>
            toolsCtx.logger.warn(
              `stitch-designer: the mcp__${SERVER_NAME}__* tools are not registered yet (${error?.message ?? error}); retrying in ${delay}ms`,
            ),
          onGiveUp: (error, attempts) =>
            toolsCtx.logger.warn(
              `stitch-designer: the mcp__${SERVER_NAME}__* tools are not registered after ${attempts} attempts (${error?.message ?? error}); set or fix the API key to retry.`,
            ),
        });
      };

      syncWithRetry();
      const offCredential = toolsCtx.on('credentials/reference-updated', (ref) => {
        if (ref !== API_KEY_REF || disposers.length > 0) return;
        syncWithRetry();
      });

      return () => {
        disposed = true;
        cancelRetry?.();
        offCredential();
        for (const dispose of disposers) dispose();
        disposers = [];
      };
    }, 'stitch-designer: Stitch tools');
  });

  // ------------------------------------------------------------- guidance
  // The design conventions that cannot be enforced are announced instead, the
  // way this repository delivers every other non-computable rule. They are NOT
  // a system-prompt section any more: that made every session in every
  // repository pay ~1,100 characters for rules it would never act on.
  //
  // Two delivery paths, each covering a case the other misses:
  //
  //  - the toolset's `guidance` (above), read the moment an agent loads the
  //    Stitch tools — the moment a screen gets commissioned;
  //  - an embedded skill, for the work that never calls a Stitch tool:
  //    implementing an already-exported `docs/design/<screenId>.html`.
  //
  // Read through a nested `ctx.inject` rather than the plugin-level `inject`,
  // and rather than a one-shot `ctx.get`. `get` is strict about the provider's
  // fiber being ACTIVE, and providers come up asynchronously — a service read
  // once in `apply` can legitimately be `undefined` (the same race that left the
  // Stitch tools unregistered on a cold start, see the note above). A nested
  // `inject` waits for the provider and costs only the skill if it never comes:
  // the plugin-level `inject` would instead skip the whole plugin, which is the
  // "no skill registry means no Stitch tools at all" failure this file avoids
  // everywhere else.
  ctx.inject(['skills'], (skillsCtx) => {
    const skills = skillsCtx.get('skills');
    skillsCtx.effect(
      () =>
        skills.register({
          name: SKILL_NAME,
          description: SKILL_DESCRIPTION,
          content: STITCH_GUIDANCE,
          // Required, and not defaulted by the registry: `register()` fills in
          // `invocation` and `provider` only, while `get()` validates `source`
          // as a string. Omitting it registers a skill whose catalog entry
          // exists and whose body cannot be loaded — measured 2026-12-04:
          // `TypeError: loaded skill "stitch-design" source must be a string`.
          source: 'runtime',
        }),
      'stitch-designer: stitch-design skill',
    );
  });
}
