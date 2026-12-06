/**
 * Integration tests for the probes, against real pages in real Chrome.
 *
 * A probe test is only worth its runtime if it fails on the defect it names and
 * passes on the look-alike that is not a defect. Both directions are asserted
 * here, and the false-positive cases are the ones measured while the design was
 * reviewed: a legitimate ellipsis, a normal Tab sequence returning to `BODY`, and
 * a native Tab skipping `tabindex="-1"`.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { chromium } from 'playwright-core'

import { runDomProbes, runFocusProbe, consoleFindings, attachConsoleListeners } from '../lib/probes.js'

/** Open one page in the system Chrome and close it afterwards. */
async function withPage(body, run) {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
    await page.setContent(body)
    return await run(page)
  } finally {
    await browser.close()
  }
}

test('overflow: a horizontal scrollbar is P1, not a clipped-content P0', async () => {
  const report = await withPage(
    '<style>body{margin:0}div{width:1600px;height:60px;background:#333}</style><div>wide</div>',
    (page) => runDomProbes(page, ['overflow']),
  )
  const doc = report.findings.filter((finding) => finding.selector === 'html')
  assert.equal(doc.length, 1, 'expected exactly one page-level overflow finding')
  assert.equal(doc[0].severity, 'P1')
  assert.ok(doc[0].detail.excess >= 100)
})

test('overflow: content clipped with no way to scroll is P0', async () => {
  const report = await withPage(
    '<style>.box{width:100px;overflow:hidden;white-space:nowrap;border:1px solid #000}</style>'
    + '<div class="box">这一段文字远比盒子宽所以会被硬裁掉</div>',
    (page) => runDomProbes(page, ['overflow']),
  )
  const clipped = report.findings.filter((finding) => finding.severity === 'P0')
  assert.equal(clipped.length, 1)
  assert.equal(clipped[0].probe, 'overflow')
})

test('overflow: a legitimate ellipsis is NOT a P0 clipping defect', async () => {
  // Measured while reviewing the design: scrollWidth 304 > clientWidth 120 with
  // overflowX "hidden" on an element that states text-overflow: ellipsis. The
  // author asked for the truncation, and `truncation` reports it at P1.
  const report = await withPage(
    '<style>.cell{width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>'
    + '<div class="cell">这是一段很长的会被省略号截断的合法文案</div>',
    (page) => runDomProbes(page, ['overflow', 'truncation']),
  )
  assert.equal(report.findings.filter((finding) => finding.severity === 'P0').length, 0, 'ellipsis must not be P0')
  const truncated = report.findings.filter((finding) => finding.probe === 'truncation')
  assert.equal(truncated.length, 1, 'the same element is reported once, as P1 truncation')
  assert.equal(truncated[0].severity, 'P1')
})

test('overflow: a container that scrolls on purpose is not a defect', async () => {
  const report = await withPage(
    '<style>.scroller{width:120px;overflow-x:auto;white-space:nowrap}</style>'
    + '<div class="scroller">横向可滚动的容器内容很长很长很长</div>',
    (page) => runDomProbes(page, ['overflow']),
  )
  assert.equal(report.findings.length, 0)
})

test('contrast: low-contrast text is reported with the measured ratio', async () => {
  const report = await withPage(
    '<style>body{background:#fff}p{color:#9a9a9a;font-size:16px}</style><p>次要说明文字</p>',
    (page) => runDomProbes(page, ['contrast']),
  )
  const low = report.findings.filter((finding) => finding.probe === 'contrast')
  assert.equal(low.length, 1)
  assert.equal(Number(low[0].detail.ratio), 2.81)
  assert.equal(low[0].detail.threshold, 4.5)
})

test('contrast: a transparent child inherits the ancestor background instead of guessing black', async () => {
  // Measured: the span reports backgroundColor "rgba(0, 0, 0, 0)" and the white
  // sits on the card. A probe that read only the element's own colour would
  // compute a ratio against black and report a false defect here.
  const report = await withPage(
    '<style>.card{background:#fff;padding:20px}.muted{color:#f0f0f0}</style>'
    + '<div class="card"><span class="muted">白底上的浅灰字</span></div>',
    (page) => runDomProbes(page, ['contrast']),
  )
  const low = report.findings.filter((finding) => finding.probe === 'contrast')
  assert.equal(low.length, 1, 'light grey on the inherited white must be caught')
  assert.ok(Number(low[0].detail.ratio) < 1.2, 'ratio computed against white, not black')
})

