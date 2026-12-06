/**
 * The Playwright `web` driver end to end: a real Chrome, a real page.
 *
 * The touch assertion is the one the plan measured: `hasTouch: true` alone keeps
 * the viewport width and yields `pointer: coarse` + `hover: none`, whereas
 * `isMobile: true` would lay the page out at 980px. That reverse case is the
 * whole reason the driver never sets `isMobile`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { PlaywrightDriver } from '../lib/drivers/playwright.js'

process.env.DSH_HOME = process.env.DSH_HOME ?? join(tmpdir(), 'ux-driver-home')

const CALL = { exec: { signal: new AbortController().signal }, signal: new AbortController().signal }

function configFor(profileDir) {
  return { profileDir, headed: false, defaultViewport: 'desktop', targetLongEdge: 1280, idleTimeoutSec: 0, maxFindings: 200, runRetentionDays: 0, desktopDeliveryMode: 'background', desktopAllowBringToFront: false, adbPath: '' }
}

const PAGE = `<!DOCTYPE html><html><head><meta charset="utf-8"><title>drv</title>
<style>body{margin:0;font:16px system-ui}button{padding:6px 12px}</style></head>
<body><h1>驱动夹具</h1><input id="n" aria-label="名字"><button id="b">提交</button></body></html>`

test('web driver: open, read elements, screenshot, and reuse keeps one context', { timeout: 120_000 }, async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-prof-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const descriptor = await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(PAGE) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    assert.equal(descriptor.viewport, '1440x900')
    assert.equal(descriptor.title, 'drv')
    assert.equal(typeof descriptor.overflowX, 'number')
    const snapshot = await driver.readElements(CALL)
    assert.ok(snapshot.elements.some((element) => element.name === '名字' || element.selector === '#n'))
    const shot = await driver.screenshot({ fullPage: false, targetLongEdge: 1280 }, CALL)
    assert.equal(shot.shots.length, 1)
    assert.match(shot.shots[0].mediaType, /^image\/(jpeg|png)$/u)
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: mobile viewport uses hasTouch only — true width and coarse pointer', { timeout: 120_000 }, async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-touch-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    // A page with no <meta viewport>: isMobile would lay it out at 980.
    const noMeta = '<!DOCTYPE html><html><body style="margin:0"><div id="d" style="width:100%;height:20px">x</div></body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(noMeta) }, { viewport: 'mobile', headed: false, targetLongEdge: 1280 }, CALL)
    const page = driver.page
    const probe = await page.evaluate(() => ({
      innerWidth: window.innerWidth,
      coarse: window.matchMedia('(pointer: coarse)').matches,
      hoverNone: window.matchMedia('(hover: none)').matches,
    }))
    assert.equal(probe.innerWidth, 390, 'hasTouch keeps the true 390 width; isMobile would report 980')
    assert.equal(probe.coarse, true)
    assert.equal(probe.hoverNone, true)
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: hotkey presses the combo instead of clicking a target', { timeout: 120_000 }, async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-hk-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body><script>window.__keys=[];addEventListener("keydown",e=>window.__keys.push(e.key))</script><div>x</div></body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(page) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    await driver.act({ action: 'hotkey', keys: ['Control', 'k'] }, [], CALL)
    const keys = await driver.page.evaluate(() => window.__keys)
    assert.ok(keys.some((key) => key.toLowerCase() === 'k'), `expected a 'k' keydown from the hotkey, got ${JSON.stringify(keys)}`)
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: swipe drags the mouse (does not click)', { timeout: 120_000 }, async () => {
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-sw-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body style="margin:0;height:2000px"><div id="x" style="height:10px">x</div>'
      + '<script>window.__downs=0;addEventListener("mousedown",()=>window.__downs++)</script></body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(page) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    await driver.act({ action: 'swipe', x: 200, y: 400, direction: 'up', amount: 200 }, [], CALL)
    const downs = await driver.page.evaluate(() => window.__downs)
    assert.equal(downs, 1, 'swipe must press the mouse once')
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: index click hits the right element even when the CSS class is shared', { timeout: 120_000 }, async () => {
  // Regression for the reported blocker: two buttons share the Tailwind class
  // `h-8`, the first is disabled. The element table used to emit `button.h-8`
  // and index addressing re-queried `.first()`, hitting the disabled button and
  // timing out. A unique injected `data-ux-idx` must address the intended node.
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-idx-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body style="margin:0">'
      + '<button class="h-8" disabled>禁用</button>'
      + '<button class="h-8" onclick="window.__hit=\'live\'">可点</button></body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html;charset=utf-8,' + encodeURIComponent(page) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    const elements = (await driver.readElements(CALL)).elements
    assert.equal(elements.length, 2, `both same-class buttons must be in the table: ${JSON.stringify(elements)}`)
    const target = elements[1]
    assert.ok(target, 'the second (enabled) button must be in the table')
    assert.match(String(target.ref), /^\[data-ux-idx="\d+"\]$/u, 'each element must carry a unique injected ref')
    await driver.act({ action: 'click', target: String(target.index) }, elements, CALL)
    const hit = await driver.page.evaluate(() => window.__hit)
    assert.equal(hit, 'live', 'the enabled button (index 1) must be the one clicked, not the disabled share-class sibling')
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: click by screenshot x/y works without a target', { timeout: 120_000 }, async () => {
  // Regression: web refused `x`/`y` with "click requires a target", so canvas
  // nodes and menu items with no unique text could not be clicked at all.
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-xy-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body style="margin:0;background:#fff">'
      + '<button style="position:fixed;left:100px;top:100px;width:80px;height:40px" onclick="window.__hit=\'t\'">T</button>'
      + '</body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(page) }, { viewport: 'mobile', headed: false, targetLongEdge: 1280 }, CALL)
    // Mobile is 390x844 at scale 1, so screenshot pixels equal CSS pixels.
    await driver.act({ action: 'click', x: 140, y: 120 }, [], CALL)
    const hit = await driver.page.evaluate(() => window.__hit)
    assert.equal(hit, 't', 'a coordinate click must reach the element under the point')
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: x/y click is unscaled from the returned screenshot to viewport pixels', { timeout: 120_000 }, async () => {
  // Desktop 1440x900 is downscaled to a 1280 long edge; x/y arrive in screenshot
  // pixels. The click must divide by that scale or it lands short of the target.
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-xy-scale-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body style="margin:0;background:#fff">'
      + '<button style="position:fixed;left:1000px;top:700px;width:60px;height:30px" onclick="window.__hit=\'t\'">T</button>'
      + '</body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(page) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    const shot = await driver.screenshot({ fullPage: false, targetLongEdge: 1280 }, CALL)
    const width = shot.shots[0].width
    const height = shot.shots[0].height
    driver.syncShotFrame(width, height)
    // Center of the button in CSS pixels is (1030, 715).
    const sx = Math.round(1030 * width / 1440)
    const sy = Math.round(715 * height / 900)
    await driver.act({ action: 'click', x: sx, y: sy }, [], CALL)
    const hit = await driver.page.evaluate(() => window.__hit)
    assert.equal(hit, 't', 'screenshot-pixel coordinates must be mapped back to viewport pixels')
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})

test('web driver: touch-target runs only in touch viewports', { timeout: 120_000 }, async () => {
  // Regression: desktop viewports ran the touch-target probe and flagged every
  // normal 28px button as P1. The probe belongs to mobile/tablet only.
  const profileDir = await mkdtemp(join(tmpdir(), 'ux-drv-touchgate-'))
  const driver = new PlaywrightDriver({ kind: 'web', config: () => configFor(profileDir), logger: { info() {}, warn() {} } })
  try {
    const page = '<!DOCTYPE html><html><body style="margin:0">'
      + '<button style="width:24px;height:24px;padding:0">×</button></body></html>'
    await driver.open({ targetType: 'web', url: 'data:text/html,' + encodeURIComponent(page) }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
    assert.ok(!driver.capabilities.probes.includes('touch-target'), 'desktop must not advertise the touch-target probe')
    const desktop = await driver.probe(['touch-target'], CALL)
    assert.equal(desktop.findings.filter((finding) => finding.probe === 'touch-target').length, 0, 'desktop must not report touch targets')
    assert.ok(desktop.inconclusive.some((item) => item.probe === 'touch-target'), 'an explicit desktop request must be inconclusive, not a silent pass')

    await driver.setViewport('mobile', CALL)
    assert.ok(driver.capabilities.probes.includes('touch-target'), 'a mobile viewport must advertise the touch-target probe')
    const mobile = await driver.probe(['touch-target'], CALL)
    assert.ok(mobile.findings.some((finding) => finding.probe === 'touch-target'), 'a 24px button on mobile is a real P1')
  } finally {
    await driver.close('user')
    await rm(profileDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 }).catch(() => {})
  }
})
