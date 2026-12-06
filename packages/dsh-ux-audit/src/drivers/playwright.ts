/**
 * L1: the Playwright driver, serving both `web` and `cdp`.
 *
 * One driver, not two, because `web` and `cdp` share every `Page` operation —
 * screenshot, element table, DOM probes, `fill`/`click`, stress. They differ only
 * in connector lifecycle and viewport strategy, and that difference lives in a
 * private `Connection` seam chosen by `kind`:
 *
 *  - `web` launches its own persistent-context Chrome, which it owns and closes.
 *  - `cdp` attaches to an already-running app (Electron/Tauri/WebView2 or an
 *    Android debug WebView bridged by `adb forward`). It must never close the
 *    user's page or context — `browser.close()` on a `connectOverCDP` browser
 *    only detaches the WebSocket, and even the emulation overrides are unwound in
 *    a fixed order before detaching.
 *
 * Touch semantics are enabled with `hasTouch` alone, never `isMobile`: measured,
 * `isMobile: true` lays a page without a `<meta viewport>` out at 980px while the
 * screenshot still crops at 390px, and `hasTouch` already yields
 * `pointer: coarse` + `hover: none`. `deviceScaleFactor` is never set, because
 * raw CDP screenshots are independent of DPR and setting it only perturbs the
 * page's own media queries.
 *
 * @module @logictan/dsh-ux-audit/drivers/playwright
 */
import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

import { chromium } from 'playwright-core'
import type { Browser, BrowserContext, CDPSession, Page } from 'playwright-core'
import { resolveDshHome } from '@deepseek-ai/dsh-home-paths'

import type { UxAuditConfig } from '../config.js'
import { isTouchViewport, resolveViewport } from '../config.js'
import type {
  ActionRequest,
  ActionResult,
  AuditDriver,
  CaptureResult,
  CloseReason,
  ConsoleEvent,
  DriverCallContext,
  DriverCapabilities,
  DriverShotOptions,
  ElementRef,
  ElementSnapshot,
  Expectation,
  OpenOptions,
  OpenTarget,
  ProbeName,
  ProbeReport,
  StressOutcome,
  StressRequest,
  TargetDescriptor,
  TargetKind,
  ViewportRequest,
} from '../driver.js'
import { MAX_ELEMENTS_PER_TABLE } from '../driver.js'
import {
  attachConsoleListeners,
  consoleFindings,
  runDomProbes,
  runFocusProbe,
  runSafeAreaProbe,
  runTouchTargetProbe,
} from '../probes.js'
import { capture } from '../shots.js'
import { runStress } from '../stress.js'
import { checkExpectation as checkDomExpectation, performAction } from '../flow.js'

const execFileP = promisify(execFile)

/** The base probe set the `web` driver can decide (no safe-area — that is端侧 only). */
const WEB_PROBES: readonly ProbeName[] = [
  'overflow', 'truncation', 'overlap', 'contrast', 'focus', 'console',
]

/** The `cdp` set: the web set, plus safe-area in WebView mode. */
const CDP_PROBES: readonly ProbeName[] = [
  'overflow', 'truncation', 'overlap', 'contrast', 'focus', 'console',
]

/**
 * Loosely-typed view of the `exec` object the host hands a tool call: L2 needs
 * its token/rootCallId/callId/agent, and L1 here only forwards `signal`.
 */
type ExecLike = {
  readonly signal?: AbortSignal
}

/** Options the driver factory carries in. */
export interface PlaywrightDriverOptions {
  readonly kind: Extract<TargetKind, 'web' | 'cdp'>
  readonly config: () => UxAuditConfig
  readonly logger: { info(message: string): void; warn(message: string): void }
}

/**
 * The Playwright driver.
 */
export class PlaywrightDriver implements AuditDriver {
  readonly kind: Extract<TargetKind, 'web' | 'cdp'>

