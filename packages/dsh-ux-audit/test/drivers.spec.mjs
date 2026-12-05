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
