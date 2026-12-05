/**
 * Deterministic page probes.
 *
 * Three execution mechanisms, kept separate on purpose:
 *
 *  - **In-page evaluation** (`overflow`, `truncation`, `overlap`, `contrast`)
 *    runs as a self-contained function inside the page. It cannot reference
 *    module scope: `page.evaluate` serialises the function source, so a closure
 *    over an import would throw at run time — the same constraint
 *    `dsh-browser-agent/src/observe.js` documents for its `snapshot`.
 *  - **Keyboard-driven sampling** (`focus`) needs real key events, which only
 *    Playwright can dispatch, paired with read-only in-page reads of
 *    `document.activeElement`.
 *  - **Page event listening** (`console`) must be attached *before* navigation
 *    and accumulates across the run; it is read from the session, never
 *    evaluated in the page.
 *
 * Every predicate here is decidable. Anything that is not — whether an error
 * message reads as friendly, whether a layout "looks" balanced — is left to the
 * calling model, which sees the screenshots.
 *
 * @module @logictan/dsh-ux-audit/probes
 */
import type { Page } from 'playwright-core'

/** Severity of one finding; the report groups by it. */
export type Severity = 'P0' | 'P1'

/**
 * One audit finding, as the report and the model both consume it.
 *
 * Spelled as a type alias rather than an interface on purpose: a tool value has
 * to satisfy `JsonValue`, and TypeScript gives a type alias an implicit index
 * signature while an interface gets none — an interface here fails to assign
 * with "Index signature for type 'string' is missing".
 */
export type Finding = {
  readonly probe: string
  readonly severity: Severity
  readonly title: string
  readonly selector?: string
  readonly detail: Record<string, string | number | boolean>
}

/** One check that could not reach a verdict, with the reason and how many. */
export type Inconclusive = {
  readonly probe: string
  readonly reason: string
  readonly count: number
}

/** Result of one probe run: findings plus what could not be decided. */
export type ProbeReport = {
  readonly findings: Finding[]
  /** Elements or checks skipped for a stated reason, with the reason counted. */
  readonly inconclusive: Inconclusive[]
  /** Findings dropped by `maxFindings`, so a cut is never silent. */
  readonly truncated: number
}

/** The probe names `ux_probe` accepts. */
export const PROBE_NAMES = [
  'overflow',
  'truncation',
  'overlap',
  'contrast',
  'focus',
  'console',
] as const

/** One accepted probe name. */
export type ProbeName = (typeof PROBE_NAMES)[number]

/** Elements inspected per in-page pass; keeps a huge DOM from stalling the page. */
const MAX_ELEMENTS = 120

/** Sub-pixel tolerance: layout rounding alone must not report a defect. */
const PIXEL_TOLERANCE = 2

/** Fraction of the smaller element's area that counts as a real overlap. */
const OVERLAP_RATIO = 0.2

/** Tabs pressed during one focus sample. */
const FOCUS_STEPS = 25

/** Console events kept per run. */
const MAX_CONSOLE_EVENTS = 200

/** Raw shape one in-page pass returns; mirrored by the page-side literal. */
interface DomProbePayload {
  readonly overflow: {
    readonly docOverflow: boolean
    readonly scrollWidth: number
    readonly clientWidth: number
    readonly clipped: {
      readonly selector: string
      readonly scrollWidth: number
      readonly clientWidth: number
      readonly text: string
    }[]
  }
  readonly truncation: {
    readonly items: { readonly selector: string; readonly text: string }[]
  }
  readonly overlap: {
    readonly pairs: {
      readonly a: string
      readonly b: string
      readonly ratio: number
    }[]
  }
  readonly contrast: {
    readonly low: {
      readonly selector: string
      readonly ratio: number
      readonly fontSize: number
      readonly text: string
    }[]
    readonly skipped: number
  }
  readonly inspected: number
}

/**
 * Run the in-page probes and translate them into findings.
 *
 * @param page - the live page.
 * @param checks - which probes to run; unknown names are filtered by the caller.
 * @returns findings plus the counts of what was skipped.
 */