  private browser: Browser | undefined
  private context: BrowserContext | undefined
  private page: Page | undefined
  private consoleEvents: ConsoleEvent[] = []
  private detachConsole: (() => void) | undefined
  private viewport = { width: 0, height: 0 }
  private touch = false
  /** Persistent CDP session used for in-flow viewport/touch overrides. */
  private emulation: CDPSession | undefined
  /** `adb forward` port allocated for an Android WebView CDP bridge, if any. */
  private adbForwardPort: number | undefined
  /** `androidWebView` mode enables the safe-area probe. */
  private webviewMode = false
  /** Final normalized screenshot size, set by `syncShotFrame`. */
  private shotWidth = 0
  private shotHeight = 0
  /** Last target descriptor fields that do not need a live page read. */
  private label = ''
  /** Cached descriptor, refreshed on open and after each state change. */
  private descriptor: TargetDescriptor = {
    targetLabel: '',
    title: null,
    url: null,
    viewport: '0x0',
    docWidth: 0,
    docHeight: 0,
    overflowX: null,
  }

  constructor(private readonly options: PlaywrightDriverOptions) {
    this.kind = options.kind
  }

  /**
   * The declared capabilities, recomputed live.
   *
   * A getter rather than a fixed field: the applicable probe set depends on the
   * current viewport (`touch-target` only on touch viewports) and WebView mode
   * (`safe-area` only there). A stale snapshot would let the tooling default to
   * `touch-target` on a desktop run, which is the false-positive this fixes.
   */
  get capabilities(): DriverCapabilities {
    return {
      fullPageScreenshot: true,
      clipScreenshot: true,
      viewportResize: true,
      probes: this.activeProbes(),
      actions: ['click', 'fill', 'press', 'scroll', 'hover', 'hotkey', 'swipe'],
      stressModes: ['rapid-click', 'long-input', 'empty-submit'],
      networkCounting: true,
    }
  }

  /** The probe set in force: touch-target on touch viewports, safe-area in WebView mode. */
  private activeProbes(): readonly ProbeName[] {
    const base: ProbeName[] = this.kind === 'cdp' ? [...CDP_PROBES] : [...WEB_PROBES]
    if (this.touch) base.push('touch-target')
    if (this.kind === 'cdp' && this.webviewMode) base.push('safe-area')
    return base
  }

  async open(target: OpenTarget, options: OpenOptions, call: DriverCallContext): Promise<TargetDescriptor> {
    const size = resolveViewport(options.viewport)
    const touch = isTouchViewport(options.viewport)
    const visible = options.headed

    if (this.kind === 'web') {
      return this.openWeb(target, size, touch, visible, call)
    }
    return this.openCdp(target, size, touch, call)
  }

  private async openWeb(
    target: OpenTarget,
    size: { width: number; height: number },
    touch: boolean,
    visible: boolean,
    call: DriverCallContext,
  ): Promise<TargetDescriptor> {
    if (target.url === undefined || target.url === '') {
      throw new Error('ux_audit: targetType "web" requires a url.')
    }
    // Reuse the context when shape matches; touch is a context-level option, so a
    // desktop↔mobile/tablet change rebuilds the context (profile dir unchanged,
    // login preserved), while setViewportSize alone handles same-touch resizes.
    if (this.page !== undefined && this.context !== undefined) {
      const sameShape = this.touch === touch
      if (sameShape) {
        await this.page.setViewportSize(size)
        this.viewport = size
        await this.page.goto(target.url, { waitUntil: 'domcontentloaded' })
        return await this.refreshDescriptor()
      }
      await this.close('switch')
    }

    const profileDir = this.profileDir()
    const context = await chromium.launchPersistentContext(profileDir, {
      channel: 'chrome',
      headless: !visible,
      viewport: size,
      hasTouch: touch,
      args: ['--no-first-run', '--no-default-browser-check'],
    })
    const page = context.pages()[0] ?? (await context.newPage())
    await page.setViewportSize(size)
    const consoleEvents: ConsoleEvent[] = []
    const detachConsole = attachConsoleListeners(page, consoleEvents)
    await page.goto(target.url, { waitUntil: 'domcontentloaded' })

    this.context = context
    this.page = page
    this.consoleEvents = consoleEvents
    this.detachConsole = detachConsole
    this.viewport = size
    this.touch = touch
    this.label = target.url
    return await this.refreshDescriptor()
  }

