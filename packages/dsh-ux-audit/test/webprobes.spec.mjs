/**
 * Integration tests for the new web probes: touch-target (with the inline-link
 * exemption) and the CDP safe-area probe's "all-zero => inconclusive" fallback.
 *
 * Each probe must fail on the defect and pass on the look-alike that is not a
 * defect — the inline `<p><a>` case is the false positive the design measured.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

import { runTouchTargetProbe, runSafeAreaProbe } from '../lib/probes.js'
import { isTouchViewport, resolveViewport } from '../lib/config.js'

/** Open one page in system Chrome at a mobile viewport and close it after. */
async function withPage(body, run, viewport = { width: 390, height: 844 }) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport })
    await page.setContent(body)
    return await run(page)
  } finally {
    await browser.close()
  }
}

test('touch-target: a small icon button is reported as P1', async () => {
  const report = await withPage(
    '<style>button{width:24px;height:24px;padding:0}</style><button id="tiny">×</button>',
    (page) => runTouchTargetProbe(page),
  )
  const found = report.findings.filter((finding) => finding.probe === 'touch-target')
  assert.equal(found.length, 1)
  assert.equal(found[0].severity, 'P1')
})

test('touch-target: an inline link inside a paragraph is NOT reported (exemption)', async () => {
  // Measured: the <a> itself is display:inline (64x22), the <p> is block, and the
  // paragraph text exceeds 40 chars — so this is legitimate body text, not a control.
  const long = '这是一段超过四十个字符的正文说明文字，里面包含一个行内的服务条款链接，它不应该被判为触控热区过小。'
  const report = await withPage(
    `<style>p{width:360px;font-size:14px}</style><p>${long}<a href="#terms" id="terms">服务条款</a></p>`,
    (page) => runTouchTargetProbe(page),
  )
  const terms = report.findings.filter((finding) => finding.selector === '#terms')
  assert.equal(terms.length, 0, `inline link must be exempt; got ${JSON.stringify(terms)}`)
})

test('touch-target: a button-styled link (inline-block) is still reported', async () => {
  const long = '这是一段超过四十个字符的正文说明文字，里面包含一个按钮化链接，它应该被判为触控热区过小因为它是控件。'
  const report = await withPage(
    `<style>p{width:360px;font-size:14px}a.btn{display:inline-block;width:30px;height:20px}</style>`
    + `<p>${long}<a href="#go" id="go" class="btn">去</a></p>`,
    (page) => runTouchTargetProbe(page),
  )
  assert.equal(report.findings.filter((finding) => finding.selector === '#go').length, 1)
})

test('safe-area: with no env insets the probe is inconclusive, not a silent pass', async () => {
  const report = await withPage('<button id="b">ok</button>', (page) => runSafeAreaProbe(page))
  assert.equal(report.findings.length, 0)
  const inconclusive = report.inconclusive.filter((item) => item.probe === 'safe-area')
  assert.equal(inconclusive.length, 1)
  assert.match(inconclusive[0].reason, /0px/u)
})

test('safe-area: a control intersecting a CDP-driven inset is reported', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 390, height: 844 } })
    const cdp = await page.context().newCDPSession(page)
    // Drive env(safe-area-inset-top) via CDP before the document is laid out, so
    // the probe node's env() reflects the override.
    await cdp.send('Emulation.setSafeAreaInsetsOverride', { insets: { top: 44, bottom: 34, left: 0, right: 0 } })
    await page.setContent('<style>button{position:fixed;top:0;left:0;width:120px;height:40px}</style><button id="under-notch">提交</button>')
    const report = await runSafeAreaProbe(page)
    const hits = report.findings.filter((finding) => finding.probe === 'safe-area')
    assert.ok(hits.length >= 1, `expected the top control to be flagged; got ${JSON.stringify(report)}`)
    assert.equal(hits[0].detail.edge, 'top')
  } finally {
    await browser.close()
  }
})

test('tablet is a 768x1024 touch viewport; desktop is not touch', () => {
  assert.deepEqual(resolveViewport('tablet'), { width: 768, height: 1024 })
  assert.equal(isTouchViewport('tablet'), true)
  assert.equal(isTouchViewport('mobile'), true)
  assert.equal(isTouchViewport('desktop'), false)
})
