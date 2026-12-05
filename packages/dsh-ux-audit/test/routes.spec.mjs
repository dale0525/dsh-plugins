/**
 * Route tests: the four gates, and the report's escaping.
 *
 * The route serves files from disk on the same origin as the host API, so the
 * tests that matter are the ones proving it *refuses*: an unauthenticated
 * request, a rejected origin, a `..` in the path, a run id that is not one, a
 * symlink pointing out of the audit root.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { escapeHtml, writeReport } from '../lib/report.js'
import { makeRoutes, ROUTE_PREFIX } from '../lib/routes.js'

/** A response double that records what the handler wrote. */
function fakeRes() {
  const res = {
    status: 0,
    headers: {},
    body: undefined,
    setHeader(name, value) {
      res.headers[name.toLowerCase()] = value
      return res
    },
    writeHead(status, headers) {
      res.status = status
      res.headers = { ...res.headers, ...headers }
      return res
    },
    end(body) {
      res.body = body
      return res
    },
  }
  return res
}

/** Invoke the single route with a given URL and method. */
async function call(url, { method = 'GET', rejection, connection = true } = {}) {
  const routes = makeRoutes({
    connection: () => (connection
      ? { requestRejection: () => rejection }
      : undefined),
  })
  const res = fakeRes()
  await routes[0].handler({ url, method, headers: {} }, res)
  return res
}

test('a request with no connection fence fails closed with 403', async () => {
  const res = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/report.html`, { connection: false })
  assert.equal(res.status, 403)
})

test('a fence rejection is passed through as its own status', async () => {
  const unauthorized = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/report.html`, { rejection: 401 })
  assert.equal(unauthorized.status, 401)
  const forbidden = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/report.html`, { rejection: 403 })
  assert.equal(forbidden.status, 403)
})

test('only GET and HEAD are served', async () => {
  const res = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/report.html`, { method: 'DELETE' })
  assert.equal(res.status, 405)
  assert.equal(res.headers.allow, 'GET, HEAD')
})

test('a path traversal attempt never reaches the filesystem', async () => {
  for (const url of [
    `${ROUTE_PREFIX}/20260101000000-abcdef12/../../../etc/passwd`,
    `${ROUTE_PREFIX}/../20260101000000-abcdef12/report.html`,
    `${ROUTE_PREFIX}/20260101000000-abcdef12/shots/..%2f..%2fsecret.txt`,
  ]) {
    const res = await call(url)
    assert.ok(res.status === 404 || res.status === 400, `expected a refusal for ${url}, got ${res.status}`)
  }
})

test('a run id that is not one is refused', async () => {
  for (const runId of ['..', '.', 'not-a-run', '20260101000000-ABCDEF12', '20260101000000-abcdef12x']) {
    const res = await call(`${ROUTE_PREFIX}/${runId}/report.html`)
    assert.equal(res.status, 404, `run id ${runId} must not resolve`)
  }
})