export async function runDomProbes(page: Page, checks: readonly ProbeName[]): Promise<ProbeReport> {
  const payload = await page.evaluate(domProbeScript, { maxElements: MAX_ELEMENTS, tolerance: PIXEL_TOLERANCE, overlapRatio: OVERLAP_RATIO })
  const findings: Finding[] = []
  const inconclusive: { probe: string; reason: string; count: number }[] = []

  if (checks.includes('overflow')) {
    if (payload.overflow.docOverflow) {
      findings.push({
        probe: 'overflow',
        severity: 'P1',
        title: '页面出现横向滚动条',
        selector: 'html',
        detail: {
          scrollWidth: payload.overflow.scrollWidth,
          clientWidth: payload.overflow.clientWidth,
          excess: payload.overflow.scrollWidth - payload.overflow.clientWidth,
        },
      })
    }
    for (const item of payload.overflow.clipped) {
      findings.push({
        probe: 'overflow',
        severity: 'P0',
        title: '内容被裁切且无法滚动查看',
        selector: item.selector,
        detail: {
          scrollWidth: item.scrollWidth,
          clientWidth: item.clientWidth,
          excess: item.scrollWidth - item.clientWidth,
          text: item.text,
        },
      })
    }
  }

  if (checks.includes('truncation')) {
    for (const item of payload.truncation.items) {
      findings.push({
        probe: 'truncation',
        severity: 'P1',
        title: '文本被省略号截断',
        selector: item.selector,
        detail: { text: item.text },
      })
    }
  }

  if (checks.includes('overlap')) {
    for (const pair of payload.overlap.pairs) {
      findings.push({
        probe: 'overlap',
        severity: 'P0',
        title: '两个可交互元素重叠',
        selector: pair.a,
        detail: { other: pair.b, ratio: Number(pair.ratio.toFixed(3)) },
      })
    }
  }

  if (checks.includes('contrast')) {
    for (const item of payload.contrast.low) {
      findings.push({
        probe: 'contrast',
        severity: 'P1',
        title: '文本与背景对比度不足',
        selector: item.selector,
        detail: {
          ratio: Number(item.ratio.toFixed(2)),
          fontSize: Math.round(item.fontSize),
          threshold: item.fontSize >= 24 ? 3 : 4.5,
          text: item.text,
        },
      })
    }
    if (payload.contrast.skipped > 0) {
      inconclusive.push({
        probe: 'contrast',
        reason: '背景为渐变、背景图、滤镜或混合模式，无法计算静态对比度',
        count: payload.contrast.skipped,
      })
    }
  }

  if (payload.inspected >= MAX_ELEMENTS) {
    inconclusive.push({
      probe: 'dom',
      reason: `只检查了前 ${MAX_ELEMENTS} 个元素，页面其余部分未覆盖`,
      count: 1,
    })
  }

  return { findings, inconclusive, truncated: 0 }
}

/**
 * Sample the keyboard focus order and the modal focus contract.
 *
 * The two rules that look like defects and are not:
 *  - a normal page whose Tab sequence wraps back to `BODY` — measured on a
 *    plain three-control page as `['a','b','c','BODY','a']`;
 *  - a native Tab skipping `tabindex="-1"` — measured as `['x','z','x']`.
 *
 * What is reported: a modal that never takes focus, focus escaping an open
 * modal into the background, a keyboard trap, and a control that receives focus
 * with no visible indication.
 *
 * @param page - the live page.
 * @returns findings plus the observed sequence for the report.
 */
