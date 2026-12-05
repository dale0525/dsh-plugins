/**
 * The audit browser: one persistent-context session per profile.
 *
 * Three decisions worth stating, because each one is a failure mode:
 *
 *  - **`launchPersistentContext` over `launch`.** A profile on disk is what
 *    carries a login across runs. `playwright-core` with `channel: 'chrome'`
 *    drives the Chrome already installed on the machine, so nothing is
 *    downloaded — the same shape `dsh-browser-agent` uses for its CDP attach.
 *  - **One context per profile, serialised.** Chrome takes an exclusive lock on
 *    a `--user-data-dir`; two contexts on one profile do not "both work", the
 *    second one fails deep inside the browser with an error that reads like a
 *    crash. A queue makes that a wait instead of a fault.
 *  - **Idle close.** A headless Chrome left running after a run holds the
 *    profile lock and pins memory for the life of the host process, so the
 *    context closes itself after `idleTimeoutSec` of no calls.
 *
 * @module @logictan/dsh-ux-audit/browser
 */
import { randomUUID } from 'node:crypto'
import { join } from 'node:path'

import { chromium } from 'playwright-core'
import type { BrowserContext, Page } from 'playwright-core'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

import type { UxAuditConfig } from './config.js'
import { VIEWPORTS } from './config.js'
import { attachConsoleListeners } from './probes.js'
import type { ConsoleEvent } from './probes.js'

/** A viewport request, by preset name or explicit size. */
export type ViewportRequest = 'desktop' | 'mobile' | { readonly width: number; readonly height: number }

/** One audit run: a page, its console log, and the element table last returned. */
export interface AuditRun {
  readonly runId: string
  readonly context: BrowserContext
  readonly page: Page
  readonly consoleEvents: ConsoleEvent[]
  readonly detachConsole: () => void
  /** Elements from the most recent `ux_open` / `ux_act`, addressable by index. */
  elements: ElementRef[]
  /** Viewport the page currently has, so a `headed` change can be detected. */
  viewport: { readonly width: number; readonly height: number }
  /** Whether this run's browser window is visible. */
  headed: boolean
}

/**
 * One addressable element in the table a tool returns.
 *
 * A type alias, not an interface: tool values must satisfy `JsonValue`, and an
 * interface has no implicit index signature, so it fails to assign.
 */
export type ElementRef = {
  readonly index: number
  readonly role: string
  readonly name: string
  readonly selector: string
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

/** Elements one table carries before it is truncated. */
export const MAX_ELEMENTS_PER_TABLE = 120

/**
 * The session that owns the browser.
 *
 * Holds at most one context per profile and serialises every operation that
 * touches it, so two tool calls can never race the profile lock.
 */
export class BrowserSession {
  private context: BrowserContext | undefined
  private run: AuditRun | undefined
  private idleTimer: ReturnType<typeof setTimeout> | undefined
  private queue: Promise<unknown> = Promise.resolve()
  private disposed = false

  /**
   * @param config - resolved plugin configuration.
   * @param logger - host logger for lifecycle lines.
   */
  constructor(
    private readonly config: () => UxAuditConfig,
    private readonly logger: { info(message: string): void; warn(message: string): void },
  ) {}

  /** The active run, or undefined when nothing is open. */
  current(): AuditRun | undefined {
    return this.run
  }

  /**
   * Run one operation with exclusive access to the browser.
   *
   * @param body - the operation.
   * @returns whatever the operation returns.
   */
  exclusive<T>(body: () => Promise<T>): Promise<T> {
    const next = this.queue.then(body, body)
    this.queue = next.catch(() => undefined)
    return next
  }

  /**
   * Open a page, reusing the current one when the viewport and visibility match.
   *
   * @param url - the page to load.
   * @param viewport - preset name or explicit size; defaults to config.
   * @param headed - whether the window is shown; defaults to config.
   * @returns the run, with its element table refreshed.
   */
  async open(url: string, viewport?: ViewportRequest, headed?: boolean): Promise<AuditRun> {
    const size = resolveViewport(viewport ?? this.config().defaultViewport)
    const visible = headed ?? this.config().headed
    this.clearIdleTimer()

    if (this.run !== undefined) {
      const sameShape = this.run.headed === visible
        && this.run.viewport.width === size.width
        && this.run.viewport.height === size.height
      if (sameShape) {
        await this.run.page.goto(url, { waitUntil: 'domcontentloaded' })
        await this.run.page.setViewportSize(size)
        return this.run
      }
      await this.close()
    }

    const context = await this.launch(size, visible)
    const page = context.pages()[0] ?? (await context.newPage())
    await page.setViewportSize(size)
    const consoleEvents: ConsoleEvent[] = []
    const detachConsole = attachConsoleListeners(page, consoleEvents)
    await page.goto(url, { waitUntil: 'domcontentloaded' })

    const run: AuditRun = {
      runId: newRunId(),
      context,
      page,
      consoleEvents,
      detachConsole,
      elements: [],
      viewport: size,
      headed: visible,
    }
    this.context = context
    this.run = run
    this.logger.info(`ux-audit: opened ${url} as ${run.runId} (${size.width}x${size.height}, headed=${visible})`)
    return run
  }

  /**
   * Close the browser and release the profile lock.
   *
   * @param runId - close only this run; omit to close whatever is open.
   * @returns whether a context was closed.
   */
  async close(runId?: string): Promise<boolean> {
    this.clearIdleTimer()
    const run = this.run
    if (run === undefined) return false
    if (runId !== undefined && runId !== run.runId) return false
    this.run = undefined
    this.context = undefined
    run.detachConsole()
    await run.context.close().catch((error: unknown) => {
      this.logger.warn(`ux-audit: closing ${run.runId} failed: ${String(error)}`)
    })
    return true
  }

  /** Restart the idle countdown after a call; no-op when the timer is disabled. */
  touch(): void {
    this.clearIdleTimer()
    const seconds = this.config().idleTimeoutSec
    if (seconds <= 0 || this.run === undefined) return
    this.idleTimer = setTimeout(() => {
      void this.exclusive(() => this.close())
    }, seconds * 1000)
    this.idleTimer.unref?.()
  }

  /** Close everything and stop accepting work; called from the plugin's dispose. */
  async dispose(): Promise<void> {
    this.disposed = true
    await this.close()
  }

  /** Whether dispose already ran, so a late call fails loudly instead of hanging. */
  isDisposed(): boolean {
    return this.disposed
  }

  /**
   * Start the browser at one viewport.
   *
   * @param size - viewport to open at.
   * @param headed - whether the window is shown.
   * @returns the new context.
   */
  private async launch(
    size: { width: number; height: number },
    headed: boolean,
  ): Promise<BrowserContext> {
    const profileDir = this.profileDir()
    return chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: !headed,
      viewport: size,
      args: ['--no-first-run', '--no-default-browser-check'],
    })
  }

  /**
   * Resolve the profile directory, honouring an explicit config value.
   *
   * The config default is an empty string rather than an expanded path: writing
   * `$DSH_HOME/...` into the settings file would store a literal that means
   * nothing outside a shell, and expanding it at declaration time would freeze
   * the value before the host has resolved its own home.
   *
   * @returns the absolute profile directory.
   */
  private profileDir(): string {
    const configured = this.config().profileDir.trim()
    if (configured !== '') return configured
    return join(resolveDshHome(), 'ux-audit-profile')
  }

  /** Cancel a pending idle close. */
  private clearIdleTimer(): void {
    if (this.idleTimer === undefined) return
    clearTimeout(this.idleTimer)
    this.idleTimer = undefined
  }
}

