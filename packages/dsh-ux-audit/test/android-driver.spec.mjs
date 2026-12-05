/**
 * Android driver end to end against a fake `adb` executable.
 *
 * This exercises the driver's real orchestration — device selection, `wm size`/
 * `wm density` reads, screencap, uiautomator dump, tap coordinate reverse-mapping,
 * and the safe-area inset selection — without a physical device, by putting a
 * script named `adb` on PATH that answers each subcommand from a fixture.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { writeFile, chmod, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { AndroidDriver } from '../lib/drivers/android.js'

const CALL = { exec: { signal: new AbortController().signal }, signal: new AbortController().signal }

/** A 1x1 PNG for screencap output. */
const PNG_B64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='

/** The uiautomator XML: a FrameLayout with a button near the top and one near the bottom. */
const UI_XML = '<?xml version="1.0"?><hierarchy rotation="0">'
  + '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" focusable="false" enabled="true">'
  + '<node index="1" text="顶部按钮" resource-id="com.app:id/top" class="android.widget.Button" bounds="[100,20][500,160]" clickable="true" focusable="true" enabled="true"/>'
  + '<node index="2" text="底部按钮" resource-id="com.app:id/bottom" class="android.widget.Button" bounds="[100,2260][500,2340]" clickable="true" focusable="true" enabled="true"/>'
  + '</node></hierarchy>'

/** A dumpsys output with per-rotation insets. */
const DUMPSYS = 'mCurrentRotation=ROTATION_0\n'
  + 'ROTATION_0 nonDecorInsets=Rect(0, 136 - 0, 66)\n'
  + 'ROTATION_90 nonDecorInsets=Rect(136, 0 - 0, 66)\n'

/** Write a fake `adb` that answers fixtures and records its argv. */
async function fakeAdb(dir) {
  const script = `#!/bin/sh
LOG="${dir}/calls.log"
echo "$@" >> "$LOG"
# strip a leading "-s <serial>" if present
if [ "$1" = "-s" ]; then shift 2; fi
cmd="$1"
case "$cmd" in
  devices) printf 'List of devices attached\\nFAKE123\\tdevice\\n' ;;
  exec-out)
    shift
    sub="$1"
    case "$sub" in
      screencap) printf '%s' '${PNG_B64}' | base64 -d ;;
      uiautomator) printf '%s\\nUI hierchary dumped to: /dev/tty' '__UI_XML__' ;;
      *) : ;;
    esac ;;
  shell)
    shift
    sub="$1"
    case "$sub" in
      wm) if [ "$2" = "size" ]; then printf 'Physical size: 1080x2340\\n'; else printf 'Physical density: 440\\n'; fi ;;
      dumpsys) printf '%s\\n' '__DUMPSYS__' ;;
      input) : ;;
      settings) if [ "$2" = "get" ]; then printf 'null\\n'; else :; fi ;;
      cmd) printf 'priority=0\\ncom.app/.MainActivity\\n' ;;
      monkey) : ;;
      *) : ;;
    esac ;;
  logcat) exec sleep 30 ;;
  *) : ;;
esac
`
  const body = script
    .replace('__UI_XML__', UI_XML)
    .replace('__DUMPSYS__', DUMPSYS)
  const path = join(dir, 'adb')
  await writeFile(path, body, 'utf8')
  await chmod(path, 0o755)
  return path
}

function configFor(adbPath) {
  return { profileDir: '', headed: false, defaultViewport: 'desktop', targetLongEdge: 1280, idleTimeoutSec: 0, maxFindings: 200, runRetentionDays: 0, desktopDeliveryMode: 'background', desktopAllowBringToFront: false, adbPath }
}

test('android driver: open resolves a device, reads screen, dumps tree, and maps tap coordinates', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ux-adb-'))
  const adb = await fakeAdb(dir)
  const driver = new AndroidDriver({ config: () => configFor(adb), logger: { info() {}, warn() {} } })
  try {
    const descriptor = await driver.open({ targetType: 'android', appPackage: 'com.app' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    assert.match(descriptor.targetLabel, /FAKE123/u)
    // density 440, 1080x2340 portrait => effective 1080x2340
    assert.equal(descriptor.docWidth, 1080)
    assert.equal(descriptor.docHeight, 2340)

    const snapshot = await driver.readElements(CALL)
    assert.ok(snapshot.elements.some((element) => element.resourceId === 'com.app:id/top'))
    const top = snapshot.elements.find((element) => element.resourceId === 'com.app:id/top')
    assert.equal(top.interactive, true)

    // tap the center of the top button: center device (300,90); shot == device here.
    await driver.act({ action: 'click', target: String(top.index) }, snapshot.elements, CALL)
    const log = await (await import('node:fs/promises')).readFile(join(dir, 'calls.log'), 'utf8')
    assert.match(log, /shell input tap 300 90/u, `expected tap at (300,90); log:\n${log}`)
  } finally {
    await driver.close('user')
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('android driver: safe-area flags the bottom button inside the gesture band', { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), 'ux-adb-sa-'))
  const adb = await fakeAdb(dir)
  const driver = new AndroidDriver({ config: () => configFor(adb), logger: { info() {}, warn() {} } })
  try {
    await driver.open({ targetType: 'android', appPackage: 'com.app' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    const report = await driver.probe(['safe-area'], CALL)
    const hits = report.findings.filter((finding) => finding.probe === 'safe-area')
    // The bottom button (y 2260..2340) intersects the bottom inset band (y 2274..2340).
    assert.ok(hits.some((finding) => String(finding.selector).includes('bottom')), `expected the bottom button flagged; got ${JSON.stringify(hits)}`)
  } finally {
    await driver.close('user')
    await rm(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})