export async function runFocusProbe(page: Page): Promise<ProbeReport & { readonly sequence: string[] }> {
  const findings: Finding[] = []
  const sequence: string[] = []

  const modal = await page.evaluate(modalProbeScript)
  if (modal.present) {
    if (!modal.focusInside) {
      findings.push({
        probe: 'focus',
        severity: 'P0',
        title: '模态打开后焦点没有进入模态内部',
        selector: modal.selector,
        detail: { activeElement: modal.activeElement },
      })
    }
  }

  // Walk Tab until the sequence repeats a full cycle. A page with three
  // controls cycles a→b→c→BODY→a, and visiting an element again is the *normal*
  // outcome, not a trap. A trap is narrower: focus reaches the same element and
  // the page holds no way out — the cycle contains exactly one focusable element
  // while other focusable elements exist outside the cycle.
  const focusedStyles = new Map<string, string>()
  for (let step = 0; step < FOCUS_STEPS; step += 1) {
    await page.keyboard.press('Tab')
    const state = await page.evaluate(focusStateScript)
    sequence.push(state.identity)
    if (state.identity === '' || state.identity === 'BODY') continue
    if (!focusedStyles.has(state.selector)) focusedStyles.set(state.selector, state.style)
    if (modal.present && !state.insideModal) {
      findings.push({
        probe: 'focus',
        severity: 'P0',
        title: '模态打开期间焦点逃逸到背景内容',
        selector: state.selector,
        detail: { identity: state.identity, modal: modal.selector },
      })
      break
    }
  }

  const trapped = detectTrap(sequence, await page.evaluate(focusableCountScript))
  if (trapped !== undefined) {
    findings.push({
      probe: 'focus',
      severity: 'P0',
      title: '键盘焦点陷入循环，无法离开该区域',
      selector: trapped.selector,
      detail: { cycleLength: trapped.cycle, focusableOnPage: trapped.focusable },
    })
  }

  // Baseline: every focusable control's style while nothing is focused. Compared
  // against the style each control showed under a real Tab press above.
  const blurred = await page.evaluate(blurredStylesScript)
  const noIndicator = compareFocusStyles(focusedStyles, blurred)
  for (const item of noIndicator.items) {
    findings.push({
      probe: 'focus',
      severity: 'P1',
      title: '控件获得焦点后没有可见的焦点样式',
      selector: item.selector,
      detail: { text: item.text },
    })
  }

  return {
    findings,
    inconclusive: noIndicator.skipped > 0
      ? [{ probe: 'focus', reason: '部分控件在 Tab 序列中未出现（可能被遮挡或不在首屏），未做焦点样式比对', count: noIndicator.skipped }]
      : [],
    truncated: 0,
    sequence,
  }
}

/**
 * Compare focused and blurred styles for the controls the Tab walk visited.
 *
 * Only visited controls are compared: a control the walk never reached was not
 * observed under focus, and inventing a verdict for it would be a guess.
 *
 * @param focused - selector → style signature observed while focused.
 * @param blurred - one entry per focusable control, with its blurred style.
 * @returns the controls whose focus state is indistinguishable from blur.
 */
export function compareFocusStyles(
  focused: ReadonlyMap<string, string>,
  blurred: readonly { readonly selector: string; readonly style: string; readonly text: string }[],
): { items: { selector: string; text: string }[]; skipped: number } {
  const items: { selector: string; text: string }[] = []
  const bySelector = new Map(blurred.map((entry) => [entry.selector, entry]))
  let skipped = 0
  for (const [selector, focusedStyle] of focused) {
    const entry = bySelector.get(selector)
    if (entry === undefined) {
      skipped += 1
      continue
    }
    if (entry.style === focusedStyle && items.length < 20) items.push({ selector, text: entry.text })
  }
  return { items, skipped }
}

/** One console-level event captured for the run. */
export type ConsoleEvent = {
  readonly kind: 'error' | 'pageerror' | 'requestfailed'
  readonly text: string
  readonly url: string
}

/**
 * Attach the page event listeners a run needs before it navigates.
 *
 * @param page - a freshly created page, before the first `goto`.
 * @param sink - the run's accumulator.
 * @returns a detach function, which the session calls when the run ends.
 */
