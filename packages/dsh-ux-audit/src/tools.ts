/**
 * The eight model-facing tools, driving an {@link AuditSession} over an
 * {@link AuditDriver} instead of a Playwright `Page` directly.
 *
 * Every tool body runs inside `session.exclusive()`, so an idle close or a
 * cross-target switch can never tear a driver down mid-operation. Two rules the
 * tool layer owns rather than leaves to the driver:
 *
 *  - **A route that cannot take an image gets text, and is told why.** The
 *    route's declared modalities are checked in `execute` and the answer is baked
 *    into the value, so `render` stays a pure function of the logged value.
 *  - **One result inlines at most {@link MAX_INLINE_IMAGES} images.** Every
 *    capture is still written to disk and the value carries its path.
 *
 * The probe default is now `driver.capabilities.probes`, not the full name list:
 * a driver runs the probes it can actually decide, and an explicitly requested
 * probe it cannot decide lands in `inconclusive`, never a fabricated pass.
 *
 * @module @logictan/dsh-ux-audit/tools
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

import type { UxAuditConfig } from './config.js'
import type {
  ActionName,
  DriverCallContext,
  DriverShotOptions,
  ElementRef,
  Expectation,
  Finding,
  InconclusiveItem,
  OpenTarget,
  ProbeName,
  ProbeReport,
  StressMode,
  TargetKind,
  ViewportRequest,
} from './driver.js'
import { PROBE_NAMES } from './driver.js'
import type { FlowStep, StepOutcome } from './flow.js'
import { ensureRunDirs, pruneRuns, writeReport } from './report.js'
import { previewUrl } from './routes.js'
import { MAX_INLINE_IMAGES } from './shots.js'
import type { AuditRun, AuditSession } from './session.js'

/** Name the toolset registers under; also what `get_tools` is asked for. */
export const TOOLSET_NAME = 'ux_audit'

/** Model-facing "when to use this" line. */
export const TOOLSET_DESCRIPTION =
  'Audit a UI/UX for defects across web pages, native desktop windows and native mobile apps: screenshots for your '
  + 'own visual review, plus deterministic probes for overflow, truncation, overlap, contrast, focus, console errors, '
  + 'touch targets and safe areas, form stress, and a P0/P1 report with a preview link.'

/** The rules handed to the model when it loads this group. */
export const TOOLSET_GUIDANCE = [
  'Call ux_open first; it returns a runId and an element table. Default targetType is "web" (needs url); use "cdp", "desktop", "android" or "ios" for other surfaces.',
  'Address elements by their index in that table, or by visible text, or by screenshot pixel coordinates via x/y (all platforms; click/hover — useful for canvas nodes and menu items with no unique text). An ambiguous text match falls back to a unique element-table match, otherwise it errors — refine it rather than guessing.',
  'ux_act refreshes the element table; indices from an older table may be stale.',
  'Probes the driver cannot decide come back under "inconclusive", never as a silent pass — judge those yourself from the screenshots.',
  'Screenshots come back as images so you can judge them yourself. If the current model cannot take images, they are written to disk and the path is returned instead.',
  'Finish with ux_report, then ux_close to release the target.',
].join('\n')

/** One attachment reference as the tool value carries it. */
export type ShotRef = {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly path: string
}

/** Services the tools need. */
export interface ToolDeps {
  readonly session: AuditSession
  readonly config: () => UxAuditConfig
  readonly attachments: {
    saveImage(input: {
      data: Uint8Array
      mediaType: 'image/jpeg' | 'image/png'
      name?: string
    }): Promise<{
      attachmentId: string
      mediaType: string
      bytes: number
      width: number
      height: number
    }>
  }
  readonly llm: {
    resolveModelInfo(
      provider: string,
      model: string,
      signal?: AbortSignal,
    ): Promise<{ inputModalities?: readonly string[] }>
  }
  readonly logger: { info(message: string): void; warn(message: string): void }
}

/** The route one call runs on, as the host reports it. */
interface CallRoute {
  readonly provider: string
  readonly model: string
}

/** The image-bearing part of every tool value. */
type ShotCarrier = {
  readonly shots: ShotRef[]
  readonly note: string
}

/** The shot reference as a schema node. */
const shotRefSchema = {
  type: 'object',
  additionalProperties: false,
  properties: {
    attachmentId: { type: 'string', required: true },
    mediaType: { type: 'string', required: true },
    bytes: { type: 'integer', required: true },
    width: { type: 'integer', required: true },
    height: { type: 'integer', required: true },
    path: { type: 'string', required: true },
  },
} as const

/** The `shots` output property, in every tool that carries screenshots. */
const shotsProperty = { type: 'array', required: true, items: shotRefSchema } as const

/** A nullable string schema, for `url`/`title` on non-Web targets. */
const nullableString = { oneOf: [{ type: 'string' }, { type: 'null' }] } as const

