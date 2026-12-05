/**
 * The native driver dispatcher: one factory for `desktop`, `android`, `ios`.
 *
 * Kept separate from `index.ts` so the import graph shows exactly where the
 * native code lives, and so a missing optional capability (no
 * `@logictan/dsh-desktop-agent`, no Xcode) surfaces only when that target kind is
 * actually requested — not at plugin load.
 *
 * @module @logictan/dsh-ux-audit/drivers/native
 */
import type { UxAuditConfig } from '../config.js'
import type { AuditDriver, TargetKind } from '../driver.js'
import { AndroidDriver } from './android.js'
import { DesktopDriver } from './desktop.js'
import { IosDriver } from './ios.js'

/** What the native factory needs. */
export interface NativeDriverOptions {
  readonly config: () => UxAuditConfig
  readonly logger: { info(message: string): void; warn(message: string): void }
  /** Lazy access to the tools service, for L2's nested dispatch. */
  readonly tools: () => unknown
}

/**
 * Build the driver for a native target kind.
 *
 * @param kind - `desktop`, `android`, or `ios`.
 * @param options - config, logger, and the tools service accessor.
 * @returns the driver.
 */
export function makeNativeDriver(
  kind: Extract<TargetKind, 'desktop' | 'android' | 'ios'>,
  options: NativeDriverOptions,
): AuditDriver {
  if (kind === 'desktop') return new DesktopDriver({ config: options.config, logger: options.logger, tools: options.tools })
  if (kind === 'android') return new AndroidDriver({ config: options.config, logger: options.logger })
  return new IosDriver({ config: options.config, logger: options.logger })
}