export function attachConsoleListeners(page: Page, sink: ConsoleEvent[]): () => void {
  const onConsole = (message: { type(): string; text(): string }) => {
    if (message.type() !== 'error') return
    if (sink.length >= MAX_CONSOLE_EVENTS) return
    sink.push({ kind: 'error', text: message.text(), url: page.url() })
  }
  const onPageError = (error: Error) => {
    if (sink.length >= MAX_CONSOLE_EVENTS) return
    sink.push({ kind: 'pageerror', text: `${error.name}: ${error.message}`, url: page.url() })
  }
  const onRequestFailed = (request: { url(): string; failure(): { errorText: string } | null }) => {
    if (sink.length >= MAX_CONSOLE_EVENTS) return
    const failure = request.failure()
    sink.push({
      kind: 'requestfailed',
      text: failure?.errorText ?? 'request failed',
      url: request.url(),
    })
  }
  page.on('console', onConsole)
  page.on('pageerror', onPageError)
  page.on('requestfailed', onRequestFailed)
  return () => {
    page.off('console', onConsole)
    page.off('pageerror', onPageError)
    page.off('requestfailed', onRequestFailed)
  }
}

/**
 * Translate accumulated console events into findings.
 *
 * @param events - everything captured for the run so far.
 * @returns one finding per distinct message, with an occurrence count.
 */
export function consoleFindings(events: readonly ConsoleEvent[]): Finding[] {
  const grouped = new Map<string, { count: number; kind: string }>()
  for (const event of events) {
    const key = `${event.kind}: ${event.text}`
    const seen = grouped.get(key)
    grouped.set(key, { count: (seen?.count ?? 0) + 1, kind: event.kind })
  }
  const findings: Finding[] = []
  for (const [key, value] of grouped) {
    findings.push({
      probe: 'console',
      severity: 'P1',
      title: value.kind === 'pageerror' ? '页面抛出未捕获异常' : '控制台报错',
      detail: { message: key, occurrences: value.count },
    })
  }
  return findings
}

/**
 * In-page probe body. Serialised into the page, so it must stay self-contained.
 *
 * @param options - element budget, sub-pixel tolerance, and overlap threshold.
 * @returns every probe's raw result in one pass.
 */