  private async openCdp(
    target: OpenTarget,
    size: { width: number; height: number },
    touch: boolean,
    call: DriverCallContext,
  ): Promise<TargetDescriptor> {
    let cdpUrl = target.cdpUrl
    if (target.androidWebView !== undefined && target.androidWebView !== '') {
      const socket = await this.resolveWebViewSocket(target.androidWebView, target.deviceId)
      const port = await this.forwardWebView(socket, target.deviceId)
      this.adbForwardPort = port
      this.webviewMode = true
      cdpUrl = `http://127.0.0.1:${port}`
    }
    if (cdpUrl === undefined || cdpUrl === '') {
      throw new Error('ux_audit: targetType "cdp" requires cdpUrl or androidWebView.')
    }
    assertLoopbackCdpUrl(cdpUrl)

    this.browser = await chromium.connectOverCDP(cdpUrl, { timeout: 10_000 })
    const page = await selectPage(this.browser, target.pageMatch)
    this.page = page
    this.viewport = size
    this.touch = touch

    const consoleEvents: ConsoleEvent[] = []
    this.consoleEvents = consoleEvents
    this.detachConsole = attachConsoleListeners(page, consoleEvents)

    // A persistent CDP session carries the viewport/touch overrides for the whole
    // run: `cdp.detach()` on a transient session would revert touch to `false`.
    this.emulation = await page.context().newCDPSession(page)
    await this.applyViewport(size, touch)

    if (target.url !== undefined && target.url !== '') {
      await page.goto(target.url, { waitUntil: 'domcontentloaded' })
    }
    this.label = target.pageMatch ?? cdpUrl
    return await this.refreshDescriptor()
  }

  async screenshot(options: DriverShotOptions, _call: DriverCallContext): Promise<CaptureResult> {
    const page = this.requirePage()
    const result = await capture(page, {
      fullPage: options.fullPage,
      ...(options.clip === undefined ? {} : { clip: options.clip }),
      ...(options.scale === undefined ? {} : { scale: options.scale }),
      ...(options.format === undefined ? {} : { format: options.format }),
      targetLongEdge: options.targetLongEdge,
    })
    return result
  }

  syncShotFrame(width: number, height: number): void {
    this.shotWidth = width
    this.shotHeight = height
  }

  /**
   * Map a screenshot-pixel point to viewport (CSS) pixels.
   *
   * Captures are scaled toward `targetLongEdge` (desktop 1440 is captured at
   * 1280), so a point read off the returned image must be divided by that
   * factor before it addresses the live page. With no frame synced yet the point
   * is passed through unchanged.
   *
   * @param x - x in the most recent screenshot's pixels.
   * @param y - y in the most recent screenshot's pixels.
   * @returns the point in viewport pixels.
   */
  private pointToViewport(x: number, y: number): { x: number; y: number } {
    const { width: vw, height: vh } = this.viewport
    if (vw > 0 && vh > 0 && this.shotWidth > 0 && this.shotHeight > 0) {
      return { x: Math.round((x * vw) / this.shotWidth), y: Math.round((y * vh) / this.shotHeight) }
    }
    return { x, y }
  }

  async readElements(_call: DriverCallContext): Promise<ElementSnapshot> {
    const page = this.requirePage()
    const elements = await readElementTable(page)
    return { elements, truncated: elements.length >= MAX_ELEMENTS_PER_TABLE }
  }

