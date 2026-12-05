/**
 * Android log parsing: turn `adb logcat` lines into crash/ANR findings.
 *
 * The filter is a tag whitelist plus a package substring, NOT a single PID.
 * Measured reason: `ANR in` is printed by `system_server`, and a crashed app that
 * restarts gets a new PID, so a PID filter misses every ANR and every crash after
 * the first restart. The whitelist keeps the noise low while catching both.
 *
 * This module is pure: it parses text, it does not spawn anything. The driver
 * owns the subprocess and the ring buffer; keeping the parse here makes it
 * testable against fixed logcat fixtures.
 *
 * @module @logictan/dsh-ux-audit/probes/logcat
 */
import type { Finding } from '../driver.js'

/** Console events kept per run; the ring truncates past this. */
export const MAX_LOG_EVENTS = 200

/** One captured log line, already filtered to the whitelist. */
export type LogEvent = {
  readonly severity: 'crash' | 'anr' | 'error'
  readonly tag: string
  readonly message: string
}

/** Tags that always matter, independent of package. */
const TAG_WHITELIST = ['AndroidRuntime', 'ActivityManager', 'chromium', 'flutter']

/**
 * Whether a logcat line is relevant to the audited package.
 *
 * @param line - one raw logcat line.
 * @param pkg - the audited package name, or '' when unknown.
 * @returns the parsed event, or undefined when the line is not relevant.
 */
export function parseLogLine(line: string, pkg: string): LogEvent | undefined {
  // `adb logcat -v brief`-ish: "E/AndroidRuntime( 1234): FATAL EXCEPTION: main"
  const level = line.length > 0 ? line[0] : ''
  const match = /^([VDIWEFA])\/([^(]+)\(\s*\d+\):\s?(.*)$/u.exec(line)
  if (match === null) return undefined
  const [, levelChar, tagRaw, messageRaw] = match
  const tag = (tagRaw ?? '').trim()
  const message = messageRaw ?? ''
  if (!TAG_WHITELIST.includes(tag)) return undefined
  const mentionsPkg = pkg !== '' && message.includes(pkg)

  if (tag === 'AndroidRuntime' && (levelChar === 'E' || levelChar === 'F')) {
    if (message.includes('FATAL EXCEPTION')) return { severity: 'crash', tag, message }
    if (levelChar === 'F') return { severity: 'crash', tag, message }
  }
  if (tag === 'ActivityManager' && message.includes('ANR in')) {
    return { severity: 'anr', tag, message }
  }
  if ((tag === 'chromium' || tag === 'flutter') && (levelChar === 'E' || levelChar === 'F') && mentionsPkg) {
    return { severity: 'error', tag, message }
  }
  void level
  return undefined
}

/**
 * Translate accumulated log events into findings.
 *
 * @param events - everything captured for the run so far.
 * @returns one finding per distinct crash/ANR signature.
 */
export function logFindings(events: readonly LogEvent[]): Finding[] {
  const grouped = new Map<string, { count: number; severity: LogEvent['severity']; tag: string }>()
  for (const event of events) {
    const key = `${event.tag}: ${event.message.slice(0, 160)}`
    const seen = grouped.get(key)
    grouped.set(key, { count: (seen?.count ?? 0) + 1, severity: event.severity, tag: event.tag })
  }
  const findings: Finding[] = []
  for (const [key, value] of grouped) {
    const title = value.severity === 'anr' ? '应用无响应 (ANR)' : value.severity === 'crash' ? '应用崩溃 (Crash)' : '运行时报错'
    findings.push({
      probe: 'console',
      severity: 'P0',
      title,
      detail: { message: key, occurrences: value.count, tag: value.tag },
    })
  }
  return findings
}