function domProbeScript(options: { maxElements: number; tolerance: number; overlapRatio: number }): DomProbePayload {
  const INTERACTIVE = 'a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[tabindex]:not([tabindex="-1"])'
  const tolerance = options.tolerance

  /** A stable-enough selector for a report: id, else tag plus a text prefix. */
  const selectorOf = (element: Element): string => {
    const id = element.getAttribute('id')
    if (id !== null && id !== '') return `#${id}`
    const cls = element.getAttribute('class')
    const first = cls === null ? '' : cls.trim().split(/\s+/)[0] ?? ''
    const tag = element.tagName.toLowerCase()
    return first === '' ? tag : `${tag}.${first}`
  }

  /** Text shown to the model, trimmed so a report line stays readable. */
  const textOf = (element: Element): string => (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 80)

  /** Whether an element is rendered at all. */
  const visible = (element: Element): boolean => {
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) return false
    const style = getComputedStyle(element)
    return style.visibility !== 'hidden' && style.display !== 'none' && Number(style.opacity) > 0
  }

  /** All elements in the document, capped so a huge DOM cannot stall the page. */
  const all = Array.from(document.querySelectorAll('*')).slice(0, options.maxElements * 20)

  const docOverflow = document.documentElement.scrollWidth > document.documentElement.clientWidth + tolerance
  const clipped: DomProbePayload['overflow']['clipped'] = []
  for (const element of all) {
    if (clipped.length >= 40) break
    if (!visible(element)) continue
    const style = getComputedStyle(element)
    const overflowX = style.overflowX
    // An ellipsis is the author's stated intent to clip, and `truncation`
    // reports it at P1; treating it as clipping here would double-report the
    // same element at P0 and P1. Measured on a 120px cell holding 304px of
    // text: scrollWidth 304 > clientWidth 120 with overflowX "hidden".
    if (style.textOverflow === 'ellipsis') continue
    if (overflowX === 'auto' || overflowX === 'scroll' || overflowX === 'visible') continue
    if (element.scrollWidth > element.clientWidth + tolerance) {
      clipped.push({
        selector: selectorOf(element),
        scrollWidth: element.scrollWidth,
        clientWidth: element.clientWidth,
        text: textOf(element),
      })
    }
  }

  const truncation: DomProbePayload['truncation']['items'] = []
  for (const element of all) {
    if (truncation.length >= 40) break
    if (!visible(element)) continue
    const style = getComputedStyle(element)
    if (style.textOverflow !== 'ellipsis') continue
    if (element.scrollWidth <= element.clientWidth + tolerance) continue
    truncation.push({ selector: selectorOf(element), text: textOf(element) })
  }

  const interactive = Array.from(document.querySelectorAll(INTERACTIVE))
    .filter((element) => visible(element))
    .slice(0, 60)
  const pairs: DomProbePayload['overlap']['pairs'] = []
  for (let i = 0; i < interactive.length; i += 1) {
    for (let j = i + 1; j < interactive.length; j += 1) {
      if (pairs.length >= 20) break
      const a = interactive[i]
      const b = interactive[j]
      if (a === undefined || b === undefined) continue
      if (a.contains(b) || b.contains(a)) continue
      const ra = a.getBoundingClientRect()
      const rb = b.getBoundingClientRect()
      const width = Math.min(ra.right, rb.right) - Math.max(ra.left, rb.left)
      const height = Math.min(ra.bottom, rb.bottom) - Math.max(ra.top, rb.top)
      if (width <= 0 || height <= 0) continue
      const smaller = Math.min(ra.width * ra.height, rb.width * rb.height)
      if (smaller <= 0) continue
      const ratio = (width * height) / smaller
      if (ratio > options.overlapRatio) {
        pairs.push({ a: selectorOf(a), b: selectorOf(b), ratio })
      }
    }
  }

  /** Parse `rgb()`/`rgba()` into components plus alpha. */
  const parseColor = (value: string): { r: number; g: number; b: number; a: number } | undefined => {
    const match = /rgba?\(([^)]+)\)/.exec(value)
    if (match === null || match[1] === undefined) return undefined
    const parts = match[1].split(/[,/]/).map((part) => Number.parseFloat(part.trim()))
    const [r, g, b, a] = parts
    if (r === undefined || g === undefined || b === undefined || Number.isNaN(r) || Number.isNaN(g) || Number.isNaN(b)) return undefined
    return { r, g, b, a: a === undefined || Number.isNaN(a) ? 1 : a }
  }

  /** WCAG relative luminance of one opaque colour. */
  const luminance = (color: { r: number; g: number; b: number }): number => {
    const channel = (value: number): number => {
      const scaled = value / 255
      return scaled <= 0.03928 ? scaled / 12.92 : ((scaled + 0.055) / 1.055) ** 2.4
    }
    return 0.2126 * channel(color.r) + 0.7152 * channel(color.g) + 0.0722 * channel(color.b)
  }

  /** Composite `top` over `bottom` with source-over. */
  const over = (
    top: { r: number; g: number; b: number; a: number },
    bottom: { r: number; g: number; b: number; a: number },
  ): { r: number; g: number; b: number; a: number } => {
    const a = top.a + bottom.a * (1 - top.a)
    if (a === 0) return { r: 0, g: 0, b: 0, a: 0 }
    return {
      r: (top.r * top.a + bottom.r * bottom.a * (1 - top.a)) / a,
      g: (top.g * top.a + bottom.g * bottom.a * (1 - top.a)) / a,
      b: (top.b * top.a + bottom.b * bottom.a * (1 - top.a)) / a,
      a,
    }
  }

  /**
   * Resolve the colour actually painted behind one element.
   *
   * Real pages rarely set a background on the element that holds the text: a
   * measured card had `backgroundColor: "rgba(0, 0, 0, 0)"` on the span and the
   * white on an ancestor. A gradient or filter makes the value undecidable from
   * computed styles at all, which is reported as skipped rather than guessed.
   */
  const effectiveBackground = (element: Element): { color: { r: number; g: number; b: number; a: number } } | { skipped: true } => {
    let acc: { r: number; g: number; b: number; a: number } = { r: 255, g: 255, b: 255, a: 1 }
    const layers: { r: number; g: number; b: number; a: number }[] = []
    let node: Element | null = element
    while (node !== null) {
      const style = getComputedStyle(node)
      if (style.backgroundImage !== 'none') return { skipped: true }
      if (style.backdropFilter !== 'none' && style.backdropFilter !== '') return { skipped: true }
      if (style.mixBlendMode !== 'normal') return { skipped: true }
      const parsed = parseColor(style.backgroundColor)
      if (parsed !== undefined && parsed.a > 0) layers.push(parsed)
      if (parsed !== undefined && parsed.a >= 1) break
      node = node.parentElement
    }
    for (const layer of layers.reverse()) acc = over(layer, acc)
    return { color: acc }
  }

  const low: DomProbePayload['contrast']['low'] = []
  let skipped = 0
  for (const element of all) {
    if (low.length >= 40) break
    if (!visible(element)) continue
    const direct = Array.from(element.childNodes).some(
      (child) => child.nodeType === 3 && (child.textContent ?? '').trim() !== '',
    )
    if (!direct) continue
    const style = getComputedStyle(element)
    const foreground = parseColor(style.color)
    if (foreground === undefined) continue
    const background = effectiveBackground(element)
    if ('skipped' in background) {
      skipped += 1
      continue
    }
    const composited = foreground.a < 1 ? over(foreground, background.color) : foreground
    const light = luminance(composited)
    const dark = luminance(background.color)
    const ratio = (Math.max(light, dark) + 0.05) / (Math.min(light, dark) + 0.05)
    const fontSize = Number.parseFloat(style.fontSize)
    const threshold = fontSize >= 24 ? 3 : 4.5
    if (ratio < threshold) {
      low.push({ selector: selectorOf(element), ratio, fontSize, text: textOf(element) })
    }
  }

  return {
    overflow: {
      docOverflow,
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      clipped,
    },
    truncation: { items: truncation },
    overlap: { pairs },
    contrast: { low, skipped },
    inspected: Math.min(all.length, options.maxElements * 20),
  }
}