  async probe(checks: readonly ProbeName[], _call: DriverCallContext): Promise<ProbeReport> {
    const page = this.requirePage()
    const findings = []
    const inconclusive = []
    let sequence: readonly string[] | undefined

    const domChecks = checks.filter((check) => check !== 'focus' && check !== 'console' && check !== 'touch-target' && check !== 'safe-area')
    if (domChecks.length > 0) {
      const report = await runDomProbes(page, domChecks)
      findings.push(...report.findings)
      inconclusive.push(...report.inconclusive)
    }
    if (checks.includes('touch-target')) {
      if (this.touch) {
        const report = await runTouchTargetProbe(page)
        findings.push(...report.findings)
        inconclusive.push(...report.inconclusive)
      } else {
        inconclusive.push({ probe: 'touch-target', reason: 'touch-target 探针仅在触屏视口（mobile/tablet）可用；desktop 视口不测量触控热区', count: 1 })
      }
    }
    if (checks.includes('safe-area')) {
      if (this.kind === 'cdp' && this.webviewMode) {
        const report = await runSafeAreaProbe(page)
        findings.push(...report.findings)
        inconclusive.push(...report.inconclusive)
      } else {
        inconclusive.push({ probe: 'safe-area', reason: 'safe-area 探针仅在 Android WebView (cdp) 模式下可用', count: 1 })
      }
    }
    if (checks.includes('focus')) {
      const report = await runFocusProbe(page)
      findings.push(...report.findings)
      inconclusive.push(...report.inconclusive)
      sequence = report.sequence
    }
    if (checks.includes('console')) {
      findings.push(...consoleFindings(this.consoleEvents))
    }

    return {
      findings,
      inconclusive: sequence === undefined
        ? inconclusive
        : [...inconclusive, { probe: 'focus', reason: `Tab 序列：${sequence.join(' → ')}`, count: 1 }],
      truncated: 0,
    }
  }

  async act(request: ActionRequest, elements: readonly ElementRef[], _call: DriverCallContext): Promise<ActionResult> {
    const page = this.requirePage()
    if (request.action === 'hotkey') {
      if (request.keys === undefined || request.keys.length === 0) {
        throw new Error('ux_audit: hotkey needs a keys array, e.g. ["Control","a"].')
      }
      await page.keyboard.press(request.keys.join('+'))
      await this.refreshDescriptor()
      return { target: `hotkey:${request.keys.join('+')}`, changed: true }
    }
    if (request.action === 'swipe') {
      const size = page.viewportSize() ?? { width: this.viewport.width, height: this.viewport.height }
      const from = request.x !== undefined && request.y !== undefined ? { x: request.x, y: request.y } : { x: Math.round(size.width / 2), y: Math.round(size.height / 2) }
      const to = swipeEnd(from, request.direction ?? 'up', request.amount ?? 300)
      await page.mouse.move(from.x, from.y)
      await page.mouse.down()
      await page.mouse.move(to.x, to.y, { steps: 10 })
      await page.mouse.up()
      await this.refreshDescriptor()
      return { target: `swipe:${request.direction ?? 'up'}`, changed: true }
    }
    const action = request.action
    if (action !== 'click' && action !== 'fill' && action !== 'press' && action !== 'scroll' && action !== 'hover') {
      throw new Error(`ux_audit: action "${action}" is not supported by the web driver.`)
    }
    // Coordinate fallback: a control drawn on a canvas or a same-text menu item
    // has no stable text/selector to resolve, so click/hover accept x/y straight
    // from the screenshot the model just looked at.
    if (request.target === undefined && request.x !== undefined && request.y !== undefined && (action === 'click' || action === 'hover')) {
      const before = await page.content()
      const point = this.pointToViewport(request.x, request.y)
      if (action === 'click') {
        await page.mouse.click(point.x, point.y)
      } else {
        await page.mouse.move(point.x, point.y)
      }
      await this.refreshDescriptor()
      const changed = action === 'click' ? (await page.content()) !== before : false
      return { target: `${action}:(${request.x},${request.y})`, changed }
    }
    const result = await performAction(page, action, targetOf(request.target), request.value, elements)
    await this.refreshDescriptor()
    return { target: result.target, changed: result.changed }
  }

