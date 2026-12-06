/**
 * L2: the native desktop driver, over `@logictan/dsh-desktop-agent`'s runtime.
 *
 * It does not load a native library of its own; it dispatches the already
 * published `cua_driver_native__*` tools through `ctx.tools.execute`, carrying
 * this call's `exec.token` as `parent` so the nested sub-dispatch is permitted
 * under a PTC deployment (without `parent` a model-direct call may only name
 * `run_code`, and every dispatch here would be refused as `UNKNOWN_TOOL`).
 *
 * Two coordinate facts, both measured, drive the whole file:
 *  - A control's `frame` is in global screen logical coordinates. It must be
 *    offset by the window origin and scaled to the screenshot before it is a
 *    rectangle the model can reason about (see `rectFromFrame`).
 *  - An action `{x, y}` is already in screenshot pixels — the driver reverses
 *    Retina scale itself — so it is passed through with no second conversion.
 *
 * The element table alone is not the whole window: read-only text (a game score,
 * a calculator readout) appears only in `tree_markdown`, so the markdown is kept
 * alongside the table for text expectations.
 *
 * @module @logictan/dsh-ux-audit/drivers/desktop
 */
import { ToolCallId } from '@deepseek-ai/dsh-llm'

import type { UxAuditConfig } from '../config.js'
import type {
  ActionRequest,
  ActionResult,
  AuditDriver,
  CaptureResult,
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
} from '../driver.js'
import { MAX_ELEMENTS_PER_TABLE } from '../driver.js'
import {
  DEFAULT_OVERLAP_RATIO,
  DEFAULT_TOLERANCE,
  inconclusiveFor,
  probeOverflow,
  probeOverlap,
  rectFromFrame,
} from '../probes/geometry.js'
import type { ControlNode, GeometryPolicy } from '../probes/geometry.js'

/** Roles that belong to a global menu bar; excluded from overflow. */
const MENU_ROLES = ['AXMenuBar', 'AXMenuBarItem', 'AXMenu', 'AXMenuItem', 'MenuBar', 'MenuItem']
/** Roles that are pure展示/container; never interactive. */
const CONTAINER_ROLES = [
  'AXStaticText', 'AXHeading', 'AXImage', 'AXWindow', 'AXWebArea', 'AXToolbar', 'AXOutline', 'AXTable',
  'AXList', 'AXRow', 'AXCell', 'AXColumn', 'AXGroup', 'AXMenuBar', 'AXMenuBarItem', 'AXMenu',
  'Text', 'Group', 'Pane', 'Document',
]
/** Roles that are interactive regardless of actions. */
const INTERACTIVE_ROLES = [
  'AXButton', 'AXPopUpButton', 'AXMenuButton', 'AXCheckBox', 'AXRadioButton', 'AXTextField', 'AXTextArea',
  'AXSearchField', 'AXComboBox', 'AXLink', 'AXTab', 'AXSlider', 'AXSwitch', 'AXIncrementor', 'AXDisclosureTriangle',
  'Button', 'Edit', 'CheckBox', 'RadioButton', 'ComboBox', 'Hyperlink', 'TabItem', 'Slider', 'MenuItem',
]
/** Roles that mark a scrollable container (their children scroll legitimately). */
const SCROLL_ROLES = ['AXScrollArea', 'AXOutline', 'AXTable', 'AXList', 'ScrollBar', 'ScrollView', 'List', 'Table']

/** The probes this driver can decide. */
const DESKTOP_PROBES: readonly ProbeName[] = ['overflow', 'overlap']

/** The geometry policy for native trees. */
const POLICY: GeometryPolicy = {
  menuRoles: MENU_ROLES,
  containerRoles: CONTAINER_ROLES,
  tolerance: DEFAULT_TOLERANCE,
  overlapRatio: DEFAULT_OVERLAP_RATIO,
}

/** Structured payload a driver MCP tool returns. */
type DriverPayload = {
  readonly structuredContent?: Record<string, unknown>
  readonly content?: readonly { readonly type?: string; readonly data?: string; readonly mimeType?: string }[]
}

/** The tools service as the driver uses it (nested dispatch only). */
type ToolsService = {
  get(name: string): unknown
  execute(input: {
    callId: ReturnType<typeof ToolCallId>
    rootCallId: string
    name: string
    arguments: Record<string, unknown>
    agent?: unknown
    parent: unknown
    signal: AbortSignal
  }): Promise<{ isError?: boolean; value?: DriverPayload; error?: { message: string } }>
}

