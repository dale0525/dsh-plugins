/**
 * Form-stress tests: the three modes, each on a page that behaves and a page
 * that misbehaves.
 *
 * The point of these modes is that they produce *observations*, so the tests
 * assert the numbers (requests, kept characters) rather than a verdict.
 *
 * Fixture note: the pages fetch `http://127.0.0.1:9/…` (a loopback port nothing
 * listens on) rather than a `data:` URL. Measured: `fetch('data:text/plain,ok')`
 * completes without emitting a Playwright `request` event, so a `data:` fixture
 * leaves the counter at zero and the test would be asserting its own blind spot.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { chromium } from 'playwright-core'

import { runStress } from '../lib/stress.js'
import { resolveTarget, performAction } from '../lib/flow.js'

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

test('rapid-click: a form with no debounce is caught emitting several submissions', async () => {
  const body = `
    <form id="f"><input name="q" value="x"><button id="go" type="submit">提交</button></form>
    <script>
      window.__requests = 0
      document.getElementById('f').addEventListener('submit', async (event) => {
        event.preventDefault()
        window.__requests += 1
        await fetch('http://127.0.0.1:9/probe').catch(() => {})
      })
    </script>`
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'rapid-click', '#go', [], 5))
  assert.equal(observation.clicks, 5)
  assert.ok(observation.requests > 1, `expected several requests, got ${observation.requests}`)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'P0')
  assert.match(String(findings[0].title), /防抖|禁用态/u)
})

test('rapid-click: a debounced form produces one submission and a loading state', async () => {
  const body = `
    <form id="f"><input name="q" value="x"><button id="go" type="submit">提交</button></form>
    <script>
      window.__requests = 0
      let busy = false
      document.getElementById('f').addEventListener('submit', async (event) => {
        event.preventDefault()
        if (busy) return
        busy = true
        const button = document.getElementById('go')
        button.disabled = true
        button.setAttribute('aria-busy', 'true')
        window.__requests += 1
        await fetch('http://127.0.0.1:9/probe').catch(() => {})
        setTimeout(() => { busy = false; button.disabled = false; button.removeAttribute('aria-busy') }, 2000)
      })
    </script>`
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'rapid-click', '#go', [], 5))
  assert.equal(observation.requests, 1, 'the debounce must hold')
  assert.equal(observation.disabledObserved, true)
  assert.equal(findings.length, 0, 'a correctly guarded form reports nothing')
})

test('long-input: a field without maxlength that silently drops characters is reported', async () => {
  const body = `
    <form><input id="q"><button type="submit">提交</button></form>
    <script>
      // A field that quietly caps its own value without telling the user.
      const input = document.getElementById('q')
      input.addEventListener('input', () => { if (input.value.length > 10) input.value = input.value.slice(0, 10) })
    </script>`
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'long-input', '#q', [], undefined, 500))
  assert.equal(observation.hasMaxlength, false)
  assert.equal(observation.truncatedSilently, true)
  assert.ok(observation.actualLength <= 10)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'P1')
})

test('long-input: a field with maxlength is not reported as silent truncation', async () => {
  const body = '<form><input id="q" maxlength="10"><button type="submit">提交</button></form>'
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'long-input', '#q', [], undefined, 500))
  assert.equal(observation.hasMaxlength, true)
  assert.equal(observation.truncatedSilently, false)
  assert.equal(findings.length, 0, 'declared maxlength is the author telling the user, not a defect')
})

test('empty-submit: a form that reaches the network empty is P0', async () => {
  // Deliberately no `required`: this fixture is the form that has no client-side
  // guard at all, so the empty submission reaches the network.
  const body = `
    <form id="f"><input id="q"><button id="go" type="submit">提交</button></form>
    <script>
      document.getElementById('f').addEventListener('submit', async (event) => {
        event.preventDefault()
        await fetch('http://127.0.0.1:9/probe').catch(() => {})
      })
    </script>`
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'empty-submit', '#go', []))
  assert.ok(observation.requests > 0, `expected a request, got ${observation.requests}`)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'P0')
})

test('empty-submit: a form blocked with no feedback at all is P1', async () => {
  // No `required` here either: with it, native validation would block first and
  // the page's own handler would never run.
  const body = `
    <form id="f"><input id="q"><button id="go" type="submit">提交</button></form>
    <script>
      document.getElementById('f').addEventListener('submit', (event) => {
        event.preventDefault()
        event.stopPropagation()
        // Blocks silently: no alert node, no request, no visible feedback.
      })
    </script>`
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'empty-submit', '#go', []))
  assert.equal(observation.requests, 0)
  assert.equal(findings.length, 1)
  assert.equal(findings[0].severity, 'P1')
  assert.match(String(findings[0].title), /没有.*提示/u)
})

test('empty-submit: a form blocked by native validation reports nothing', async () => {
  const body = '<form><input id="q" required><button id="go" type="submit">提交</button></form>'
  const { observation, findings } = await withPage(body, (page) =>
    runStress(page, 'empty-submit', '#go', []))
  assert.equal(observation.requests, 0)
  assert.ok(String(observation.nativeValidationMessage).length > 0, 'native validation must be observed')
  assert.equal(findings.length, 0)
})

test('an ambiguous text target is refused rather than silently picking the first', async () => {
  const body = '<button>提交</button><button>提交</button>'
  await withPage(body, async (page) => {
    await assert.rejects(
      () => resolveTarget(page, '提交', []),
      /ambiguous/u,
    )
  })
})

test('a unique text target resolves, and an index beyond the table names the range', async () => {
  const body = '<button>唯一按钮</button>'
  await withPage(body, async (page) => {
    const { label } = await resolveTarget(page, '唯一按钮', [])
    assert.match(label, /唯一按钮/u)
    await assert.rejects(
      () => resolveTarget(page, 7, []),
      /0\.\.-1|outside the last element table/u,
    )
  })
})

test('fill and press act on the page, and changed reflects the DOM', async () => {
  const body = '<input id="q"><div id="out"></div>'
  await withPage(body, async (page) => {
    const typed = await performAction(page, 'fill', '#q', 'hello', [])
    assert.equal(typed.changed, false, 'filling a value does not change markup')
    assert.equal(await page.inputValue('#q'), 'hello')

    const pressed = await performAction(page, 'press', undefined, 'Tab', [])
    assert.match(pressed.target, /key:Tab/u)
  })
})