/** A nullable integer schema, for `overflowX` (null, never a fake 0). */
const nullableInteger = { oneOf: [{ type: 'integer' }, { type: 'null' }] } as const

/**
 * Build the driver call context from a tool execution.
 *
 * @param exec - the host execution.
 * @returns the context a driver expects.
 */
function callContext(exec: unknown): DriverCallContext {
  const signal = (exec as { signal?: AbortSignal }).signal
  return { exec, signal: signal ?? new AbortController().signal }
}

/**
 * Whether the calling route accepts images.
 *
 * @param deps - resolved services.
 * @param route - the calling route.
 * @returns whether an image block may be inlined.
 */
async function routeTakesImages(deps: ToolDeps, route: CallRoute | undefined): Promise<boolean> {
  if (route === undefined) return false
  try {
    const info = await deps.llm.resolveModelInfo(route.provider, route.model)
    const modalities = info.inputModalities
    return Array.isArray(modalities) && modalities.includes('image')
  } catch {
    return false
  }
}

/**
 * Read the route the current call is running on.
 *
 * @param exec - the tool execution context.
 * @returns the provider and model, or undefined.
 */
function callRoute(exec: unknown): CallRoute | undefined {
  const agent = (exec as {
    agent?: {
      session?: { requestHeader?: () => { config?: { provider?: string; model?: string } } }
      options?: { provider?: string; model?: string }
    }
  }).agent
  const header = agent?.session?.requestHeader?.()?.config
  const provider = header?.provider ?? agent?.options?.provider
  const model = header?.model ?? agent?.options?.model
  if (provider === undefined || model === undefined) return undefined
  return { provider, model }
}

/**
 * Decide which captured shots travel inline, and say what happened to the rest.
 *
 * @param deps - resolved services.
 * @param exec - the call being executed.
 * @param saved - every shot written to disk, in reading order.
 * @returns the inline subset and the note describing the whole set.
 */
async function routeShots(deps: ToolDeps, exec: unknown, saved: readonly ShotRef[]): Promise<ShotCarrier> {
  if (saved.length === 0) return { shots: [], note: '' }
  const paths = saved.map((shot) => shot.path).join(', ')
  if (!(await routeTakesImages(deps, callRoute(exec)))) {
    return { shots: [], note: `当前模型不支持图像输入，截图未回传；文件已落盘：${paths}` }
  }
  const inlined = saved.slice(0, MAX_INLINE_IMAGES)
  const note = saved.length > inlined.length
    ? `只内联了前 ${inlined.length} 张截图；其余已落盘：${paths}`
    : `截图已落盘：${paths}`
  return { shots: inlined, note }
}

/**
 * Save one captured shot to the run directory and the attachment store.
 *
 * @param deps - resolved services.
 * @param run - the run the shot belongs to.
 * @param shot - captured bytes.
 * @param label - file name stem.
 * @returns the saved shot reference.
 */
async function saveShot(
  deps: ToolDeps,
  run: AuditRun,
  shot: { data: Buffer; mediaType: 'image/jpeg' | 'image/png'; segment?: { index: number; total: number } },
  label: string,
): Promise<ShotRef> {
  const { shotsDir } = await ensureRunDirs(run.runId)
  const extension = shot.mediaType === 'image/png' ? 'png' : 'jpg'
  const suffix = shot.segment === undefined ? '' : `-seg${shot.segment.index}of${shot.segment.total}`
  const name = `${label}${suffix}.${extension}`
  const path = join(shotsDir, name)
  await writeFile(path, shot.data)
  const ref = await deps.attachments.saveImage({ data: shot.data, mediaType: shot.mediaType, name })
  return {
    attachmentId: ref.attachmentId,
    mediaType: ref.mediaType,
    bytes: ref.bytes,
    width: ref.width,
    height: ref.height,
    path,
  }
}

/**
 * Capture the target and save every band, then align coordinate spaces.
 *
 * @param deps - resolved services.
 * @param run - the run to capture.
 * @param label - file name stem.
 * @param call - the driver call context.
 * @param fullPage - capture the whole scrollable surface.
 * @returns the saved shots.
 */
async function captureRun(
  deps: ToolDeps,
  run: AuditRun,
  label: string,
  call: DriverCallContext,
  fullPage = false,
): Promise<ShotRef[]> {
  const options: DriverShotOptions = { fullPage, targetLongEdge: deps.config().targetLongEdge }
  const captured = await run.driver.screenshot(options, call)
  const seq = String((run.shotSeq += 1)).padStart(3, '0')
  const saved = await Promise.all(captured.shots.map((shot, index) => saveShot(deps, run, shot, `${seq}-${label}-${index + 1}`)))
  const first = saved[0]
  if (first !== undefined) run.driver.syncShotFrame?.(first.width, first.height)
  return saved
}

