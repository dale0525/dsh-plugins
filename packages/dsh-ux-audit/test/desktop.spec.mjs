/**
 * Desktop driver against a mock `cua_driver_native__*` registry.
 *
 * Two behaviours are load-bearing and asserted here: the `frame → screenshot`
 * conversion subtracts the window origin (so a non-top-left window reports zero
 * overflow, not many), and the nested dispatch carries the caller's `parent`
 * token (so it is not refused as UNKNOWN_TOOL under PTC).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { DesktopDriver } from '../lib/drivers/desktop.js'

/** Build a fake `ctx.get('tools')` service with a canned get_window_state. */
function mockTools(overrides = {}) {
  const calls = []
  const windowState = {
    app_name: 'TestApp',
    window_title: 'Main',
    window_bounds: { x: 100, y: 50, width: 1000, height: 800 },
    screenshot_width: 800,
    screenshot_height: 640,
    tree_markdown: 'hello world',
    elements: [
      // A control inside the window: global (200,100) => local (100,50)*scale
      { element_index: 0, element_token: 't0', role: 'AXButton', label: 'OK', frame: { x: 200, y: 100, width: 200, height: 60 }, actions: ['AXPress'] },
      // A global menu bar item above a non-fullscreen window (y < window.y)
      { element_index: 1, element_token: 't1', role: 'AXMenuBarItem', label: 'File', frame: { x: 110, y: 10, width: 40, height: 24 }, actions: [] },
    ],
    ...overrides.windowState,
  }
  const tools = {
    get: (name) => (name === 'cua_driver_native__list_windows' ? {} : undefined),
    execute: async (input) => {
      calls.push(input)
      if (input.name === 'cua_driver_native__list_windows') {
        return { value: { structuredContent: { windows: [{ pid: 42, window_id: 7, app_name: 'TestApp', title: 'Main', is_on_screen: true, z_index: 10 }] } } }
      }
      if (input.name === 'cua_driver_native__get_window_state') {
        return {
          value: {
            structuredContent: windowState,
            content: [{ type: 'image', mimeType: 'image/png', data: Buffer.from([0x89, 0x50, 0x4e, 0x47]).toString('base64') }],
          },
        }
      }
      return { value: { structuredContent: {} } }
    },
  }
  return { tools, calls }
}

const CONFIG = { profileDir: '', headed: false, defaultViewport: 'desktop', targetLongEdge: 1280, idleTimeoutSec: 0, maxFindings: 200, runRetentionDays: 0, desktopDeliveryMode: 'background', desktopAllowBringToFront: false, adbPath: '' }
const CALL = { exec: { token: 'tok', rootCallId: 'root', callId: 'call', agent: undefined }, signal: new AbortController().signal }

test('desktop open resolves the window and the nested dispatch carries parent token', async () => {
  const { tools, calls } = mockTools()
  const driver = new DesktopDriver({ config: () => CONFIG, logger: { info() {}, warn() {} }, tools: () => tools })
  const descriptor = await driver.open({ targetType: 'desktop', app: 'TestApp' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
  assert.equal(descriptor.targetLabel, 'TestApp · Main')
  assert.equal(descriptor.url, null)
  const windowCall = calls.find((call) => call.name === 'cua_driver_native__get_window_state')
  assert.ok(windowCall, 'get_window_state must be dispatched')
  assert.equal(windowCall.parent, 'tok', 'nested dispatch must carry the caller token as parent')
  // pid and window_id are both required.
  assert.equal(windowCall.arguments.pid, 42)
  assert.equal(windowCall.arguments.window_id, 7)
})

test('desktop element rects subtract the window origin (no false overflow)', async () => {
  const { tools } = mockTools()
  const driver = new DesktopDriver({ config: () => CONFIG, logger: { info() {}, warn() {} }, tools: () => tools })
  await driver.open({ targetType: 'desktop', app: 'TestApp' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
  const snapshot = await driver.readElements(CALL)
  // Button frame (200,100) in window at (100,50), scale 800/1000=0.8, 640/800=0.8
  // local x=(200-100)*0.8=80, y=(100-50)*0.8=40
  const button = snapshot.elements.find((element) => element.name === 'OK')
  assert.equal(button.rect.x, 80)
  assert.equal(button.rect.y, 40)
  assert.equal(button.interactive, true)
  // The menu bar item is not interactive by whitelist + no main action.
  const menu = snapshot.elements.find((element) => element.name === 'File')
  assert.equal(menu.interactive, false)
})

test('desktop overflow: with the origin subtracted nothing is reported; the menu bar does not leak', async () => {
  const { tools } = mockTools()
  const driver = new DesktopDriver({ config: () => CONFIG, logger: { info() {}, warn() {} }, tools: () => tools })
  await driver.open({ targetType: 'desktop', app: 'TestApp' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
  const report = await driver.probe(['overflow'], CALL)
  assert.equal(report.findings.length, 0, `no overflow expected; got ${JSON.stringify(report.findings)}`)
})

test('desktop probe marks focus/contrast/truncation as inconclusive, not silent', async () => {
  const { tools } = mockTools()
  const driver = new DesktopDriver({ config: () => CONFIG, logger: { info() {}, warn() {} }, tools: () => tools })
  await driver.open({ targetType: 'desktop', app: 'TestApp' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
  const report = await driver.probe(['focus', 'contrast', 'truncation'], CALL)
  const marked = new Set(report.inconclusive.map((item) => item.probe))
  for (const probe of ['focus', 'contrast', 'truncation']) {
    assert.ok(marked.has(probe), `${probe} must be inconclusive`)
  }
  assert.equal(report.findings.length, 0)
})

test('desktop without the desktop-agent installed fails with a clear message', async () => {
  const driver = new DesktopDriver({
    config: () => CONFIG,
    logger: { info() {}, warn() {} },
    tools: () => ({ get: () => undefined, execute: async () => ({ value: {} }) }),
  })
  await assert.rejects(
    () => driver.open({ targetType: 'desktop', app: 'X' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL),
    /dsh-desktop-agent/u,
  )
})

test('desktop click passes screenshot pixels through with no second scale', async () => {
  const { tools, calls } = mockTools()
  const driver = new DesktopDriver({ config: () => CONFIG, logger: { info() {}, warn() {} }, tools: () => tools })
  await driver.open({ targetType: 'desktop', app: 'TestApp' }, { viewport: 'desktop', headed: false, targetLongEdge: 1280 }, CALL)
  const elements = (await driver.readElements(CALL)).elements
  await driver.act({ action: 'click', x: 120, y: 60 }, elements, CALL)
  const clickCall = calls.filter((call) => call.name === 'cua_driver_native__click').pop()
  assert.equal(clickCall.arguments.x, 120, 'x is passed through unchanged')
  assert.equal(clickCall.arguments.y, 60, 'y is passed through unchanged')
})
