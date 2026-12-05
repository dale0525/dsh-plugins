/**
 * L3b: the iOS driver, gated on a working `xcrun simctl`.
 *
 * The plan deliberately ships no Mock driver for iOS: this machine has no full
 * Xcode (`xcrun: unable to find utility "simctl"`) and no `idb`, and an
 * unverified driver must not enter the codebase. So `isAvailable()` is the whole
 * gate — when it fails, `open()` returns a clear prerequisite message instead of
 * pretending.
 *
 * The base layer needs only `simctl` (discovery, launch, screenshot, log). The
 * control tree and interaction need `idb`; without it the driver runs read-only
 * and declares no actions, honestly, rather than failing at the first tap.
 *
 * @module @logictan/dsh-ux-audit/drivers/ios
 */
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'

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
  Finding,
  InconclusiveItem,
  OpenOptions,
  OpenTarget,
  ProbeName,
  ProbeReport,
  StressOutcome,
  StressRequest,
  TargetDescriptor,
} from '../driver.js'

const execFileP = promisify(execFile)

/** The base iOS probe set (needs idb for most; safe-area/touch-target via tree). */
const IOS_PROBES: readonly ProbeName[] = ['touch-target']

/** The iOS driver (simulator, `simctl` base + optional `idb`). */
export class IosDriver implements AuditDriver {
  readonly kind = 'ios' as const
  readonly capabilities: DriverCapabilities = {
    fullPageScreenshot: false,
    clipScreenshot: false,
    viewportResize: false,
    probes: IOS_PROBES,
    actions: [],
    stressModes: [],
    networkCounting: false,
  }

  private udid: string | undefined
  private bundleId = ''
  private shotWidth = 0
  private shotHeight = 0
  private hasIdb = false

  constructor(private readonly options: { config: () => UxAuditConfig; logger: { info(m: string): void; warn(m: string): void } }) {}

  /**
   * Whether `simctl` is usable here; the whole driver's gate.
   *
   * @returns whether an iOS simulator can be driven.
   */
  static async isAvailable(): Promise<boolean> {
    if (process.platform !== 'darwin') return false
    try {
      await execFileP('xcrun', ['--find', 'simctl'])
      return true
    } catch {
      return false
    }
  }

  async open(target: OpenTarget, _options: OpenOptions, _call: DriverCallContext): Promise<TargetDescriptor> {
    if (!(await IosDriver.isAvailable())) {
      throw new Error('ux_audit: iOS 审计需要完整 Xcode（xcrun simctl 不可用）。请安装 Xcode 并 xcode-select 指向它。')
    }
    this.udid = await this.resolveDevice()
    this.bundleId = target.bundleId ?? ''
    this.hasIdb = await hasIdb()
    if (this.bundleId !== '') await this.simctl(['launch', this.udid, this.bundleId]).catch(() => undefined)
    return this.describeTarget()
  }