/**
 * Resolve the run a call refers to, defaulting to the active one.
 *
 * @param deps - resolved services.
 * @param runId - the run named by the call, if any.
 * @returns the run.
 * @throws when no run is open or the named run is not the active one.
 */
function requireRun(deps: ToolDeps, runId?: string): AuditRun {
  const run = deps.session.current()
  if (run === undefined) {
    throw new Error('ux_audit: no browser session is open. Call ux_open first.')
  }
  if (runId !== undefined && runId !== '' && runId !== run.runId) {
    throw new Error(
      `ux_audit: run "${runId}" is not the active run ("${run.runId}"). `
      + 'Only one run is live at a time; call ux_open to start a new one.',
    )
  }
  return run
}

/**
 * Read a target that may be an element index or a text/CSS selector.
 *
 * @param raw - the argument as received.
 * @returns the index when it is one, else the string.
 */
function targetOf(raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined
  const numeric = Number(raw)
  return Number.isInteger(numeric) && String(numeric) === raw ? numeric : raw
}

/**
 * Build the {@link OpenTarget} from the tool arguments.
 *
 * @param args - the `ux_open` arguments.
 * @returns the target descriptor.
 */
function openTargetOf(args: Record<string, unknown>): OpenTarget {
  const targetType = (typeof args.targetType === 'string' ? args.targetType : 'web') as TargetKind
  const pick = (key: string): string | undefined => (typeof args[key] === 'string' && args[key] !== '' ? (args[key] as string) : undefined)
  const built: Record<string, unknown> = { targetType }
  for (const key of ['url', 'cdpUrl', 'pageMatch', 'androidWebView', 'app', 'deviceId', 'appPackage', 'bundleId'] as const) {
    const value = pick(key)
    if (value !== undefined) built[key] = value
  }
  if (typeof args.windowId === 'number') built.windowId = args.windowId
  return built as OpenTarget
}