/** Options the desktop driver carries in. */
export interface DesktopDriverOptions {
  readonly config: () => UxAuditConfig
  readonly logger: { info(message: string): void; warn(message: string): void }
  readonly tools: () => unknown
}

/** A resolved desktop window target. */
type WindowTarget = { readonly pid: number; readonly windowId: number; readonly app: string; readonly title: string }

/** The last captured window state. */
type WindowState = {
  readonly png: Buffer
  readonly shotWidth: number
  readonly shotHeight: number
  readonly windowBounds: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly elements: readonly DesktopElement[]
  readonly treeMarkdown: string
}

/** One element from the driver's table. */
type DesktopElement = {
  readonly element_index: number
  readonly element_token?: string
  readonly role: string
  readonly label?: string
  readonly frame?: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly parent_index?: number
  readonly actions?: readonly string[]
}

/** The desktop driver. */
export class DesktopDriver implements AuditDriver {
  readonly kind = 'desktop' as const
  readonly capabilities: DriverCapabilities = {
    fullPageScreenshot: false,
    clipScreenshot: false,
    viewportResize: false,
    probes: DESKTOP_PROBES,
    actions: ['click', 'fill', 'press', 'scroll', 'hover', 'hotkey'],
    stressModes: ['rapid-click', 'long-input', 'empty-submit'],
    networkCounting: false,
  }

  private target: WindowTarget | undefined
  private state: WindowState | undefined
  private subCalls = 0

  constructor(private readonly options: DesktopDriverOptions) {}

  /** Dispatch one `cua_driver_native__*` tool through the registry. */
  private async dispatch(name: string, args: Record<string, unknown>, call: DriverCallContext): Promise<DriverPayload> {
    const tools = this.options.tools() as ToolsService | undefined
    if (tools === undefined || typeof tools.execute !== 'function' || tools.get('cua_driver_native__list_windows') === undefined) {
      throw new Error('ux_audit: 原生桌面审计依赖 @logictan/dsh-desktop-agent 提供的 Cua Driver 运行时，请先启用该插件。')
    }
    const exec = call.exec as { token?: unknown; rootCallId?: string; callId?: unknown; agent?: unknown }
    this.subCalls += 1
    const callId = ToolCallId(`${String(exec.callId)}:ux:${this.subCalls}`)
    const outcome = await tools.execute({
      callId,
      rootCallId: String(exec.rootCallId),
      name,
      arguments: args,
      ...(exec.agent === undefined ? {} : { agent: exec.agent }),
      parent: exec.token,
      signal: call.signal,
    })
    if (outcome.isError === true) throw new Error(outcome.error?.message ?? `${name} failed`)
    if (outcome.value === undefined) throw new Error(`ux-audit: ${name} returned no value`)
    return outcome.value
  }

  async open(target: OpenTarget, _options: OpenOptions, call: DriverCallContext): Promise<TargetDescriptor> {
    this.target = await this.resolveWindow(target, call)
    this.state = undefined
    // Bring the window forward only when the user opted in; default background
    // behaviour must not steal focus from whatever they are doing.
    if (this.options.config().desktopAllowBringToFront) {
      await this.dispatch('cua_driver_native__bring_to_front', { pid: this.target.pid, window_id: this.target.windowId }, call)
    }
    await this.capture(call)
    return this.describeTarget()
  }

  async screenshot(_options: DriverShotOptions, call: DriverCallContext): Promise<CaptureResult> {
    const state = await this.ensureState(call)
    return {
      shots: [{ data: state.png, mediaType: 'image/png', width: state.shotWidth, height: state.shotHeight }],
      pageWidth: state.shotWidth,
      pageHeight: state.shotHeight,
      scale: 1,
      split: false,
    }
  }

  async readElements(call: DriverCallContext): Promise<ElementSnapshot> {
    const state = await this.ensureState(call)
    const elements = state.elements.map((element, index): ElementRef => {
      const rect = element.frame === undefined
        ? { x: 0, y: 0, width: 0, height: 0 }
        : rectFromFrame(element.frame, state.windowBounds, state.shotWidth, state.shotHeight)
      return {
        index,
        role: element.role,
        name: (element.label ?? '').slice(0, 60),
        selector: `ax:${element.element_index}`,
        rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
        ...(element.element_token === undefined ? {} : { token: element.element_token }),
        ...(element.parent_index === undefined ? {} : { parentIndex: element.parent_index }),
        interactive: isInteractive(element),
      }
    })
    return { elements, truncated: elements.length >= MAX_ELEMENTS_PER_TABLE }
  }