/**
 * Turn a viewport request into concrete pixels.
 *
 * @param request - preset name or explicit size.
 * @returns the viewport size.
 */
export function resolveViewport(request: ViewportRequest): { width: number; height: number } {
  if (request === 'desktop') return VIEWPORTS.desktop
  if (request === 'mobile') return VIEWPORTS.mobile
  return { width: Math.max(1, request.width), height: Math.max(1, request.height) }
}

/**
 * Read the addressable element table of the current page.
 *
 * @param page - the live page.
 * @returns the elements, capped at {@link MAX_ELEMENTS_PER_TABLE}.
 */
export async function readElementTable(page: Page): Promise<ElementRef[]> {
  const raw = await page.evaluate(elementTableScript, { limit: MAX_ELEMENTS_PER_TABLE })
  return raw.map((element, index) => ({ index, ...element }))
}

/**
 * Resolve a numeric element index against a run's last table.
 *
 * @param run - the run whose table the index refers to.
 * @param index - the index the model saw.
 * @returns the element.
 * @throws when the index is outside the table, naming the valid range.
 */
export function elementAt(run: AuditRun, index: number): ElementRef {
  const element = run.elements[index]
  if (element === undefined) {
    throw new Error(
      `ux_audit: element index ${index} is outside the last element table (0..${run.elements.length - 1}). `
      + 'Call ux_open or ux_act again to refresh the table before addressing an element by index.',
    )
  }
  return element
}

/**
 * Build one run id: sortable, filesystem-safe, and unguessable enough that a
 * route cannot be walked by incrementing a counter.
 *
 * @returns the run id.
 */
function newRunId(): string {
  const stamp = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14)
  return `${stamp}-${randomUUID().slice(0, 8)}`
}

/** Raw element row, mirrored by the page-side literal. */
interface RawElement {
  readonly role: string
  readonly name: string
  readonly selector: string
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
}

/**
 * In-page element table. Self-contained by contract.
 *
 * @param options - row budget.
 * @returns the addressable elements in DOM order.
 */
function elementTableScript(options: { limit: number }): RawElement[] {
  const CANDIDATES = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[role="checkbox"],[role="menuitem"],[tabindex]:not([tabindex="-1"])'
  const rows: RawElement[] = []
  for (const element of Array.from(document.querySelectorAll(CANDIDATES))) {
    if (rows.length >= options.limit) break
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    const style = getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none' || Number(style.opacity) === 0) continue
    const id = element.getAttribute('id')
    const cls = element.getAttribute('class')
    const first = cls === null ? '' : cls.trim().split(/\s+/)[0] ?? ''
    const tag = element.tagName.toLowerCase()
    const selector = id !== null && id !== '' ? `#${id}` : first === '' ? tag : `${tag}.${first}`
    const role = element.getAttribute('role') ?? tag
    const label = element.getAttribute('aria-label')
      ?? element.getAttribute('placeholder')
      ?? (element.textContent ?? '').replace(/\s+/g, ' ').trim()
    rows.push({
      role,
      name: label.slice(0, 60),
      selector,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    })
  }
  return rows
}
