/**
 * The eight model-facing tools.
 *
 * Every tool returns screenshots as image content blocks, which is the whole
 * point: the calling model is multimodal, so the audit's visual half is its own
 * judgement rather than a second VLM's. Two rules follow from that and are
 * enforced here rather than left to the caller:
 *
 *  - **A route that cannot take an image gets text, and is told why.** The host
 *    rewrites an image block to a placeholder for a text-only route, after which
 *    the model answers confidently about an image it never saw. So the route's
 *    declared modalities are checked first, and the screenshot becomes a file
 *    path plus a sentence saying it was not attached.
 *  - **One result inlines at most {@link MAX_INLINE_IMAGES} images.** The host
 *    refuses a message above 20 images; a 30-step flow would otherwise fail on
 *    its last step for a reason that has nothing to do with the page. Every
 *    capture is still written to disk, and the value carries its path.
 *
 * `render` is where images are attached, never `execute`: a renderer runs once
 * per logged call, including on replay, and it must be a pure function of the
 * value. The attachment references therefore ride inside the canonical value.
 *
 * @module @logictan/dsh-ux-audit/tools
 */
import { writeFile } from 'node:fs/promises'
import { join } from 'node:path'

import { defineTool } from '@deepseek-ai/dsh-tools'
import type { ContentBlock } from '@deepseek-ai/dsh-llm'

import type { AuditRun, BrowserSession, ElementRef } from './browser.js'
import { readElementTable, resolveViewport } from './browser.js'
import type { UxAuditConfig } from './config.js'
import type { ActionName, FlowStep, StepOutcome } from './flow.js'
import { checkExpectation, performAction, runProbes } from './flow.js'
import type { Finding, Inconclusive, ProbeName, ProbeReport } from './probes.js'
import { consoleFindings, PROBE_NAMES } from './probes.js'
import { ensureRunDirs, pruneRuns, writeReport } from './report.js'
import { previewUrl } from './routes.js'
import { capture, MAX_INLINE_IMAGES } from './shots.js'
import type { Shot } from './shots.js'
import type { StressMode } from './stress.js'
import { runStress } from './stress.js'

/** Name the toolset registers under; also what `get_tools` is asked for. */
export const TOOLSET_NAME = 'ux_audit'

/** Model-facing "when to use this" line. */
export const TOOLSET_DESCRIPTION =
  'Audit a web page for UI/UX defects: screenshots for your own visual review, plus deterministic probes for overflow, '
  + 'truncation, overlap, contrast, focus order and console errors, form stress, and a P0/P1 report with a preview link.'

/**
 * The rules handed to the model when it loads this group.
 *
 * Deliberately short and operational: the audit *methodology* lives in the
 * `ux-critic` skill, which is loaded when the work actually starts. This only
 * carries what would otherwise be guessed wrong on the first call.
 */
export const TOOLSET_GUIDANCE = [
  'Call ux_open first; it returns a runId and an element table.',
  'Address elements by their index in that table, or by visible text. A text match that hits several elements is an error on purpose — refine it rather than guessing.',
  'ux_act refreshes the element table; indices from an older table may be stale.',
  'Screenshots come back as images so you can judge them yourself. If the current model cannot take images, they are written to disk and the path is returned instead.',
  'Finish with ux_report, then ux_close to release the browser.',
].join('\n')

/**
 * One attachment reference as the tool value carries it.
 *
 * A type alias, not an interface: tool values must satisfy `JsonValue`, and an
 * interface has no implicit index signature, so it fails to assign.
 */
export type ShotRef = {
  readonly attachmentId: string
  readonly mediaType: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly path: string
}