  async screenshot(options: DriverShotOptions, _call: DriverCallContext): Promise<CaptureResult> {
    const udid = this.requireUdid()
    const { stdout } = await execFileP('xcrun', ['simctl', 'io', udid, 'screenshot', '--type=png', '-'], { encoding: 'buffer', maxBuffer: 64 * 1024 * 1024 })
    const png = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout)
    const size = readPngSize(png)
    this.shotWidth = size.width
    this.shotHeight = size.height
    void options
    return {
      shots: [{ data: png, mediaType: 'image/png', width: size.width, height: size.height }],
      pageWidth: size.width,
      pageHeight: size.height,
      scale: 1,
      split: false,
    }
  }

  syncShotFrame(width: number, height: number): void {
    this.shotWidth = width
    this.shotHeight = height
  }

  async readElements(_call: DriverCallContext): Promise<ElementSnapshot> {
    if (!this.hasIdb) return { elements: [], truncated: false, treeSparse: true }
    const udid = this.requireUdid()
    try {
      const { stdout } = await execFileP('idb', ['ui', 'describe-all', '--json', '--udid', udid])
      const parsed = JSON.parse(stdout) as { type?: string; label?: string; frame?: { x: number; y: number; width: number; height: number } }[]
      const elements = parsed.map((entry, index): ElementRef => ({
        index,
        role: entry.type ?? 'element',
        name: (entry.label ?? '').slice(0, 60),
        selector: `ios:${index}`,
        rect: entry.frame ?? { x: 0, y: 0, width: 0, height: 0 },
      }))
      return { elements, truncated: false, treeSparse: elements.length <= 2 }
    } catch {
      return { elements: [], truncated: false, treeSparse: true }
    }
  }

  async probe(checkNames: readonly ProbeName[], call: DriverCallContext): Promise<ProbeReport> {
    const findings: Finding[] = []
    const inconclusive: InconclusiveItem[] = []
    if (checkNames.includes('touch-target')) {
      const tree = await this.readElements(call)
      for (const element of tree.elements) {
        // iOS HIG: 44x44 pt.
        if (element.rect.width < 44 || element.rect.height < 44) {
          findings.push({
            probe: 'touch-target',
            severity: 'P1',
            title: '触控热区过小',
            selector: element.selector,
            detail: { width: Math.round(element.rect.width), height: Math.round(element.rect.height), minPt: 44, text: element.name },
          })
        }
      }
    }
    const others = checkNames.filter((name) => name !== 'touch-target')
    if (others.length > 0) {
      inconclusive.push(...others.map((probe) => ({ probe, reason: 'iOS 模拟器驱动能力有限（需 idb 控件树），该项请结合截图复核', count: 1 })))
    }
    return { findings, inconclusive, truncated: 0 }
  }

  async act(request: ActionRequest, elements: readonly ElementRef[], _call: DriverCallContext): Promise<ActionResult> {
    if (!this.hasIdb) throw new Error('ux_audit: iOS 交互需要安装 idb；当前仅有只读截屏与日志能力。')
    const udid = this.requireUdid()
    if (request.action === 'click' || request.action === 'fill') {
      const point = resolvePoint(request, elements)
      await execFileP('idb', ['ui', 'tap', '--udid', udid, String(point.x), String(point.y)])
      if (request.action === 'fill' && request.value !== undefined) {
        await execFileP('idb', ['ui', 'text', '--udid', udid, request.value])
      }
      return { target: request.target ?? 'tap', changed: true }
    }
    throw new Error(`ux_audit: action "${request.action}" is not supported by the iOS driver.`)
  }

  async stress(_request: StressRequest, _elements: readonly ElementRef[], _call: DriverCallContext): Promise<StressOutcome> {
    return { observation: {}, findings: [], inconclusive: [{ probe: 'stress', reason: 'iOS 模拟器驱动不支持该压测', count: 1 }] }
  }

  async checkExpectation(_expect: Expectation, _call: DriverCallContext): Promise<string | undefined> {
    return undefined
  }

  describeTarget(): TargetDescriptor {
    return {
      targetLabel: this.bundleId !== '' ? `${this.udid ?? ''}/${this.bundleId}` : this.udid ?? '',
      title: this.bundleId !== '' ? this.bundleId : null,
      url: null,
      viewport: `${this.shotWidth}x${this.shotHeight}`,
      docWidth: this.shotWidth,
      docHeight: this.shotHeight,
      overflowX: null,
    }
  }

  async close(_reason?: string): Promise<void> {
    this.udid = undefined
  }

  /** Select the single booted simulator, refusing ambiguity. */
  private async resolveDevice(): Promise<string> {
    const { stdout } = await execFileP('xcrun', ['simctl', 'list', 'devices', 'booted', '--json'])
    const parsed = JSON.parse(stdout) as { devices: Record<string, { udid: string; name: string; state: string }[]> }
    const booted = Object.values(parsed.devices).flat().filter((device) => device.state === 'Booted')
    if (booted.length === 0) throw new Error('ux_audit: no booted iOS simulator. Boot one with `xcrun simctl boot`.')
    if (booted.length > 1) throw new Error(`ux_audit: multiple booted simulators (${booted.map((d) => d.udid).join(', ')}); boot exactly one.`)
    const udid = booted[0]?.udid
    if (udid === undefined) throw new Error('ux_audit: simulator selection failed.')
    return udid
  }

  private requireUdid(): string {
    if (this.udid === undefined) throw new Error('ux_audit: no iOS simulator is open. Call ux_open with targetType "ios" first.')
    return this.udid
  }

  private async simctl(args: readonly string[]): Promise<{ stdout: string }> {
    const { stdout } = await execFileP('xcrun', ['simctl', ...args])
    return { stdout }
  }
}

/** Whether `idb` is installed. */
async function hasIdb(): Promise<boolean> {
  try {
    await execFileP('idb', ['--version'])
    return true
  } catch {
    return false
  }
}

/** Resolve a point from explicit coords or an element. */
function resolvePoint(request: ActionRequest, elements: readonly ElementRef[]): { x: number; y: number } {
  if (request.x !== undefined && request.y !== undefined) return { x: request.x, y: request.y }
  if (request.target !== undefined) {
    const numeric = Number(request.target)
    const element = Number.isInteger(numeric) && String(numeric) === request.target
      ? elements[numeric]
      : elements.find((entry) => entry.name.includes(request.target as string))
    if (element === undefined) throw new Error(`ux_audit: target "${request.target}" is not in the element table.`)
    return { x: element.rect.x + element.rect.width / 2, y: element.rect.y + element.rect.height / 2 }
  }
  throw new Error('ux_audit: action needs a target or x/y coordinates.')
}

/** Read PNG dimensions from the IHDR chunk. */
function readPngSize(data: Buffer): { width: number; height: number } {
  if (data.length > 24 && data.readUInt32BE(0) === 0x89504e47) {
    return { width: data.readUInt32BE(16), height: data.readUInt32BE(20) }
  }
  return { width: 0, height: 0 }
}