  async probe(checks: readonly ProbeName[], call: DriverCallContext): Promise<ProbeReport> {
    const state = await this.ensureState(call)
    const nodes = toNodes(state)
    const findings = []
    const inconclusive = []
    if (checks.includes('overflow')) {
      const report = probeOverflow(nodes, state.shotWidth, state.shotHeight, POLICY)
      findings.push(...report.findings)
      inconclusive.push(...report.inconclusive)
    }
    if (checks.includes('overlap')) {
      const report = probeOverlap(nodes, POLICY)
      findings.push(...report.findings)
      inconclusive.push(...report.inconclusive)
    }
    const unsupported = checks.filter((check) => !DESKTOP_PROBES.includes(check))
    if (unsupported.includes('focus')) {
      inconclusive.push(...inconclusiveFor(['focus'], '原生桌面元素表不含 focused 字段，不做 Tab 走查；请结合截图判断焦点可见性'))
    }
    const rest = unsupported.filter((check) => check !== 'focus')
    if (rest.length > 0) inconclusive.push(...inconclusiveFor(rest, '原生桌面驱动无法静态测量该项；请结合截图复核'))
    return { findings, inconclusive, truncated: 0 }
  }

  async act(request: ActionRequest, elements: readonly ElementRef[], call: DriverCallContext): Promise<ActionResult> {
    const target = this.requireTarget()
    const base = { pid: target.pid, window_id: target.windowId }
    const deliveryMode = this.options.config().desktopDeliveryMode === 'foreground' ? 'foreground' : undefined
    const token = this.tokenFor(request.target, elements)
    const point = this.pointFor(request)

    let label = request.target ?? request.action
    if (request.action === 'click') {
      const args: Record<string, unknown> = { ...base }
      if (deliveryMode !== undefined) args.delivery_mode = deliveryMode
      if (token !== undefined) args.element_token = token
      else if (point !== undefined) { args.x = point.x; args.y = point.y }
      else throw new Error('ux_audit: click needs an element token, an index target, or x/y coordinates.')
      await this.dispatch('cua_driver_native__click', args, call)
    } else if (request.action === 'hotkey') {
      if (request.keys === undefined || request.keys.length < 2) throw new Error('ux_audit: hotkey needs at least a modifier and a key, e.g. ["cmd","w"].')
      await this.dispatch('cua_driver_native__hotkey', { keys: request.keys }, call)
      label = `hotkey:${request.keys.join('+')}`
    } else if (request.action === 'press') {
      if (request.value === undefined || request.value === '') throw new Error('ux_audit: press needs a key name.')
      await this.dispatch('cua_driver_native__press_key', { key: request.value }, call)
      label = `key:${request.value}`
    } else if (request.action === 'scroll') {
      await this.dispatch('cua_driver_native__scroll', {
        direction: request.direction ?? 'down',
        ...(request.amount === undefined ? {} : { amount: request.amount }),
      }, call)
      label = `scroll:${request.direction ?? 'down'}`
    } else if (request.action === 'fill') {
      if (request.value === undefined) throw new Error('ux_audit: fill needs a value.')
      if (token !== undefined) {
        await this.dispatch('cua_driver_native__set_value', { element_token: token, value: request.value }, call)
      } else if (point !== undefined) {
        await this.dispatch('cua_driver_native__click', { ...base, x: point.x, y: point.y }, call)
        await this.dispatch('cua_driver_native__type_text', { text: request.value }, call)
      } else {
        throw new Error('ux_audit: fill needs an element token, an index target, or x/y coordinates.')
      }
    } else {
      throw new Error(`ux_audit: action "${request.action}" is not supported by the desktop driver.`)
    }

    // A new capture invalidates the old element tokens.
    this.state = undefined
    await this.capture(call)
    return { target: label, changed: true }
  }