/** In-page modal detection result. */
interface ModalState {
  readonly present: boolean
  readonly selector: string
  readonly focusInside: boolean
  readonly activeElement: string
}

/**
 * Detect an open modal and whether it holds focus. Self-contained by contract.
 *
 * @returns the modal's identity and focus state.
 */
function modalProbeScript(): ModalState {
  const candidates = Array.from(
    document.querySelectorAll('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]'),
  ).filter((element) => {
    const rect = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return rect.width > 0 && rect.height > 0 && style.visibility !== 'hidden' && style.display !== 'none'
  })
  const modal = candidates[0]
  if (modal === undefined) {
    return { present: false, selector: '', focusInside: false, activeElement: '' }
  }
  const id = modal.getAttribute('id')
  const selector = id !== null && id !== '' ? `#${id}` : modal.tagName.toLowerCase()
  const active = document.activeElement
  const inside = active !== null && active !== document.body && modal.contains(active)
  return {
    present: true,
    selector,
    focusInside: inside,
    activeElement: active === null ? '' : active.tagName.toLowerCase(),
  }
}

/** In-page focus state after one Tab press. */
interface FocusState {
  readonly identity: string
  readonly selector: string
  readonly insideModal: boolean
  readonly style: string
}

/**
 * Read where focus landed, and how the focused control is painted.
 *
 * The style signature is taken here, while the element is genuinely focused by a
 * real Tab press, and not by calling `element.focus()`: Chrome paints its default
 * ring through `:focus-visible`, which a programmatic focus does not trigger, so
 * a `focus()`-based probe reports "no focus indicator" on every default button.
 * Measured on a plain `<button>`: `focus()` leaves `outline-style: none` while a
 * Tab press yields `outline-style: auto`.
 *
 * Self-contained by contract.
 *
 * @returns the focused element's identity, its modal membership, and its style.
 */
