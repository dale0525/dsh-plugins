/**
 * Configuration surface of the UX audit plugin.
 *
 * Exported from the package ENTRY, because that is where the settings service
 * looks (`entry.fiber.runtime.Config`); a schema exported only from a subpath
 * would be invisible and the plugin's row would simply have no form. Every
 * field is `volatile()` so it stays editable without a remount.
 *
 * Defaults are deliberately `undefined`-free where a zero is meaningful:
 * `idleTimeoutSec` and `runRetentionDays` both accept `0` as "disabled", so
 * every reader resolves them with `??` rather than `||` — `||` would swallow an
 * explicit zero and silently re-enable the feature the user turned off.
 *
 * @module @logictan/dsh-ux-audit/config
 */
import Schema from '@deepseek-ai/schemastery'

/** Resolved configuration of one plugin instance. */
export interface UxAuditConfig {
  /** Chrome profile directory; empty resolves to `$DSH_HOME/ux-audit-profile` at run time. */
  profileDir: string
  /** Whether the audit browser window is shown. */
  headed: boolean
  /** Viewport `ux_open` uses when the call names none. */
  defaultViewport: 'desktop' | 'tablet' | 'mobile'
  /** Long edge a returned screenshot is scaled down to; never upscales. */
  targetLongEdge: number
  /** Idle seconds after which the browser context closes; `0` disables. */
  idleTimeoutSec: number
  /** Upper bound on findings kept in one report; the report states the cut. */
  maxFindings: number
  /** Days a run directory is kept; `0` disables pruning. */
  runRetentionDays: number
  /** L2 cua-driver delivery mode: `background` does not steal focus. */
  desktopDeliveryMode: 'background' | 'foreground'
  /** Whether L2 may bring the audited window to the front. */
  desktopAllowBringToFront: boolean
  /** Android `adb` executable path; empty resolves from `PATH` at run time. */
  adbPath: string
}

export const Config = Schema.object({
  profileDir: Schema.string()
    .default('')
    .comment('Chrome profile 目录')
    .description('留空则使用 $DSH_HOME/ux-audit-profile；登录态在此持久化')
    .volatile(),
  headed: Schema.boolean()
    .default(false)
    .comment('显示浏览器窗口')
    .description('关闭时为无头模式，不抢焦点')
    .volatile(),
  defaultViewport: Schema.union(['desktop', 'tablet', 'mobile'] as const)
    .default('desktop')
    .comment('默认视口')
    .description('desktop = 1440×900，tablet = 768×1024，mobile = 390×844')
    .volatile(),
  targetLongEdge: Schema.number()
    .min(320)
    .max(8192)
    .step(1)
    .default(1280)
    .comment('截图长边上限')
    .description('超过即等比缩小，小于则不放大；需要原尺寸时在调用里传 scale=1')
    .volatile(),
  idleTimeoutSec: Schema.number()
    .min(0)
    .step(1)
    .default(300)
    .comment('空闲关闭秒数')
    .description('浏览器上下文空闲多久后自动关闭；0 表示不自动关闭')
    .volatile(),
  maxFindings: Schema.number()
    .min(1)
    .step(1)
    .default(200)
    .comment('报告条目上限')
    .description('超限时报告显式标注已截断条数')
    .volatile(),
  runRetentionDays: Schema.number()
    .min(0)
    .step(1)
    .default(7)
    .comment('产物保留天数')
    .description('过期运行目录会被清理；0 表示不清理')
    .volatile(),
  desktopDeliveryMode: Schema.union(['background', 'foreground'] as const)
    .default('background')
    .comment('桌面投递模式')
    .description('原生桌面审计的窗口投递方式；background 不抢焦点，自绘应用需 foreground')
    .volatile(),
  desktopAllowBringToFront: Schema.boolean()
    .default(false)
    .comment('允许置顶桌面窗口')
    .description('是否允许原生桌面审计把目标窗口提到前台；默认关闭以免抢用户焦点')
    .volatile(),
  adbPath: Schema.string()
    .default('')
    .comment('adb 路径')
    .description('Android adb 可执行文件路径；留空从 PATH 自动查找')
    .volatile(),
})

/**
 * A live reference to one volatile field, as the cordis Loader hands it to `apply`.
 *
 * `volatile()` does not deliver a plain value: the Loader replaces each marked
 * field with a reference so a Plugins-page edit is committed into the running
 * plugin (`loader/volatile-update`) instead of remounting it. Reading the field
 * directly therefore yields `{ get() }`, not the value — `config.profileDir.trim()`
 * throws `trim is not a function`, which is how this was found. Every read goes
 * through `.get()` at the point of use, via {@link resolveConfig}.
 */
export interface ConfigRef<T> {
  get(): T
}

/** The live references `apply` receives, one per {@link UxAuditConfig} field. */
export type UxAuditConfigRefs = { [K in keyof UxAuditConfig]: ConfigRef<UxAuditConfig[K]> }

/**
 * Read every volatile reference into a plain snapshot.
 *
 * Called at the point of use, never captured once at mount: a captured snapshot
 * would make the settings page's own save a silent no-op until the next restart.
 *
 * @param refs - the live references handed to `apply`.
 * @returns the current value of every field.
 */
export function resolveConfig(refs: UxAuditConfigRefs): UxAuditConfig {
  return {
    profileDir: refs.profileDir.get(),
    headed: refs.headed.get(),
    defaultViewport: refs.defaultViewport.get(),
    targetLongEdge: refs.targetLongEdge.get(),
    idleTimeoutSec: refs.idleTimeoutSec.get(),
    maxFindings: refs.maxFindings.get(),
    runRetentionDays: refs.runRetentionDays.get(),
    desktopDeliveryMode: refs.desktopDeliveryMode.get(),
    desktopAllowBringToFront: refs.desktopAllowBringToFront.get(),
    adbPath: refs.adbPath.get(),
  }
}

/** The viewport presets the plugin knows by name. */
export const VIEWPORTS = {
  desktop: { width: 1440, height: 900 },
  tablet: { width: 768, height: 1024 },
  mobile: { width: 390, height: 844 },
} as const

/** A viewport request, by preset name or explicit size. */
export type ViewportRequest = 'desktop' | 'tablet' | 'mobile' | { readonly width: number; readonly height: number }

/**
 * Turn a viewport request into concrete pixels.
 *
 * @param request - preset name or explicit size.
 * @returns the viewport size.
 */
export function resolveViewport(request: ViewportRequest): { width: number; height: number } {
  if (request === 'desktop') return VIEWPORTS.desktop
  if (request === 'tablet') return VIEWPORTS.tablet
  if (request === 'mobile') return VIEWPORTS.mobile
  return { width: Math.max(1, request.width), height: Math.max(1, request.height) }
}

/**
 * Whether one viewport preset enables touch semantics.
 *
 * Only `mobile` and `tablet` do; `desktop` does not. This drives `hasTouch` at
 * context creation and `setTouchEmulationEnabled` for an in-flow viewport switch.
 *
 * @param request - the requested viewport.
 * @returns whether touch should be emulated.
 */
export function isTouchViewport(request: ViewportRequest): boolean {
  if (request === 'mobile' || request === 'tablet') return true
  if (request === 'desktop') return false
  return false
}