/** Services the tools need, resolved once by the host half. */
export interface ToolDeps {
  readonly session: BrowserSession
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

/**
 * The shot reference as a schema node.
 *
 * Spelled out rather than declared `type: 'json'` for one reason: `render` must
 * receive a concrete `ShotRef[]`, and a `json` node infers `JsonValue`, whose
 * `null` member cannot be indexed. Declaring the fields also documents what the
 * model is being handed.
 */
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

/**
 * Whether the calling route accepts images.
 *
 * Absent `inputModalities` means unknown, and unknown is treated as "no":
 * sending an image to a route that cannot take one is not a degraded run, it is
 * a request the host silently rewrites into placeholder text.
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
 * @returns the provider and model, or undefined when the host cannot name them.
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
 * The route's declared modalities are consulted *here*, in `execute`, and the
 * answer is baked into the value: a route that cannot take an image gets an
 * empty `shots` array and the file paths in `note`. `render` is then a pure
 * function of the value, which is what lets a logged call replay without
 * re-asking the host who answered it. It also means the host never receives an
 * image block it would silently rewrite into a placeholder.
 *
 * @param deps - resolved services.
 * @param exec - the call being executed.
 * @param saved - every shot written to disk, in reading order.
 * @returns the inline subset and the note describing the whole set.
 */
async function routeShots(
  deps: ToolDeps,
  exec: unknown,
  saved: readonly ShotRef[],
): Promise<ShotCarrier> {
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
 * Save one captured shot to the run directory and to the attachment store.
 *
 * @param deps - resolved services.
 * @param run - the run the shot belongs to.
 * @param shot - captured bytes.
 * @param label - file name stem.
 * @returns the saved shot reference.
 */
async function saveShot(deps: ToolDeps, run: AuditRun, shot: Shot, label: string): Promise<ShotRef> {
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
 * Capture the current page and save every band.
 *
 * @param deps - resolved services.
 * @param run - the run to capture.
 * @param label - file name stem.
 * @param fullPage - capture the whole scrollable page.
 * @returns the saved shots.
 */
async function captureRun(
  deps: ToolDeps,
  run: AuditRun,
  label: string,
  fullPage = false,
): Promise<ShotRef[]> {
  const captured = await capture(run.page, { fullPage, targetLongEdge: deps.config().targetLongEdge })
  return Promise.all(captured.shots.map((shot, index) => saveShot(deps, run, shot, `${label}-${index + 1}`)))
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
  deps.session.touch()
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

/** `ux_open`: navigate, size the viewport, and hand back the element table. */
function openTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_open',
    description:
      'Open a URL in the audit browser at a desktop (1440x900) or mobile (390x844) viewport. '
      + 'Returns a runId, an element table you can address by index, and a screenshot you can look at.',
    parameters: {
      url: { type: 'string', required: true, description: 'Page URL to audit.' },
      viewport: {
        type: 'string',
        enum: ['desktop', 'mobile'],
        description: 'Viewport preset; defaults to the plugin setting.',
      },
      width: { type: 'integer', description: 'Explicit viewport width, overriding the preset.' },
      height: { type: 'integer', description: 'Explicit viewport height, overriding the preset.' },
      headed: { type: 'boolean', description: 'Show the browser window for this run.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          title: { type: 'string', required: true },
          url: { type: 'string', required: true },
          viewport: { type: 'string', required: true },
          docWidth: { type: 'integer', required: true },
          docHeight: { type: 'integer', required: true },
          overflowX: { type: 'integer', required: true },
          elements: { type: 'json', required: true },
          elementsTruncated: { type: 'boolean', required: true },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, args.url)
      },
    },
    async execute(args, exec) {
      const requested = args.width !== undefined && args.height !== undefined
        ? { width: args.width, height: args.height }
        : args.viewport
      const run = await deps.session.exclusive(() => deps.session.open(args.url, requested, args.headed))
      await pruneRuns(deps.config().runRetentionDays, run.runId)
      deps.session.touch()

      const metrics = await run.page.evaluate(() => ({
        width: Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth),
        height: Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight),
        overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      }))
      run.elements = await readElementTable(run.page)
      const saved = await captureRun(deps, run, 'open')
      const routed = await routeShots(deps, exec, saved)
      return {
        runId: run.runId,
        title: await run.page.title(),
        url: run.page.url(),
        viewport: `${run.viewport.width}x${run.viewport.height}`,
        docWidth: metrics.width,
        docHeight: metrics.height,
        overflowX: metrics.overflowX,
        elements: run.elements,
        elementsTruncated: run.elements.length >= 120,
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_screenshot`: capture the viewport, the full page, or one clip. */
function screenshotTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_screenshot',
    description:
      'Capture the current page: the viewport, the whole scrollable page, or one rectangular clip. '
      + 'Long pages are split into bands so no host image budget is exceeded, and each band is returned separately.',
    parameters: {
      runId: { type: 'string', description: 'Run to capture; defaults to the active run.' },
      fullPage: { type: 'boolean', description: 'Capture the whole scrollable page instead of the viewport.' },
      x: { type: 'integer', description: 'Clip left edge in CSS pixels.' },
      y: { type: 'integer', description: 'Clip top edge in CSS pixels.' },
      width: { type: 'integer', description: 'Clip width in CSS pixels.' },
      height: { type: 'integer', description: 'Clip height in CSS pixels.' },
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
      const run = requireRun(deps, args.runId)
      const clip = args.x !== undefined && args.y !== undefined && args.width !== undefined && args.height !== undefined
        ? { x: args.x, y: args.y, width: args.width, height: args.height }
        : undefined
      const captured = await capture(run.page, {
        ...(args.fullPage === undefined ? {} : { fullPage: args.fullPage }),
        ...(clip === undefined ? {} : { clip }),
        ...(args.scale === undefined ? {} : { scale: args.scale }),
        ...(args.format === undefined ? {} : { format: args.format }),
        targetLongEdge: deps.config().targetLongEdge,
      })
      const saved = await Promise.all(
        captured.shots.map((shot, index) => saveShot(deps, run, shot, `shot-${index + 1}`)),
      )
      const routed = await routeShots(deps, exec, saved)
      return {
        pageWidth: captured.pageWidth,
        pageHeight: captured.pageHeight,
        scale: Number(captured.scale.toFixed(3)),
        split: captured.split,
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
      'Run deterministic checks and return findings with measured values: '
      + 'overflow (horizontal scrollbar or clipped content), truncation (ellipsis), overlap (interactive elements), '
      + 'contrast (WCAG ratio with ancestor background compositing), focus (modal focus, traps, missing focus styles), '
      + 'console (page errors and failed requests observed since the run started).',
    parameters: {
      runId: { type: 'string', description: 'Run to probe; defaults to the active run.' },
      checks: {
        type: 'array',
        items: { type: 'string', enum: [...PROBE_NAMES] },
        description: 'Which probes to run; omit for all of them.',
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
    async execute(args) {
      const run = requireRun(deps, args.runId)
      const checks: readonly ProbeName[] = args.checks === undefined || args.checks.length === 0
        ? PROBE_NAMES
        : args.checks as readonly ProbeName[]
      const report = await runProbes(run.page, checks, consoleFindings(run.consoleEvents))
      return summarise(report)
    },
  })
}

/** `ux_act`: perform one action and refresh the element table. */
function actTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_act',
    description:
      'Perform one action on the page — click, fill, press a key, scroll to an element, or hover — '
      + 'then return the updated element table and a screenshot. Address the element by its index in the last '
      + 'element table, or by visible text.',
    parameters: {
      runId: { type: 'string', description: 'Run to act on; defaults to the active run.' },
      action: {
        type: 'string',
        enum: ['click', 'fill', 'press', 'scroll', 'hover'],
        required: true,
        description: 'The action to perform.',
      },
      target: {
        type: 'string',
        description: 'Element index from the last table, or visible text / CSS selector. Not used by press.',
      },
      value: { type: 'string', description: 'Text for fill, key name for press (e.g. Tab, Enter, Escape).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          runId: { type: 'string', required: true },
          target: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          url: { type: 'string', required: true },
          elements: { type: 'json', required: true },
          elementsTruncated: { type: 'boolean', required: true },
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, `${args.action} ${args.target ?? ''}`.trim())
      },
    },
    async execute(args, exec) {
      const run = requireRun(deps, args.runId)
      const result = await performAction(
        run.page,
        args.action as ActionName,
        targetOf(args.target),
        args.value,
        run.elements,
      )
      run.elements = await readElementTable(run.page)
      const saved = await captureRun(deps, run, `act-${args.action}`)
      const routed = await routeShots(deps, exec, saved)
      return {
        runId: run.runId,
        target: result.target,
        changed: result.changed,
        url: run.page.url(),
        elements: run.elements,
        elementsTruncated: run.elements.length >= 120,
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_stress`: the three destructive form inputs. */
function stressTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_stress',
    description:
      'Stress one control and report what actually happened, without judging wording: '
      + 'rapid-click (how many submission requests a burst of clicks produced, and whether a loading/disabled state appeared), '
      + 'long-input (how many characters the field kept, and whether truncation was silent), '
      + 'empty-submit (whether an emptied required form still reached the network).',
    parameters: {
      runId: { type: 'string', description: 'Run to stress; defaults to the active run.' },
      selector: {
        type: 'string',
        required: true,
        description: 'Element index or visible text of the control to stress.',
      },
      mode: {
        type: 'string',
        enum: ['rapid-click', 'long-input', 'empty-submit'],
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
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(args, value) {
        return renderShotsSync(value, `stress ${args.mode}`)
      },
    },
    async execute(args, exec) {
      const run = requireRun(deps, args.runId)
      const { observation, findings } = await runStress(
        run.page,
        args.mode as StressMode,
        String(args.selector),
        run.elements,
        args.times,
        args.length,
      )
      run.elements = await readElementTable(run.page)
      const saved = await captureRun(deps, run, `stress-${args.mode}`)
      const routed = await routeShots(deps, exec, saved)
      return { observation, findings, shots: routed.shots, note: routed.note }
    },
  })
}

/** `ux_run_flow`: replay a fixed step list. */
function runFlowTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_run_flow',
    description:
      'Replay a fixed sequence of steps against one run and collect per-step evidence, so the same flow can be run '
      + 'before and after a fix and the two probe results compared. Every step screenshot is written to disk; '
      + 'only the last few are attached as images. Stops at the first failure unless stopOnFailure is false.',
    parameters: {
      runId: { type: 'string', description: 'Run to drive; defaults to the active run.' },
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
          shots: shotsProperty,
          note: { type: 'string', required: true },
        },
      },
      render(_args, value) {
        return renderShotsSync(value, 'flow')
      },
    },
    async execute(args, exec) {
      const run = requireRun(deps, args.runId)
      const steps = args.steps as unknown as FlowStep[]
      if (!Array.isArray(steps) || steps.length === 0) {
        throw new Error('ux_audit: ux_run_flow needs a non-empty steps array.')
      }
      const stopOnFailure = args.stopOnFailure ?? true
      const outcomes: StepOutcome[] = []
      const allFindings: Finding[] = []
      const inline: ShotRef[] = []
      let failedAt = -1

      for (const [index, step] of steps.entries()) {
        if (typeof step.name !== 'string' || step.name === '') {
          throw new Error(`ux_audit: step ${index} has no name; every step needs one for the report.`)
        }
        const shotPaths: string[] = []
        const stepFindings: Finding[] = []
        let reason: string | undefined

        try {
          if (step.action === 'goto') {
            if (step.url === undefined) throw new Error('goto needs a url')
            await run.page.goto(step.url, { waitUntil: 'domcontentloaded' })
          } else if (step.action === 'viewport') {
            const size = resolveViewport(step.viewport ?? 'desktop')
            await run.page.setViewportSize(size)
            run.viewport = size
          } else if (step.action === 'wait') {
            await run.page.waitForTimeout(step.ms ?? 500)
          } else if (step.action === 'assert') {
            // A probe-only `assert` is legitimate and is how a flow compares
            // finding sets before and after a fix ("which probe turned green").
            // Only a step that would decide nothing at all is an authoring error.
            if (step.expect === undefined && (step.probe === undefined || step.probe.length === 0)) {
              throw new Error('assert needs an expect block or a probe list')
            }
          } else {
            await performAction(
              run.page,
              step.action as ActionName,
              targetOf(step.target === undefined ? undefined : String(step.target)),
              step.value ?? step.key,
              run.elements,
            )
          }

          if (step.expect !== undefined) {
            reason = await checkExpectation(run.page, step.expect, run.consoleEvents.length)
          }
          if (step.probe !== undefined && step.probe.length > 0) {
            const report = await runProbes(run.page, step.probe, consoleFindings(run.consoleEvents))
            stepFindings.push(...report.findings)
          }
        } catch (error) {
          reason = error instanceof Error ? error.message : String(error)
        }

        if ((step.screenshot ?? 'viewport') !== 'none') {
          const captured = await capture(run.page, {
            fullPage: step.screenshot === 'full',
            targetLongEdge: deps.config().targetLongEdge,
          })
          const saved = await Promise.all(
            captured.shots.map((shot, shotIndex) =>
              saveShot(deps, run, shot, `flow-${String(index + 1).padStart(2, '0')}-${slug(step.name)}-${shotIndex + 1}`)),
          )
          shotPaths.push(...saved.map((shot) => shot.path))
          inline.push(...saved)
        }

        const ok = reason === undefined && stepFindings.every((finding) => finding.severity !== 'P0')
        outcomes.push({
          index,
          name: step.name,
          ok,
          findings: stepFindings,
          shotPaths,
          ...(reason === undefined ? {} : { reason }),
        })
        allFindings.push(...stepFindings)
        if (!ok && failedAt < 0) failedAt = index
        if (!ok && stopOnFailure) break
        run.elements = await readElementTable(run.page)
      }

      // Only the tail travels inline: a 30-step flow would otherwise exceed the
      // host's 20-image message budget and fail for a reason unrelated to the page.
      const tail = inline.slice(-MAX_INLINE_IMAGES)
      const routed = await routeShots(deps, exec, tail)
      return {
        runId: run.runId,
        steps: outcomes,
        failedAt,
        findings: allFindings,
        shots: routed.shots,
        note: routed.note,
      }
    },
  })
}