test('contrast: text on a gradient is inconclusive, not a guessed verdict', async () => {
  const report = await withPage(
    '<style>.hero{background:linear-gradient(#000,#fff);color:#777;padding:20px}</style>'
    + '<div class="hero">渐变背景上的文字</div>',
    (page) => runDomProbes(page, ['contrast']),
  )
  assert.equal(report.findings.filter((finding) => finding.probe === 'contrast').length, 0)
  const skipped = report.inconclusive.filter((item) => item.probe === 'contrast')
  assert.equal(skipped.length, 1, 'the skip must be reported, not silent')
  assert.ok(skipped[0].count >= 1)
})

test('overlap: two stacked interactive elements are P0', async () => {
  const report = await withPage(
    '<style>body{margin:0}.a{position:absolute;top:20px;left:20px;width:200px;height:60px}'
    + '.b{position:absolute;top:40px;left:40px;width:200px;height:60px}</style>'
    + '<button class="a">提交</button><button class="b">取消</button>',
    (page) => runDomProbes(page, ['overlap']),
  )
  const pairs = report.findings.filter((finding) => finding.probe === 'overlap')
  assert.equal(pairs.length, 1)
  assert.equal(pairs[0].severity, 'P0')
})

test('overlap: nested elements are not reported as overlapping each other', async () => {
  const report = await withPage(
    '<button class="outer" style="width:200px;height:60px"><span>内部文字</span></button>',
    (page) => runDomProbes(page, ['overlap']),
  )
  assert.equal(report.findings.filter((finding) => finding.probe === 'overlap').length, 0)
})

test('focus: a normal Tab sequence returning to BODY is not a defect', async () => {
  // Measured on a plain page: ['a','b','c','BODY','a']. Reporting the wrap as a
  // P0 would put a defect on every correct page.
  const report = await withPage(
    '<button id="a">一</button><button id="b">二</button><input id="c">',
    (page) => runFocusProbe(page),
  )
  assert.ok(report.sequence.includes('BODY'), 'the sequence wraps through BODY as browsers do')
  assert.equal(report.findings.length, 0, 'a correct page must produce no focus findings')
})

test('focus: native Tab skipping tabindex="-1" is not a defect', async () => {
  const report = await withPage(
    '<button id="x">X</button><div id="y" tabindex="-1">不可 Tab</div><button id="z">Z</button>',
    (page) => runFocusProbe(page),
  )
  assert.ok(!report.sequence.includes('y'), 'browsers skip tabindex="-1" natively')
  assert.equal(report.findings.length, 0)
})

test('focus: a control with no focus style is P1', async () => {
  const report = await withPage(
    '<style>button{outline:none;border:1px solid #ccc;background:#fff}</style><button id="flat">提交</button>',
    (page) => runFocusProbe(page),
  )
  const flat = report.findings.filter((finding) => finding.probe === 'focus' && finding.severity === 'P1')
  assert.equal(flat.length, 1)
  assert.equal(flat[0].selector, '#flat')
})

test('focus: a modal that never takes focus is P0, and so is focus escaping it', async () => {
  // Two distinct defects on one page, and both must be reported: the dialog never
  // takes focus, and the first Tab lands on the background trigger rather than
  // inside the dialog.
  const report = await withPage(
    '<button id="open">打开</button>'
    + '<div role="dialog" aria-modal="true" id="modal" style="position:fixed;top:40px;left:40px;width:300px;height:200px;background:#fff">'
    + '<button id="inner">确认</button></div>',
    (page) => runFocusProbe(page),
  )
  const titles = report.findings
    .filter((finding) => finding.severity === 'P0')
    .map((finding) => String(finding.title))
  assert.ok(titles.some((title) => title.includes('没有进入模态')), 'missing: modal never took focus')
  assert.ok(titles.some((title) => title.includes('逃逸')), 'missing: focus escaped the modal')
})

