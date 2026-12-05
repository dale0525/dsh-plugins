/**
 * The CDP connector guards and page selection: the safety fences that keep an
 * attach from being pointed at a non-loopback or non-http debug port, and the
 * ambiguity rule that refuses to silently pick one page.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { assertLoopbackCdpUrl, selectPage } from '../lib/drivers/playwright.js'

test('a loopback http CDP url is accepted', () => {
  assert.doesNotThrow(() => assertLoopbackCdpUrl('http://127.0.0.1:9222'))
  assert.doesNotThrow(() => assertLoopbackCdpUrl('ws://localhost:9222/devtools/browser/x'))
  assert.doesNotThrow(() => assertLoopbackCdpUrl('http://[::1]:9222'))
})

test('a non-loopback host is rejected (SSRF / misattached production port)', () => {
  assert.throws(() => assertLoopbackCdpUrl('http://10.0.0.5:9222'), /not loopback/u)
  assert.throws(() => assertLoopbackCdpUrl('http://example.com:9222'), /not loopback/u)
})

test('a non-http(s)/ws(s) protocol is rejected', () => {
  assert.throws(() => assertLoopbackCdpUrl('ftp://127.0.0.1:9222'), /protocol/u)
  assert.throws(() => assertLoopbackCdpUrl('file:///etc/passwd'), /protocol/u)
})

test('a malformed url is rejected', () => {
  assert.throws(() => assertLoopbackCdpUrl('not a url'), /not a valid URL/u)
})

/** A fake page that exposes just what selectPage reads. */
function fakePage(url) {
  return { url: () => url }
}

/** A fake browser whose contexts report the given pages. */
function fakeBrowser(urls) {
  return { contexts: () => [{ pages: () => urls.map(fakePage) }] }
}

test('selectPage picks the single business page and ignores devtools/extension pages', async () => {
  const browser = fakeBrowser(['devtools://devtools/bundled/inspector.html', 'chrome-extension://abc/popup.html', 'http://app.local/'])
  const page = await selectPage(browser, undefined)
  assert.equal(page.url(), 'http://app.local/')
})

test('selectPage refuses ambiguity and names the candidates', async () => {
  const browser = fakeBrowser(['http://a.local/', 'http://b.local/'])
  await assert.rejects(() => selectPage(browser, undefined), /2 pages matched/u)
})

test('selectPage narrows by pageMatch', async () => {
  const browser = fakeBrowser(['http://a.local/', 'http://b.local/settings'])
  const page = await selectPage(browser, 'settings')
  assert.equal(page.url(), 'http://b.local/settings')
})

test('selectPage errors when pageMatch matches nothing', async () => {
  const browser = fakeBrowser(['http://a.local/'])
  await assert.rejects(() => selectPage(browser, 'nope'), /no matching page/u)
})