  async stress(request: StressRequest, elements: readonly ElementRef[], call: DriverCallContext): Promise<StressOutcome> {
    if (request.mode === 'rotate') {
      return { observation: { mode: 'rotate' }, findings: [], inconclusive: inconclusiveFor(['rotate'], '原生桌面驱动不支持 rotate') }
    }
    // Native desktop has no HTTP interception; whatever we can observe is UI-only.
    const inconclusive = inconclusiveFor(['networkCounting'], '原生桌面驱动无 HTTP 拦截能力，仅观测 UI/弹窗状态变化')
    const observation: Record<string, never> = { mode: request.mode } as unknown as Record<string, never>
    if (request.mode === 'rapid-click') {
      const times = request.times ?? 10
      for (let i = 0; i < times; i += 1) {
        await this.act({ action: 'click', ...(request.selector === undefined ? {} : { target: request.selector }) }, elements, call)
      }
    } else if (request.mode === 'long-input') {
      const length = request.length ?? 2000
      await this.act({ action: 'fill', ...(request.selector === undefined ? {} : { target: request.selector }), value: 'A'.repeat(length) }, elements, call)
    } else {
      await this.act({ action: 'fill', ...(request.selector === undefined ? {} : { target: request.selector }), value: '' }, elements, call)
      if (request.selector !== undefined) await this.act({ action: 'click', target: request.selector }, elements, call)
    }
    return { observation, findings: [], inconclusive }
  }

  async checkExpectation(expect: Expectation, call: DriverCallContext): Promise<string | undefined> {
    const state = await this.ensureState(call)
    if (expect.text !== undefined && !state.treeMarkdown.includes(expect.text)) {
      return `expected window text to contain "${expect.text}"`
    }
    if (expect.visible !== undefined && !state.treeMarkdown.includes(expect.visible)) {
      return `expected "${expect.visible}" to be visible, but the tree does not contain it`
    }
    if (expect.url !== undefined) return 'native desktop windows have no URL to assert'
    return undefined
  }

  describeTarget(): TargetDescriptor {
    const state = this.state
    const title = this.target?.title ?? null
    return {
      targetLabel: this.target === undefined ? '' : `${this.target.app}${this.target.title === '' ? '' : ` · ${this.target.title}`}`,
      title,
      url: null,
      viewport: state === undefined ? '0x0' : `${state.shotWidth}x${state.shotHeight}`,
      docWidth: state?.shotWidth ?? 0,
      docHeight: state?.shotHeight ?? 0,
      overflowX: null,
    }
  }

  async close(_reason?: string): Promise<void> {
    // Never close the user's window: only drop our cached state.
    this.state = undefined
    this.target = undefined
  }

  /** Resolve a window target from the driver's window list. */
  private async resolveWindow(target: OpenTarget, call: DriverCallContext): Promise<WindowTarget> {
    const payload = await this.dispatch('cua_driver_native__list_windows', {}, call)
    const windows = (payload.structuredContent?.windows ?? []) as {
      pid: number
      window_id: number
      app_name?: string
      title?: string
      is_on_screen?: boolean
      z_index?: number
    }[]
    if (windows.length === 0) throw new Error('ux_audit: the desktop driver listed no windows.')
    const onScreen = windows.filter((window) => window.is_on_screen === true)

    if (target.windowId !== undefined) {
      const match = windows.find((window) => window.window_id === target.windowId)
      if (match === undefined) throw new Error(`ux_audit: no desktop window has id ${target.windowId}.`)
      if (match.is_on_screen !== true) throw new Error(`ux_audit: window ${target.windowId} is not on screen; it cannot be captured.`)
      return toWindowTarget(match)
    }
    if (target.app === undefined || target.app === '') {
      const frontmost = [...onScreen].sort((a, b) => (b.z_index ?? 0) - (a.z_index ?? 0))[0]
      if (frontmost === undefined) throw new Error('ux_audit: no desktop window is on screen to audit.')
      return toWindowTarget(frontmost)
    }
    const needle = target.app.toLowerCase()
    const matches = onScreen.filter((window) =>
      String(window.app_name ?? '').toLowerCase().includes(needle) || String(window.title ?? '').toLowerCase().includes(needle))
    if (matches.length === 0) throw new Error(`ux_audit: no on-screen window matches "${target.app}".`)
    const titled = matches.filter((window) => String(window.title ?? '') !== '')
    const pool = titled.length > 0 ? titled : matches
    const chosen = [...pool].sort((a, b) => (b.z_index ?? 0) - (a.z_index ?? 0))[0]
    if (chosen === undefined) throw new Error(`ux_audit: window selection for "${target.app}" failed.`)
    return toWindowTarget(chosen)
  }