/** `ux_report`: write the graded report and return its preview link. */
function reportTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_report',
    description:
      'Write a graded (P0/P1) HTML report plus findings.json for the current run and return a preview URL. '
      + 'Pass the findings you want recorded; the report escapes everything and serves from the host with a '
      + 'script-free content policy.',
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
          // Preserve the probe that found it: a report that labels a contrast
          // finding as "report" hides which check to trust.
          probe: typeof raw.probe === 'string' && raw.probe !== '' ? raw.probe : 'report',
          severity,
          title: raw.title,
          ...(raw.selector === undefined ? {} : { selector: raw.selector }),
          detail: normaliseEvidence(raw.evidence),
        }
      })
      const inconclusive = Array.isArray(args.inconclusive)
        ? (args.inconclusive as unknown as { probe: string; reason: string; count: number }[])
        : []

      const output = await writeReport(
        {
          runId: run.runId,
          url: run.page.url(),
          viewport: `${run.viewport.width}x${run.viewport.height}`,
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

/** `ux_close`: release the browser and the profile lock. */
function closeTool(deps: ToolDeps) {
  return defineTool({
    name: 'ux_close',
    description:
      'Close the audit browser and release the Chrome profile lock. Call this when an audit is finished; '
      + 'an idle session also closes itself after the configured idle timeout.',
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
      const closed = await deps.session.exclusive(() => deps.session.close(args.runId))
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
 * The image blocks are decided here rather than in `execute` because a renderer
 * must be a pure function of the logged value — the route that answered the call
 * is not re-consulted on replay, so a value recorded without images stays
 * without them, which is the honest outcome for a text-only route.
 *
 * @param value - the canonical tool value.
 * @param label - short description of what was captured.
 * @returns the content blocks.
 */
function renderShotsSync(value: ShotCarrier, label: string): ContentBlock[] {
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
  inconclusive: Inconclusive[]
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