test('a file name outside the whitelist is refused', async () => {
  for (const name of ['passwd', 'report.html.bak', 'shots/x.exe', 'shots/../../x.jpg']) {
    const res = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/${name}`)
    assert.equal(res.status, 404, `${name} must not resolve`)
  }
})

test('every response carries a script-free content policy and nosniff', async () => {
  const res = await call(`${ROUTE_PREFIX}/20260101000000-abcdef12/report.html`)
  assert.match(res.headers['content-security-policy'], /default-src 'none'/)
  assert.match(res.headers['content-security-policy'], /img-src 'self'/)
  assert.ok(!/script-src[^;]*unsafe-inline/u.test(res.headers['content-security-policy']), 'inline script must stay forbidden')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(res.headers['cache-control'], 'no-store')
})

test('a real report is served with the right content type, and a missing one is a 404', async () => {
  const home = join(tmpdir(), `ux-audit-route-${process.pid}`)
  const root = join(home, 'ux-audit')
  const runId = '20260101000000-abcdef12'
  await mkdir(join(root, runId, 'shots'), { recursive: true })
  await writeFile(join(root, runId, 'report.html'), '<!DOCTYPE html><p>ok</p>')
  await writeFile(join(root, runId, 'shots', 'shot-1.jpg'), Buffer.from([0xff, 0xd8, 0xff]))
  process.env.DSH_HOME = home
  try {
    const ok = await call(`${ROUTE_PREFIX}/${runId}/report.html`)
    assert.equal(ok.status, 200)
    assert.equal(ok.headers['content-type'], 'text/html; charset=utf-8')

    const shot = await call(`${ROUTE_PREFIX}/${runId}/shots/shot-1.jpg`)
    assert.equal(shot.status, 200)
    assert.equal(shot.headers['content-type'], 'image/jpeg')

    const missing = await call(`${ROUTE_PREFIX}/${runId}/findings.json`)
    assert.equal(missing.status, 404)
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
  }
})

test('a symlink pointing out of the audit root is refused', async () => {
  const home = join(tmpdir(), `ux-audit-link-${process.pid}`)
  const root = join(home, 'ux-audit')
  const outside = join(tmpdir(), `ux-audit-secret-${process.pid}`)
  const runId = '20260101000000-abcdef12'
  await mkdir(join(root, runId), { recursive: true })
  await writeFile(outside, 'secret')
  await symlink(outside, join(root, runId, 'report.html'))
  process.env.DSH_HOME = home
  try {
    const res = await call(`${ROUTE_PREFIX}/${runId}/report.html`)
    assert.equal(res.status, 404, 'the real path must be checked, not just the name')
  } finally {
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true })
    await rm(outside, { force: true })
  }
})

test('the report escapes a hostile page title and console message', async () => {
  const root = join(tmpdir(), `ux-audit-report-${process.pid}`)
  process.env.DSH_HOME = root
  try {
    const runId = '20260101000000-abcdef12'
    const output = await writeReport(
      {
        runId,
        url: 'https://example.test/"><script>alert(1)</script>',
        targetType: 'web',
        targetLabel: 'https://example.test/"><script>alert(1)</script>',
        viewport: '1440x900',
        findings: [{
          probe: 'console',
          severity: 'P1',
          title: '</dd></dl><script>alert(2)</script>',
          selector: '"><img src=x onerror=alert(3)>',
          detail: { message: '<script>alert(4)</script>' },
        }],
        inconclusive: [],
        truncated: 0,
      },
      200,
    )
    const html = await (await import('node:fs/promises')).readFile(output.reportPath, 'utf8')
    assert.ok(!html.includes('<script>'), 'no script element may survive')
    assert.ok(!html.includes('<img'), 'no injected element may survive')
    // The string "onerror=" may appear as escaped text — that is inert. What
    // must not appear is a tag or attribute context it could execute in.
    assert.ok(!/<[a-z]+[^>]*onerror=/iu.test(html), 'no live event handler attribute')
    assert.ok(html.includes('&lt;script&gt;'), 'the hostile text is present but escaped')
    assert.equal(output.counts.P1, 1)
  } finally {
    delete process.env.DSH_HOME
    await rm(root, { recursive: true, force: true })
  }
})

test('a native report with a null url shows the label instead of an empty separator', async () => {
  const root = join(tmpdir(), `ux-audit-native-${process.pid}`)
  process.env.DSH_HOME = root
  try {
    const output = await writeReport(
      { runId: '20260101000000-abcdef12', url: null, targetType: 'desktop', targetLabel: '计算器 · 计算器', viewport: '1280x900', findings: [], inconclusive: [], truncated: 0 },
      200,
    )
    const html = await (await import('node:fs/promises')).readFile(output.reportPath, 'utf8')
    assert.match(html, /平台 desktop/u)
    assert.ok(html.includes('计算器 · 计算器'), 'the native label is the header target')
    assert.ok(!html.includes('·  · '), 'no empty url separator is rendered')
  } finally {
    delete process.env.DSH_HOME
    await rm(root, { recursive: true, force: true })
  }
})

test('a report over the finding cap says how many were dropped', async () => {
  const root = join(tmpdir(), `ux-audit-cap-${process.pid}`)
  process.env.DSH_HOME = root
  try {
    const findings = Array.from({ length: 5 }, (_, index) => ({
      probe: 'overflow',
      severity: 'P1',
      title: `问题 ${index}`,
      detail: {},
    }))
    const output = await writeReport(
      { runId: '20260101000000-abcdef12', url: 'https://x.test', targetType: 'web', targetLabel: 'https://x.test', viewport: '1440x900', findings, inconclusive: [], truncated: 0 },
      2,
    )
    assert.equal(output.truncated, 3)
    const html = await (await import('node:fs/promises')).readFile(output.reportPath, 'utf8')
    assert.match(html, /已截断 3 条/u)
  } finally {
    delete process.env.DSH_HOME
    await rm(root, { recursive: true, force: true })
  }
})

test('escaping covers the five HTML metacharacters in one pass', () => {
  assert.equal(escapeHtml('&<>"\''), '&amp;&lt;&gt;&quot;&#39;')
})