test('focus: a modal with a real focus trap produces no modal P0', async () => {
  // `aria-modal` alone does not trap Tab — the browser still walks into the
  // background. A correct dialog adds a keydown handler, which is what this page
  // does; the probe must then stay quiet.
  const report = await withPage(
    '<button id="open">打开</button>'
    + '<div role="dialog" aria-modal="true" id="modal" style="position:fixed;top:40px;left:40px;width:300px;height:200px;background:#fff">'
    + '<button id="inner">确认</button><button id="cancel">取消</button></div>'
    + '<script>'
    + 'const modal=document.getElementById("modal");'
    + 'const inner=document.getElementById("inner");'
    + 'inner.focus();'
    + 'document.addEventListener("keydown",(event)=>{'
    + '  if(event.key!=="Tab")return;'
    + '  const ring=[inner,document.getElementById("cancel")];'
    + '  const at=ring.indexOf(document.activeElement);'
    + '  const next=(at+(event.shiftKey?-1:1)+ring.length)%ring.length;'
    + '  event.preventDefault();ring[next].focus();'
    + '});'
    + '</script>',
    (page) => runFocusProbe(page),
  )
  const modalP0 = report.findings.filter(
    (finding) => finding.severity === 'P0' && String(finding.title).includes('模态'),
  )
  assert.equal(modalP0.length, 0, `unexpected: ${JSON.stringify(modalP0)}`)
})

test('console: a page error and a console.error both become findings', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const events = []
    const detach = attachConsoleListeners(page, events)
    await page.goto('data:text/html,<script>console.error("boom");setTimeout(()=>{throw new Error("kaput")},10)</script>')
    await page.waitForTimeout(200)
    detach()
    const findings = consoleFindings(events)
    assert.ok(findings.length >= 2, `expected a console error and a page error, got ${JSON.stringify(findings)}`)
    assert.ok(findings.every((finding) => finding.severity === 'P1'))
    assert.ok(findings.some((finding) => String(finding.title).includes('未捕获')))
  } finally {
    await browser.close()
  }
})

test('console: a clean page produces no console findings', async () => {
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const events = []
    attachConsoleListeners(page, events)
    await page.goto('data:text/html,<p>clean</p>')
    await page.waitForTimeout(100)
    assert.equal(consoleFindings(events).length, 0)
  } finally {
    await browser.close()
  }
})

test('dom scan: a defect beyond 2400 elements is still found (cap raised)', async () => {
  // The in-page pass used to slice the DOM at 2400 elements while claiming it
  // stopped at 120. A real page can exceed the old bound; a truncation defect
  // sitting past it must still be scanned.
  const filler = '<div>f</div>'.repeat(2500)
  const body = '<style>.ell{width:120px;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}</style>'
    + filler
    + '<div class="ell">这一段很长的会被省略号截断的合法文案内容用来验证远端元素仍被扫描</div>'
  const report = await withPage(body, (page) => runDomProbes(page, ['truncation']))
  const found = report.findings.filter((finding) => finding.probe === 'truncation')
  assert.equal(found.length, 1, `the far ellipsis element must be scanned; got ${JSON.stringify(report.findings)}`)
})

test('dom scan: a normal page is not falsely reported as truncated', async () => {
  // Regression for "空引导页即截断为 inconclusive": a few-hundred-element page
  // is fully inside the cap and must not raise a `dom` inconclusive.
  const body = '<div>row</div>'.repeat(200)
  const report = await withPage(body, (page) => runDomProbes(page, ['overflow']))
  assert.equal(report.inconclusive.filter((item) => item.probe === 'dom').length, 0, 'a 200-element page is fully scanned')
})

test('console: a resource 404 carries the failing request URL, not the page URL', async () => {
  // Regression: the 404 console finding only carried the page URL, so the model
  // could see "404" but not which request failed.
  const server = createServer((request, response) => {
    if (request.url === '/missing.js') {
      response.writeHead(404, { 'content-type': 'text/javascript' })
      response.end('not found')
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end('<!DOCTYPE html><html><body><script src="/missing.js"></script><p>hi</p></body></html>')
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const { port } = server.address()
  const pageUrl = `http://127.0.0.1:${port}/`
  const browser = await chromium.launch({ channel: 'chrome', headless: true })
  try {
    const page = await browser.newPage()
    const events = []
    const detach = attachConsoleListeners(page, events)
    await page.goto(pageUrl)
    await page.waitForTimeout(400)
    detach()
    const findings = consoleFindings(events)
    const notFound = findings.find((finding) => String(finding.detail?.url ?? '').includes('/missing.js'))
    assert.ok(notFound, `expected a finding whose url is the failing request; got ${JSON.stringify(findings)}`)
    assert.match(String(notFound.detail.message), /404/u)
    assert.ok(!String(notFound.detail.url).endsWith('://127.0.0.1:' + port + '/'), 'the url must not be the bare page url')
  } finally {
    await browser.close()
    await new Promise((resolve) => server.close(resolve))
  }
})
