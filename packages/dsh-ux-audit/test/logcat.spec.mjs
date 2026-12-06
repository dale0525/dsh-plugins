/**
 * logcat parsing: the tag+package filter that catches ANR (printed by
 * system_server, not the app PID) and post-restart crashes a PID filter would miss.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { parseLogLine, logFindings } from '../lib/probes/logcat.js'

test('a FATAL EXCEPTION on AndroidRuntime is a crash', () => {
  const line = 'E/AndroidRuntime( 1234): FATAL EXCEPTION: main'
  const event = parseLogLine(line, 'com.x')
  assert.equal(event?.severity, 'crash')
})

test('an ANR in ActivityManager is caught even though it is not the app PID', () => {
  const line = 'E/ActivityManager(  789): ANR in com.x (com.x/.Main)'
  const event = parseLogLine(line, 'com.x')
  assert.equal(event?.severity, 'anr')
})

test('an unrelated tag at error level is ignored (noise floor)', () => {
  assert.equal(parseLogLine('E/SomeOtherTag( 1): whatever', 'com.x'), undefined)
})

test('a chromium error is only relevant when it names the package', () => {
  assert.equal(parseLogLine('E/chromium( 1): error in com.x', 'com.x')?.severity, 'error')
  assert.equal(parseLogLine('E/chromium( 1): error elsewhere', 'com.x'), undefined)
})

test('logFindings groups distinct signatures and labels an ANR', () => {
  const events = [
    { severity: 'anr', tag: 'ActivityManager', message: 'ANR in com.x' },
    { severity: 'anr', tag: 'ActivityManager', message: 'ANR in com.x' },
    { severity: 'crash', tag: 'AndroidRuntime', message: 'FATAL EXCEPTION: main' },
  ]
  const findings = logFindings(events)
  assert.equal(findings.length, 2)
  assert.ok(findings.every((finding) => finding.severity === 'P0'))
  assert.ok(findings.some((finding) => finding.title.includes('ANR')))
})