  /** Capture the current window: PNG, element table, markdown, geometry. */
  private async capture(call: DriverCallContext): Promise<WindowState> {
    const target = this.requireTarget()
    const maxDimension = Math.min(this.options.config().targetLongEdge, 2048)
    const payload = await this.dispatch('cua_driver_native__get_window_state', {
      pid: target.pid,
      window_id: target.windowId,
      include_accessibility_tree: true,
      max_dimension: maxDimension,
      max_elements: MAX_ELEMENTS_PER_TABLE,
    }, call)
    const structured = payload.structuredContent ?? {}
    const image = (payload.content ?? []).find((block) => block.type === 'image')
    if (image === undefined || image.data === undefined) throw new Error('ux_audit: get_window_state returned no screenshot.')
    const mediaType = image.mimeType === 'image/jpeg' ? 'image/jpeg' : 'image/png'
    if (mediaType !== 'image/png' && mediaType !== 'image/jpeg') {
      throw new Error(`ux_audit: get_window_state returned media type ${String(image.mimeType)}; only image/png or image/jpeg are accepted.`)
    }
    const shotWidth = Number(structured.screenshot_width ?? 0)
    const shotHeight = Number(structured.screenshot_height ?? 0)
    const bounds = structured.window_bounds as { x?: number; y?: number; width?: number; height?: number } | undefined
    const windowBounds = {
      x: Number(bounds?.x ?? 0),
      y: Number(bounds?.y ?? 0),
      width: Number(bounds?.width ?? shotWidth),
      height: Number(bounds?.height ?? shotHeight),
    }
    if (windowBounds.width <= 0 || windowBounds.height <= 0) {
      throw new Error('ux_audit: get_window_state returned a non-positive window_bounds; cannot map control frames.')
    }
    const state: WindowState = {
      png: Buffer.from(image.data, 'base64'),
      shotWidth,
      shotHeight,
      windowBounds,
      elements: (structured.elements ?? []) as DesktopElement[],
      treeMarkdown: String(structured.tree_markdown ?? ''),
    }
    this.state = state
    return state
  }

  /** Return the cached state, capturing if it was invalidated. */
  private async ensureState(call: DriverCallContext): Promise<WindowState> {
    if (this.state !== undefined) return this.state
    return this.capture(call)
  }

  private requireTarget(): WindowTarget {
    if (this.target === undefined) throw new Error('ux_audit: no desktop window is open. Call ux_open with targetType "desktop" first.')
    return this.target
  }

  /** Resolve an element token from an index/text target. */
  private tokenFor(target: string | undefined, elements: readonly ElementRef[]): string | undefined {
    if (target === undefined) return undefined
    const numeric = Number(target)
    if (Number.isInteger(numeric) && String(numeric) === target) {
      const element = elements[numeric]
      return element?.token
    }
    const byName = elements.find((element) => element.name === target || element.name.includes(target))
    return byName?.token
  }

  /** Resolve screenshot-pixel coordinates from x/y. */
  private pointFor(request: ActionRequest): { x: number; y: number } | undefined {
    if (request.x === undefined || request.y === undefined) return undefined
    return { x: Math.round(request.x), y: Math.round(request.y) }
  }
}

/** Narrow a listed window to the driver's target shape. */
function toWindowTarget(window: { pid: number; window_id: number; app_name?: string; title?: string }): WindowTarget {
  return { pid: window.pid, windowId: window.window_id, app: window.app_name ?? '', title: window.title ?? '' }
}

/** Decide whether a desktop element is interactive by role whitelist + main trigger action. */
function isInteractive(element: DesktopElement): boolean {
  if (CONTAINER_ROLES.includes(element.role)) return false
  if (INTERACTIVE_ROLES.includes(element.role)) return true
  const actions = element.actions ?? []
  return actions.some((action) => ['AXPress', 'AXConfirm', 'AXPick', 'AXIncrement', 'AXDecrement'].includes(action))
}

/** Convert desktop elements to normalised control nodes in screenshot space. */
function toNodes(state: WindowState): ControlNode[] {
  return state.elements.map((element, index) => {
    const rect = element.frame === undefined
      ? { x: 0, y: 0, width: 0, height: 0 }
      : rectFromFrame(element.frame, state.windowBounds, state.shotWidth, state.shotHeight)
    return {
      index,
      role: element.role,
      label: element.label ?? '',
      rect: { x: Math.round(rect.x), y: Math.round(rect.y), width: Math.round(rect.width), height: Math.round(rect.height) },
      ...(element.parent_index === undefined ? {} : { parentIndex: element.parent_index }),
      interactive: isInteractive(element),
      scrollContainer: SCROLL_ROLES.includes(element.role),
    }
  })
}