  async stress(request: StressRequest, elements: readonly ElementRef[], _call: DriverCallContext): Promise<StressOutcome> {
    const page = this.requirePage()
    if (request.mode === 'rotate') {
      return {
        observation: { mode: 'rotate' },
        findings: [],
        inconclusive: [{ probe: 'rotate', reason: 'web/cdp 驱动不支持 rotate；请用视口切换替代', count: 1 }],
      }
    }
    const { observation, findings } = await runStress(
      page,
      request.mode,
      String(request.selector ?? ''),
      elements,
      request.times,
      request.length,
    )
    return { observation: observation as unknown as Record<string, never>, findings, inconclusive: [] }
  }

  async checkExpectation(expect: Expectation, _call: DriverCallContext): Promise<string | undefined> {
    return checkDomExpectation(this.requirePage(), expect, this.consoleEvents.length)
  }

  async goto(url: string, _call: DriverCallContext): Promise<void> {
    await this.requirePage().goto(url, { waitUntil: 'domcontentloaded' })
    await this.refreshDescriptor()
  }

  async setViewport(size: ViewportRequest, _call: DriverCallContext): Promise<void> {
    const resolved = resolveViewport(size)
    const touch = isTouchViewport(size)
    this.viewport = resolved
    this.touch = touch
    if (this.emulation !== undefined) {
      await this.applyViewport(resolved, touch)
    } else {
      await this.requirePage().setViewportSize(resolved)
    }
  }

  describeTarget(): TargetDescriptor {
    return this.descriptor
  }

  /** Rebuild the descriptor from the live page and cache it. */
  private async refreshDescriptor(): Promise<TargetDescriptor> {
    const page = this.page
    const viewport = `${this.viewport.width}x${this.viewport.height}`
    if (page === undefined) {
      this.descriptor = {
        targetLabel: this.label,
        title: null,
        url: null,
        viewport,
        docWidth: this.viewport.width,
        docHeight: this.viewport.height,
        overflowX: null,
      }
      return this.descriptor
    }
    const metrics = await this.readMetrics()
    this.descriptor = {
      targetLabel: this.label,
      title: await page.title(),
      url: page.url(),
      viewport,
      docWidth: metrics.width,
      docHeight: metrics.height,
      overflowX: metrics.overflowX,
    }
    return this.descriptor
  }

  /** Read live document metrics; the sync `describeTarget` cannot await `evaluate`. */
  async readMetrics(): Promise<{ width: number; height: number; overflowX: number }> {
    const page = this.requirePage()
    return page.evaluate(() => ({
      width: Math.max(document.documentElement.scrollWidth, document.documentElement.clientWidth),
      height: Math.max(document.documentElement.scrollHeight, document.documentElement.clientHeight),
      overflowX: document.documentElement.scrollWidth - document.documentElement.clientWidth,
    }))
  }

  /** The live page title, for `ux_open`. */
  async readTitle(): Promise<string> {
    return this.requirePage().title()
  }

  async close(_reason?: CloseReason): Promise<void> {
    const detach = this.detachConsole
    this.detachConsole = undefined
    detach?.()

    const emulation = this.emulation
    this.emulation = undefined
    if (emulation !== undefined) {
      if (this.kind === 'cdp') {
        // Unwind in order: clear metrics, then touch (clear doesn't clear touch),
        // then detach.
        await emulation.send('Emulation.clearDeviceMetricsOverride').catch(() => undefined)
        await emulation.send('Emulation.setTouchEmulationEnabled', { enabled: false }).catch(() => undefined)
      }
      await emulation.detach().catch(() => undefined)
    }

    // Remove any adb forward the WebView bridge created.
    const port = this.adbForwardPort
    this.adbForwardPort = undefined
    if (port !== undefined) {
      await this.removeForward(port).catch(() => undefined)
    }

    if (this.kind === 'web') {
      const context = this.context
      this.context = undefined
      if (context !== undefined) {
        await context.close().catch((error: unknown) => {
          this.options.logger.warn(`ux-audit: closing web context failed: ${String(error)}`)
        })
      }
    } else {
      const browser = this.browser
      this.browser = undefined
      if (browser !== undefined) {
        // For connectOverCDP, close() only detaches the WebSocket — it does not
        // close the user's contexts or pages.
        await browser.close().catch(() => undefined)
      }
    }
    this.page = undefined
    this.consoleEvents = []
    this.webviewMode = false
  }