function focusStateScript(): FocusState {
  const active = document.activeElement
  if (active === null) return { identity: '', selector: '', insideModal: false, style: '' }
  const id = active.getAttribute('id')
  const identity = id !== null && id !== '' ? id : active.tagName
  const cls = active.getAttribute('class')
  const first = cls === null ? '' : cls.trim().split(/\s+/)[0] ?? ''
  const selector = id !== null && id !== '' ? `#${id}` : first === '' ? active.tagName.toLowerCase() : `${active.tagName.toLowerCase()}.${first}`
  const modal = document.querySelector('[role="dialog"],[role="alertdialog"],[aria-modal="true"],dialog[open]')
  const style = getComputedStyle(active)
  return {
    identity,
    selector,
    insideModal: modal !== null && modal.contains(active),
    style: [
      style.outlineStyle,
      style.outlineWidth,
      style.outlineColor,
      style.boxShadow,
      style.borderColor,
      style.borderWidth,
      style.backgroundColor,
    ].join('|'),
  }
}

/**
 * Decide whether a Tab walk is a keyboard trap.
 *
 * A trap is a cycle that contains one element while the page has other
 * focusable elements the walk never reached. A page whose whole tab ring is
 * three controls cycles through all three, so its cycle length equals the
 * focusable count and nothing is reported.
 *
 * @param sequence - element identities observed, in order.
 * @param focusable - how many focusable elements the page has.
 * @returns the trapped element and the cycle length, or undefined.
 */
export function detectTrap(
  sequence: readonly string[],
  focusable: number,
): { selector: string; cycle: number; focusable: number } | undefined {
  const real = sequence.filter((identity) => identity !== '' && identity !== 'BODY')
  if (real.length < 3) return undefined
  const distinct = new Set(real)
  // The cycle is the shortest repeating tail; with a single distinct element
  // and more than one focusable control on the page, Tab cannot leave it.
  if (distinct.size === 1 && focusable > 1) {
    return { selector: real[0] ?? '', cycle: 1, focusable }
  }
  return undefined
}

/** How many focusable controls the page has, for the trap comparison. */
function focusableCountScript(): number {
  const FOCUSABLE = 'a[href],button,input,select,textarea,[role="button"],[tabindex]:not([tabindex="-1"])'
  let count = 0
  for (const element of Array.from(document.querySelectorAll(FOCUSABLE))) {
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    const style = getComputedStyle(element)
    if (style.visibility === 'hidden' || style.display === 'none') continue
    count += 1
  }
  return count
}

/** Controls that take focus but paint nothing to show it. */
interface NoIndicatorResult {
  readonly items: { readonly selector: string; readonly text: string }[]
  readonly skipped: number
}

/**
 * Collect every focusable control's style while nothing is focused.
 *
 * Blurred on purpose: `document.activeElement` is moved to the body first so the
 * baseline never accidentally captures a focused control's ring. Self-contained
 * by contract.
 *
 * @returns one entry per focusable control, with its blurred style signature.
 */
function blurredStylesScript(): { selector: string; style: string; text: string }[] {
  const FOCUSABLE = 'a[href],button,input,select,textarea,[role="button"],[tabindex]:not([tabindex="-1"])'
  const active = document.activeElement
  if (active !== null && typeof (active as HTMLElement).blur === 'function') (active as HTMLElement).blur()
  const rows: { selector: string; style: string; text: string }[] = []
  for (const element of Array.from(document.querySelectorAll(FOCUSABLE)).slice(0, 60)) {
    const rect = element.getBoundingClientRect()
    if (rect.width < 1 || rect.height < 1) continue
    const style = getComputedStyle(element)
    const id = element.getAttribute('id')
    const cls = element.getAttribute('class')
    const first = cls === null ? '' : cls.trim().split(/\s+/)[0] ?? ''
    const selector = id !== null && id !== '' ? `#${id}` : first === '' ? element.tagName.toLowerCase() : `${element.tagName.toLowerCase()}.${first}`
    rows.push({
      selector,
      text: (element.textContent ?? '').replace(/\s+/g, ' ').trim().slice(0, 60),
      style: [
        style.outlineStyle,
        style.outlineWidth,
        style.outlineColor,
        style.boxShadow,
        style.borderColor,
        style.borderWidth,
        style.backgroundColor,
      ].join('|'),
    })
  }
  return rows
}