/** `ux_open`: open a target and hand back the element table plus a screenshot. */
function openTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_open',
    description:
      'Open a target for audit. Default targetType "web" loads a URL in the audit browser (desktop 1440x900 / '
      + 'tablet 768x1024 / mobile 390x844). "cdp" attaches to a running Electron/Tauri/WebView2 app (cdpUrl) or an '
      + 'Android debug WebView (androidWebView). "desktop"/"android"/"ios" drive native windows/devices. '
      + 'Returns a runId, an element table you can address by index, and a screenshot.',
    parameters: {
      targetType: {
        type: 'string',
        enum: ['web', 'cdp', 'desktop', 'android', 'ios'],
        description: 'Platform to audit; defaults to "web".',
      },
      url: { type: 'string', description: 'Page URL. Required for "web"; optional navigation for "cdp".' },
      cdpUrl: { type: 'string', description: 'CDP endpoint for "cdp", e.g. http://127.0.0.1:9222. Loopback only.' },
      pageMatch: { type: 'string', description: 'Substring of page title/URL to pick among multiple CDP pages.' },
      androidWebView: { type: 'string', description: 'Android WebView socket name, or "auto", for a WebView CDP bridge.' },
      app: { type: 'string', description: 'Desktop app name or window title substring ("desktop").' },
      windowId: { type: 'integer', description: 'Desktop window id ("desktop").' },
      deviceId: { type: 'string', description: 'Android device serial ("android"); auto-selected if only one is online.' },
      appPackage: { type: 'string', description: 'Android package to launch ("android").' },
      bundleId: { type: 'string', description: 'iOS bundle id ("ios").' },
      viewport: {
        type: 'string',
        enum: ['desktop', 'tablet', 'mobile'],
        description: 'Viewport preset (web/cdp); defaults to the plugin setting.',
      },
      width: { type: 'integer', description: 'Explicit viewport width, overriding the preset.' },
      height: { type: 'integer', description: 'Explicit viewport height, overriding the preset.' },
      headed: { type: 'boolean', description: 'Show the browser window for this run (web/cdp).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          targetType: { type: 'string', required: true },
          targetLabel: { type: 'string', required: true },
          capabilities: { type: 'json', required: true },
          title: nullableString,
          url: nullableString,
          viewport: { type: 'string', required: true },
          docWidth: { type: 'integer', required: true },
          docHeight: { type: 'integer', required: true },
          overflowX: nullableInteger,
          elements: { type: 'json', required: true },
          elementsTruncated: { type: 'boolean', required: true },
          stale: { type: 'boolean' },
          dumpMs: { type: 'integer' },
          treeSparse: { type: 'boolean' },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return renderShotsSync(value, `open ${value.targetLabel === '' ? '' : value.targetLabel}`.trim())
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const requested: ViewportRequest = args.width !== undefined && args.height !== undefined
        ? { width: args.width, height: args.height }
        : ((args.viewport ?? deps.config().defaultViewport) as ViewportRequest)
      const target = openTargetOf(args as Record<string, unknown>)
      const run = await deps.session.exclusive(() => deps.session.open(target, {
        viewport: requested,
        headed: args.headed ?? deps.config().headed,
        targetLongEdge: deps.config().targetLongEdge,
      }, call))
      await pruneRuns(deps.config().runRetentionDays, run.runId)

      const saved = await captureRun(deps, run, 'open', call)
      const routed = await routeShots(deps, exec, saved)
      const descriptor = run.target
      return {
        runId: run.runId,
        targetType: run.driver.kind,
        targetLabel: descriptor.targetLabel,
        capabilities: run.driver.capabilities as unknown as Record<string, never>,
        title: descriptor.title,
        url: descriptor.url,
        viewport: descriptor.viewport,
        docWidth: descriptor.docWidth,
        docHeight: descriptor.docHeight,
        overflowX: descriptor.overflowX,
        elements: run.elements,
        elementsTruncated: run.tree.truncated,
        ...(run.tree.stale === undefined ? {} : { stale: run.tree.stale }),
        ...(run.tree.dumpMs === undefined ? {} : { dumpMs: run.tree.dumpMs }),
        ...(run.tree.treeSparse === undefined ? {} : { treeSparse: run.tree.treeSparse }),
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_screenshot`: capture the target, the full surface, or one clip. */
function screenshotTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_screenshot',
    description:
      'Capture the current target: the viewport, the whole scrollable surface, or one rectangular clip. '
      + 'Long web pages are split into bands so no host image budget is exceeded. Native targets that cannot take '
      + 'a full-page or clip capture degrade to the current window/screen and say so in the note.',
    parameters: {
      runId: { type: 'string', description: 'Run to capture; defaults to the active run.' },
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable surface instead of the viewport.' },
      x: { type: 'integer', description: 'Clip left edge in screenshot pixels.' },
      y: { type: 'integer', description: 'Clip top edge in screenshot pixels.' },
      width: { type: 'integer', description: 'Clip width in screenshot pixels.' },
      height: { type: 'integer', description: 'Clip height in screenshot pixels.' },
      scale: { type: 'number', description: 'Explicit scale; 1 keeps original pixels. Defaults to the long-edge setting.' },
      format: { type: 'string', enum: ['jpeg', 'png'], description: 'Encoder; defaults to jpeg.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          pageWidth: { type: 'integer', required: true },
          pageHeight: { type: 'integer', required: true },
          scale: { type: 'number', required: true },
          split: { type: 'boolean', required: true },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, `capture ${args.fullPage === true ? 'full page' : 'viewport'}`)
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const run = await deps.session.exclusive(async () => {
        const active = requireRun(deps, args.runId)
        const clip = args.x !== undefined && args.y !== undefined && args.width !== undefined && args.height !== undefined
          ? { x: args.x, y: args.y, width: args.width, height: args.height }
          : undefined
        const options: DriverShotOptions = {
          fullPage: args.fullPage === true,
          ...(clip === undefined ? {} : { clip }),
          ...(args.scale === undefined ? {} : { scale: args.scale }),
          ...(args.format === undefined ? {} : { format: args.format }),
          targetLongEdge: deps.config().targetLongEdge,
        }
        const captured = await active.driver.screenshot(options, call)
        const seq = String((active.shotSeq += 1)).padStart(3, '0')
        const saved = await Promise.all(
          captured.shots.map((shot, index) => saveShot(deps, active, shot, `${seq}-shot-${index + 1}`)),
        )
        const first = saved[0]
        if (first !== undefined) active.driver.syncShotFrame?.(first.width, first.height)
        return { captured, saved }
      })
      const routed = await routeShots(deps, exec, run.saved)
      return {
        pageWidth: run.captured.pageWidth,
        pageHeight: run.captured.pageHeight,
        scale: Number(run.captured.scale.toFixed(3)),
        split: run.captured.split,
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_probe`: run the deterministic checks. */
function probeTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_probe',
    description:
      'Run deterministic checks and return findings with measured values: overflow, truncation, overlap, contrast, '
      + 'focus, console, touch-target (mobile/tablet: interactive targets under 44px) and safe-area (Android WebView: '
      + 'controls inside the notch/gesture band). Omit `checks` to run exactly what the current driver can decide; a '
      + 'requested check the driver cannot decide is returned under `inconclusive`, not as a silent pass.',
    parameters: {
      runId: { type: 'string', description: 'Run to probe; defaults to the active run.' },
      checks: {
        type: 'array',
        items: { type: 'string', enum: [...PROBE_NAMES] },
        description: 'Which probes to run; omit to run the driver capability set.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          findings: { type: 'json', required: true },
          inconclusive: { type: 'json', required: true },
          truncated: { type: 'integer', required: true },
          counts: { type: 'json', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const report = await deps.session.exclusive(async () => {
        const run = requireRun(deps, args.runId)
        const checks: readonly ProbeName[] = args.checks === undefined || args.checks.length === 0
          ? run.driver.capabilities.probes
          : args.checks as readonly ProbeName[]
        return run.driver.probe(checks, call)
      })
      return summarise(report)
    },
  })
}

/** `ux_act`: perform one action and refresh the element table. */
function actTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_act',
    description:
      'Perform one action on the target — click, fill, press a key, scroll, hover, hotkey, or swipe — then return '
      + 'the updated element table and a screenshot. Address the element by its index in the last element table, by '
      + 'visible text, or by screenshot pixel coordinates via x/y (click/hover, any platform).',
    parameters: {
      runId: { type: 'string', description: 'Run to act on; defaults to the active run.' },
      action: {
        type: 'string',
        enum: ['click', 'fill', 'press', 'scroll', 'hover', 'hotkey', 'swipe'],
        required: true,
        description: 'The action to perform.',
      },
      target: {
        type: 'string',
        description: 'Element index from the last table, or visible text / CSS selector. Not used by press/hotkey/swipe-by-coordinates.',
      },
      value: { type: 'string', description: 'Text for fill, key name for press (e.g. Tab, Enter, Escape).' },
      x: { type: 'integer', description: 'Screenshot pixel X (fallback addressing for click/swipe start).' },
      y: { type: 'integer', description: 'Screenshot pixel Y (fallback addressing for click/swipe start).' },
      direction: { type: 'string', enum: ['up', 'down', 'left', 'right'], description: 'Direction for scroll/swipe.' },
      amount: { type: 'integer', description: 'Steps/amount for scroll, or distance for swipe.' },
      keys: { type: 'array', items: { type: 'string' }, description: 'Key combo for hotkey, e.g. ["cmd","w"].' },
      durationMs: { type: 'integer', description: 'Swipe duration in milliseconds.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          target: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          url: nullableString,
          elements: { type: 'json', required: true },
          elementsTruncated: { type: 'boolean', required: true },
          observation: { type: 'json' },
          stale: { type: 'boolean' },
          dumpMs: { type: 'integer' },
          treeSparse: { type: 'boolean' },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, `${args.action} ${args.target ?? ''}`.trim())
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const { result, run } = await deps.session.exclusive(async () => {
        const active = requireRun(deps, args.runId)
        const outcome = await active.driver.act({
          action: args.action as ActionName,
          ...(args.target === undefined ? {} : { target: args.target }),
          ...(args.value === undefined ? {} : { value: args.value }),
          ...(args.x === undefined ? {} : { x: args.x }),
          ...(args.y === undefined ? {} : { y: args.y }),
          ...(args.direction === undefined ? {} : { direction: args.direction }),
          ...(args.amount === undefined ? {} : { amount: args.amount }),
          ...(args.keys === undefined ? {} : { keys: args.keys }),
          ...(args.durationMs === undefined ? {} : { durationMs: args.durationMs }),
        }, active.elements, call)
        const snapshot = await active.driver.readElements(call)
        active.elements = snapshot.elements
        active.tree = snapshot
        active.target = active.driver.describeTarget()
        return { result: outcome, run: active }
      })
      const saved = await captureRun(deps, run, `act-${args.action}`, call)
      const routed = await routeShots(deps, exec, saved)
      return {
        runId: run.runId,
        target: result.target,
        changed: result.changed,
        url: run.target.url,
        elements: run.elements,
        elementsTruncated: run.tree.truncated,
        ...(result.observation === undefined ? {} : { observation: result.observation as unknown as Record<string, never> }),
        ...(run.tree.stale === undefined ? {} : { stale: run.tree.stale }),
        ...(run.tree.dumpMs === undefined ? {} : { dumpMs: run.tree.dumpMs }),
        ...(run.tree.treeSparse === undefined ? {} : { treeSparse: run.tree.treeSparse }),
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_stress`: the destructive form inputs (plus rotate on mobile). */
function stressTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_stress',
    description:
      'Stress one control and report what actually happened, without judging wording: rapid-click (submissions a '
      + 'burst produced and whether a loading/disabled state appeared), long-input (characters the field kept), '
      + 'empty-submit (whether an emptied required form reached the network), and rotate (mobile only: rotate the '
      + 'device and re-check layout). Undecidable dimensions come back under `inconclusive`.',
    parameters: {
      runId: { type: 'string', description: 'Run to stress; defaults to the active run.' },
      selector: {
        type: 'string',
        description: 'Element index or visible text of the control to stress. Not required for "rotate".',
      },
      mode: {
        type: 'string',
        enum: ['rapid-click', 'long-input', 'empty-submit', 'rotate'],
        required: true,
        description: 'Which stress to apply.',
      },
      times: { type: 'integer', description: 'Clicks for rapid-click; defaults to 10.' },
      length: { type: 'integer', description: 'Characters for long-input; defaults to 2000.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          observation: { type: 'json', required: true },
          findings: { type: 'json', required: true },
          inconclusive: { type: 'json', required: true },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, `stress ${args.mode}`)
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const { outcome, run } = await deps.session.exclusive(async () => {
        const active = requireRun(deps, args.runId)
        const result = await active.driver.stress({
          mode: args.mode as StressMode,
          ...(args.selector === undefined ? {} : { selector: String(args.selector) }),
          ...(args.times === undefined ? {} : { times: args.times }),
          ...(args.length === undefined ? {} : { length: args.length }),
        }, active.elements, call)
        const snapshot = await active.driver.readElements(call)
        active.elements = snapshot.elements
        active.tree = snapshot
        return { outcome: result, run: active }
      })
      const saved = await captureRun(deps, run, `stress-${args.mode}`, call)
      const routed = await routeShots(deps, exec, saved)
      return {
        observation: outcome.observation,
        findings: outcome.findings,
        inconclusive: [...outcome.inconclusive],
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_run_flow`: replay a fixed step list. */
function runFlowTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_run_flow',
    description:
      'Replay a fixed sequence of steps against one run and collect per-step evidence, so the same flow can be run '
      + 'before and after a fix and the two probe results compared. Every step screenshot is written to disk; only '
      + 'the last few are attached. Stops at the first failure unless stopOnFailure is false. Steps support goto, '
      + 'viewport, click/fill/press/scroll/hover/hotkey/swipe, rotate, wait and assert.',
    parameters: {
      runId: { type: 'string', description: 'Run to drive; defaults to the active run.' },
      targetType: { type: 'string', enum: ['web', 'cdp', 'desktop', 'android', 'ios'], description: 'Expected target type; a mismatch is an error.' },
      steps: {
        type: 'json',
        required: true,
        description: 'Array of step objects: name, action, and the fields that action needs.',
      },
      stopOnFailure: { type: 'boolean', description: 'Stop at the first failed step; defaults to true.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          steps: { type: 'json', required: true },
          failedAt: { type: 'integer', required: true },
          findings: { type: 'json', required: true },
          inconclusive: { type: 'json', required: true },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return renderShotsSync(value, 'flow')
      },
    },
    async execute(args, exec) {
      const call = callContext(exec)
      const steps = args.steps as unknown as FlowStep[]
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error('ux_audit: ux_run_flow needs a non-empty steps array.')
      }
      const stopOnFailure = args.stopOnFailure ?? true

      const { outcomes, allFindings, allInconclusive, inline, failedAt, run } = await deps.session.exclusive(async () => {
        const active = requireRun(deps, args.runId)
        if (args.targetType !== undefined && args.targetType !== active.driver.kind) {
          throw new Error(`ux_audit: flow declares targetType "${args.targetType}" but the active run is "${active.driver.kind}".`)
        }
        const results: StepOutcome[] = []
        const findings: Finding[] = []
        const inconclusive: InconclusiveItem[] = []
        const shots: ShotRef[] = []
        let firstFailure = -1

        for (const [index, step] of steps.entries()) {
          if (typeof step.name !== 'string' || step.name === '') {
            throw new Error(`ux_audit: step ${index} has no name; every step needs one for the report.`)
          }
          const stepFindings: Finding[] = []
          const stepInconclusive: InconclusiveItem[] = []
          const stepShotPaths: string[] = []
          let reason: string | undefined
          const refreshTree = step.refreshTree ?? true

          try {
            await runFlowStep(active, step, call, stepFindings, stepInconclusive)
          } catch (error) {
            reason = error instanceof Error ? error.message : String(error)
          }

          if ((step.screenshot ?? 'viewport') !== 'none') {
            const saved = await captureRun(deps, active, `flow-${String(index + 1).padStart(2, '0')}-${slug(step.name)}`, call, step.screenshot === 'full')
            stepShotPaths.push(...saved.map((shot) => shot.path))
            shots.push(...saved)
          }
          if (refreshTree) {
            const snapshot = await active.driver.readElements(call)
            active.elements = snapshot.elements
            active.tree = snapshot
          }
          active.target = active.driver.describeTarget()

          const ok = reason === undefined && stepFindings.every((finding) => finding.severity !== 'P0')
          results.push({
            index,
            name: step.name,
            ok,
            findings: stepFindings,
            inconclusive: stepInconclusive,
            shotPaths: stepShotPaths,
            ...(reason === undefined ? {} : { reason }),
          })
          findings.push(...stepFindings)
          inconclusive.push(...stepInconclusive)
          if (!ok && firstFailure < 0) firstFailure = index
          if (!ok && stopOnFailure) break
        }
        return { outcomes: results, allFindings: findings, allInconclusive: inconclusive, inline: shots, failedAt: firstFailure, run: active }
      })

      const tail = inline.slice(-MAX_INLINE_IMAGES)
      const routed = await routeShots(deps, exec, tail)
      return {
        runId: run.runId,
        steps: outcomes,
        failedAt,
        findings: allFindings,
        inconclusive: allInconclusive,
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/**
 * Execute one flow step through the driver, collecting findings and inconclusive items.
 *
 * @param run - the active run.
 * @param step - the step to run.
 * @param call - the driver call context.
 * @param findings - accumulator for step findings.
 * @param inconclusive - accumulator for step inconclusive items.
 */
async function runFlowStep(
  run: AuditRun,
  step: FlowStep,
  call: DriverCallContext,
  findings: Finding[],
  inconclusive: InconclusiveItem[],
): Promise<void> {
  const driver = run.driver
  if (step.action === 'goto') {
    if (step.url === undefined) throw new Error('goto needs a url')
    if (driver.goto === undefined) throw new Error(`${driver.kind} does not support goto`)
    await driver.goto(step.url, call)
  } else if (step.action === 'viewport') {
    if (driver.setViewport === undefined) throw new Error(`${driver.kind} does not support viewport switching`)
    await driver.setViewport(step.viewport ?? 'desktop', call)
  } else if (step.action === 'rotate') {
    const outcome = await driver.stress({ mode: 'rotate' }, run.elements, call)
    findings.push(...outcome.findings)
    inconclusive.push(...outcome.inconclusive)
  } else if (step.action === 'wait') {
    await new Promise((resolve) => setTimeout(resolve, step.ms ?? 500))
  } else if (step.action === 'assert') {
    if (step.expect === undefined && (step.probe === undefined || step.probe.length === 0)) {
      throw new Error('assert needs an expect block or a probe list')
    }
  } else {
    await driver.act({
      action: step.action as ActionName,
      ...(step.target === undefined ? {} : { target: String(step.target) }),
      ...(step.value === undefined ? {} : { value: step.value }),
      ...(step.key === undefined ? {} : { key: step.key }),
      ...(step.keys === undefined ? {} : { keys: step.keys }),
      ...(step.x === undefined ? {} : { x: step.x }),
      ...(step.y === undefined ? {} : { y: step.y }),
      ...(step.direction === undefined ? {} : { direction: step.direction }),
      ...(step.amount === undefined ? {} : { amount: step.amount }),
      ...(step.durationMs === undefined ? {} : { durationMs: step.durationMs }),
    }, run.elements, call)
  }

  if (step.expect !== undefined) {
    const reason = await driver.checkExpectation(step.expect, call)
    if (reason !== undefined) throw new Error(reason)
  }
  if (step.probe !== undefined && step.probe.length > 0) {
    const report = await driver.probe(step.probe, call)
    findings.push(...report.findings)
    inconclusive.push(...report.inconclusive)
  }
}

/** `ux_report`: write the graded report and return its preview link. */
function reportTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_report',
    description:
      'Write a graded (P0/P1) HTML report plus findings.json for the current run and return a preview URL. '
      + 'Pass the findings you want recorded; the report escapes everything and serves from the host with a '
      + 'script-free content policy. The header names the platform, target and viewport.',
    parameters: {
      runId: { type: 'string', description: 'Run to report on; defaults to the active run.' },
      findings: {
        type: 'json',
        required: true,
        description:
          'Array of {severity, title, evidence, probe?, selector?}. Pass probe through from ux_probe so the '
          + 'report names the check that found the issue; it defaults to "report" when omitted.',
      },
      inconclusive: {
        type: 'json',
        description: 'Array of {probe, reason, count} for checks that could not decide.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          reportPath: { type: 'string', required: true },
          findingsPath: { type: 'string', required: true },
          previewUrl: { type: 'string', required: true },
          counts: { type: 'json', required: true },
          truncated: { type: 'integer', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args) {
      const run = requireRun(deps, args.runId)
      const incoming = args.findings as unknown as {
        severity?: string
        title?: string
        evidence?: unknown
        probe?: string
        selector?: string
      }[]
      if (!Array.isArray(incoming)) throw new Error('ux_audit: ux_report needs a findings array.')

      const findings: Finding[] = incoming.map((raw, index) => {
        const severity = raw.severity === 'P0' || raw.severity === 'P1' ? raw.severity : undefined
        if (severity === undefined) {
          throw new Error(`ux_audit: finding ${index} has severity "${String(raw.severity)}"; use "P0" or "P1".`)
        }
        if (typeof raw.title !== 'string' || raw.title === '') {
          throw new Error(`ux_audit: finding ${index} has no title.`)
        }
        return {
          probe: typeof raw.probe === 'string' && raw.probe !== '' ? raw.probe : 'report',
          severity,
          title: raw.title,
          ...(raw.selector === undefined ? {} : { selector: raw.selector }),
          detail: normaliseEvidence(raw.evidence),
        }
      })
      const inconclusive = Array.isArray(args.inconclusive)
        ? (args.inconclusive as unknown as InconclusiveItem[])
        : []
      const descriptor = run.target

      const output = await writeReport(
        {
          runId: run.runId,
          url: descriptor.url,
          targetType: run.driver.kind,
          targetLabel: descriptor.targetLabel,
          viewport: descriptor.viewport,
          findings,
          inconclusive,
          truncated: 0,
        },
        deps.config().maxFindings,
      )
      deps.logger.info(`ux-audit: report written to ${output.reportPath}`)
      return {
        runId: run.runId,
        reportPath: output.reportPath,
        findingsPath: output.findingsPath,
        previewUrl: previewUrl(run.runId),
        counts: output.counts,
        truncated: output.truncated,
      }
    },
  })
}

/** `ux_close`: release the target and its resources. */
function closeTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_close',
    description:
      'Close the current audit target and release its resources (browser profile lock / CDP attach / adb forward / '
      + 'logcat). Call this when an audit is finished; an idle session also closes itself after the configured '
      + 'idle timeout.',
    parameters: {
      runId: { type: 'string', description: 'Run to close; defaults to the active run.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          closed: { type: 'boolean', required: true },
          runId: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return [{ type: 'text', text: JSON.stringify(value) }]
      },
    },
    async execute(args) {
      const run = deps.session.current()
      const closed = await deps.session.exclusive(() => deps.session.close('user', args.runId))
      return { closed, runId: run?.runId ?? args.runId ?? '' }
    },
  })
}

/**
 * Build the eight tool definitions.
 *
 * @param deps - resolved services.
 * @returns the definitions to hand to `ctx.toolsets.register`.
 */
export function createTools(deps: ToolDeps) {
  return [
    openTool(deps),
    screenshotTool(deps),
    probeTool(deps),
    actTool(deps),
    stressTool(deps),
    runFlowTool(deps),
    reportTool(deps),
    closeTool(deps),
  ]
}

/**
 * Render a shot-carrying value: its JSON text, then its screenshots.
 *
 * @param value - the canonical tool value.
 * @param label - short description of what was captured.
 * @returns the content blocks.
 */
function renderShotsSync(value: ShotCarrier & { targetLabel?: string }, label: string): ContentBlock[] {
  const inlined = value.shots.slice(0, MAX_INLINE_IMAGES)
  const blocks: ContentBlock[] = [{
    type: 'text',
    text: `${JSON.stringify(value)}\n${label}: ${inlined.length} 张截图${value.note === '' ? '' : ` · ${value.note}`}`,
  }]
  for (const shot of inlined) {
    blocks.push({
      type: 'image',
      attachment: {
        attachmentId: shot.attachmentId,
        mediaType: shot.mediaType,
        bytes: shot.bytes,
        width: shot.width,
        height: shot.height,
      },
    } as ContentBlock)
  }
  return blocks
}

/**
 * Reduce a probe report to the shape the tool schema declares.
 *
 * @param report - the probe report.
 * @returns the tool value.
 */
function summarise(report: ProbeReport): {
  findings: Finding[]
  inconclusive: InconclusiveItem[]
  truncated: number
  counts: Record<string, number>
} {
  const counts: Record<string, number> = { P0: 0, P1: 0 }
  for (const finding of report.findings) counts[finding.severity] = (counts[finding.severity] ?? 0) + 1
  return {
    findings: report.findings,
    inconclusive: report.inconclusive,
    truncated: report.truncated,
    counts,
  }
}

/**
 * Turn arbitrary evidence into the flat record the report renders.
 *
 * @param evidence - whatever the caller passed.
 * @returns a flat string/number/boolean record.
 */
function normaliseEvidence(evidence: unknown): Record<string, string | number | boolean> {
  if (evidence === undefined || evidence === null) return {}
  if (typeof evidence !== 'object') return { evidence: String(evidence) }
  const detail: Record<string, string | number | boolean> = {}
  for (const [key, value] of Object.entries(evidence as Record<string, unknown>)) {
    if (value === null || value === undefined) continue
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') {
      detail[key] = value
      continue
    }
    detail[key] = JSON.stringify(value).slice(0, 200)
  }
  return detail
}

/**
 * Make a step name safe for a file name.
 *
 * @param name - the step's label.
 * @returns a slug of at most 32 characters.
 */
function slug(name: string): string {
  const cleaned = name.replace(/[^\p{L}\p{N}]+/gu, '-').replace(/^-+|-+$/gu, '')
  return (cleaned === '' ? 'step' : cleaned).slice(0, 32)
}