  /** Apply a viewport + touch override on the persistent emulation session. */
  private async applyViewport(size: { width: number; height: number }, touch: boolean): Promise<void> {
    const session = this.emulation
    if (session === undefined) return
    // deviceScaleFactor: 0 keeps the host DPR; mobile: false avoids the 980px layout.
    await session.send('Emulation.setDeviceMetricsOverride', {
      width: size.width,
      height: size.height,
      deviceScaleFactor: 0,
      mobile: false,
    })
    await session.send('Emulation.setTouchEmulationEnabled', {
      enabled: touch,
      maxTouchPoints: touch ? 5 : 0,
    })
  }

  private requirePage(): Page {
    if (this.page === undefined) throw new Error('ux_audit: no browser session is open. Call ux_open first.')
    return this.page
  }

  private profileDir(): string {
    const configured = this.options.config().profileDir.trim()
    if (configured !== '') return configured
    return join(resolveDshHome(), 'ux-audit-profile')
  }

  /** Resolve an Android WebView abstract socket name (`auto` probes `/proc/net/unix`). */
  private async resolveWebViewSocket(request: string, deviceId: string | undefined): Promise<string> {
    if (request !== 'auto') {
      if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/u.test(request)) {
        throw new Error(`ux_audit: androidWebView socket "${request}" has an invalid shape.`)
      }
      return request
    }
    const adb = this.adbBin()
    const args = deviceId === undefined ? ['shell', 'cat', '/proc/net/unix'] : ['-s', deviceId, 'shell', 'cat', '/proc/net/unix']
    const { stdout } = await execFileP(adb, args)
    const sockets = Array.from(new Set(
      stdout.split('\n')
        .map((line) => line.trim().split(/\s+/u).pop() ?? '')
        .filter((name) => name.includes('webview_devtools_remote_'))
        // `/proc/net/unix` prints a leading `@`; the abstract socket name has none.
        .map((name) => name.replace(/^@/u, '')),
    ))
    if (sockets.length === 0) throw new Error('ux_audit: no webview_devtools_remote_* socket found on the device.')
    if (sockets.length > 1) {
      throw new Error(`ux_audit: multiple WebView sockets found (${sockets.join(', ')}); pass androidWebView explicitly.`)
    }
    const socket = sockets[0]
    if (socket === undefined) throw new Error('ux_audit: WebView socket resolution failed.')
    return socket
  }

  /** Atomically allocate a host port and forward it to the WebView abstract socket. */
  private async forwardWebView(socket: string, deviceId: string | undefined): Promise<number> {
    const adb = this.adbBin()
    const prefix = deviceId === undefined ? [] : ['-s', deviceId]
    const { stdout } = await execFileP(adb, [...prefix, 'forward', 'tcp:0', `localabstract:${socket}`])
    const port = Number(stdout.trim())
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error(`ux_audit: adb forward did not return a port (got "${stdout.trim()}").`)
    }
    return port
  }

  private async removeForward(port: number): Promise<void> {
    const adb = this.adbBin()
    await execFileP(adb, ['forward', '--remove', `tcp:${port}`])
  }

  private adbBin(): string {
    const configured = this.options.config().adbPath.trim()
    return configured !== '' ? configured : 'adb'
  }
}

/**
 * Reject a CDP URL that is not loopback or not http(s)/ws(s).
 *
 * Attaching over CDP drives arbitrary pages; confining the target to loopback
 * keeps the connector from being pointed at a production debug port.
 *
 * @param cdpUrl - the URL the caller supplied.
 * @throws when the protocol is not allowed or the host is not loopback.
 */
export function assertLoopbackCdpUrl(cdpUrl: string): void {
  let parsed: URL
  try {
    parsed = new URL(cdpUrl)
  } catch {
    throw new Error(`ux_audit: cdpUrl "${cdpUrl}" is not a valid URL.`)
  }
  const protocol = parsed.protocol
  if (!['http:', 'https:', 'ws:', 'wss:'].includes(protocol)) {
    throw new Error(`ux_audit: cdpUrl protocol "${protocol}" is not allowed; use http(s) or ws(s).`)
  }
  if (!isLoopbackHost(parsed.hostname)) {
    throw new Error(`ux_audit: cdpUrl host "${parsed.hostname}" is not loopback; only 127.0.0.1 / localhost / [::1] are allowed.`)
  }
}

/**
 * Whether a hostname is a loopback literal.
 *
 * @param host - hostname from a parsed URL.
 * @returns whether it names the local machine.
 */
function isLoopbackHost(host: string): boolean {
  return host === '127.0.0.1' || host === 'localhost' || host === '::1' || host === '[::1]'
}

/**
 * Select one business page from a CDP connection, refusing ambiguity.
 *
 * @param browser - the connected browser.
 * @param pageMatch - optional title/URL substring.
 * @returns the chosen page.
 * @throws when zero or several pages match.
 */
export async function selectPage(browser: Browser, pageMatch: string | undefined): Promise<Page> {
  const pages: Page[] = []
  for (const context of browser.contexts()) pages.push(...context.pages())
  const business = pages.filter((page) => {
    const url = page.url()
    return !url.startsWith('devtools://') && !url.startsWith('chrome-extension://')
  })
  const candidates = pageMatch === undefined || pageMatch === ''
    ? business
    : business.filter((page) => page.url().includes(pageMatch) || page.url().toLowerCase().includes(pageMatch.toLowerCase()))
  if (candidates.length === 1) {
    const page = candidates[0]
    if (page === undefined) throw new Error('ux_audit: page selection failed.')
    return page
  }
  const described = candidates.map((page) => `"${page.url()}"`).join(', ')
  if (candidates.length === 0) {
    throw new Error(`ux_audit: no matching page on the CDP target${pageMatch === undefined ? '' : ` for "${pageMatch}"`}. Call ux_open with pageMatch or open the target page first.`)
  }
  throw new Error(`ux_audit: ${candidates.length} pages matched (${described}); pass pageMatch to disambiguate.`)
}

/**
 * Compute a swipe end point from a start point and direction.
 *
 * @param from - the start point in screenshot pixels.
 * @param direction - the swipe direction.
 * @param distance - distance in pixels.
 * @returns the end point.
 */
function swipeEnd(from: { x: number; y: number }, direction: 'up' | 'down' | 'left' | 'right', distance: number): { x: number; y: number } {
  if (direction === 'up') return { x: from.x, y: from.y - distance }
  if (direction === 'down') return { x: from.x, y: from.y + distance }
  if (direction === 'left') return { x: from.x - distance, y: from.y }
  return { x: from.x + distance, y: from.y }
}

/**
 * Turn an element index string into a number, else keep it as text.
 *
 * @param raw - the target as received.
 * @returns the index when it is one, else the string.
 */
function targetOf(raw: string | undefined): number | string | undefined {
  if (raw === undefined) return undefined
  const numeric = Number(raw)
  return Number.isInteger(numeric) && String(numeric) === raw ? numeric : raw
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

/** Raw element row, mirrored by the page-side literal. */
interface RawElement {
  readonly role: string
  readonly name: string
  readonly selector: string
  readonly ref: string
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
  // Monotonic per-page counter so every included element gets a stable, unique
  // `data-ux-idx`. A fresh id each read means a node that later stops being a
  // candidate keeps an older, different id instead of colliding with a new one.
  const state = window as unknown as { __uxAuditSeq?: number }
  let seq = state.__uxAuditSeq ?? 0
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
    seq += 1
    element.setAttribute('data-ux-idx', String(seq))
    rows.push({
      role,
      name: label.slice(0, 60),
      selector,
      ref: `[data-ux-idx="${seq}"]`,
      rect: {
        x: Math.round(rect.x),
        y: Math.round(rect.y),
        width: Math.round(rect.width),
        height: Math.round(rect.height),
      },
    })
  }
  state.__uxAuditSeq = seq
  return rows
}
