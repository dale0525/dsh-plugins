/**
 * Unit tests for the pure decisions: scaling, segmentation, escaping, sizing.
 *
 * These are the places where a wrong number silently produces a blurred or
 * refused screenshot instead of an error, so each assertion names the budget it
 * protects.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { computeScale, planFullPageSegments, readEncodedSize, HOST_MAX_EDGE, HOST_MAX_PIXELS, MAX_INLINE_IMAGES } from '../lib/shots.js'
import { escapeHtml } from '../lib/report.js'
import { resolveViewport } from '../lib/browser.js'
import { VIEWPORTS } from '../lib/config.js'

test('desktop 1440x900 is scaled to the 1280 long edge, never above', () => {
  const scale = computeScale(1440, 900, 1280)
  assert.equal(Number(scale.toFixed(3)), 0.889)
  assert.ok(Math.round(1440 * scale) === 1280)
})

test('a phone viewport already under the long edge keeps its pixels', () => {
  // 390x844 is smaller than 1280 on both sides; upscaling would cost tokens for
  // no detail, so scale must stay exactly 1.
  assert.equal(computeScale(390, 844, 1280), 1)
})

test('an explicit scale wins over the long-edge target', () => {
  assert.equal(computeScale(1440, 900, 1280, 1), 1)
})

test('a nonsensical explicit scale falls back to 1 rather than producing an empty capture', () => {
  assert.equal(computeScale(1440, 900, 1280, 0), 1)
  assert.equal(computeScale(1440, 900, 1280, Number.NaN), 1)
})

test('a page that fits both budgets is one segment', () => {
  const segments = planFullPageSegments(1440, 900, 0.889)
  assert.equal(segments.length, 1)
  assert.deepEqual(segments[0], { top: 0, height: 900 })
})

test('a 6-screen page is split because the pixel budget is tighter than the edge budget', () => {
  // Measured: 5406 px tall at scale 0.75 is 4,379,400 px, above the host's
  // 2048² normalization budget. Splitting on height alone (8192) would pass this
  // page through and get it blurred by the attachment store.
  const scale = 0.75
  const segments = planFullPageSegments(1440, 5406, scale)
  assert.ok(segments.length > 1, 'expected a split')
  const width = Math.round(1440 * scale)
  for (const segment of segments) {
    assert.ok(Math.round(width * segment.height * scale) <= HOST_MAX_PIXELS, 'segment exceeds the pixel budget')
    assert.ok(segment.height * scale <= HOST_MAX_EDGE, 'segment exceeds the edge budget')
  }
  const covered = segments.reduce((sum, segment) => sum + segment.height, 0)
  assert.equal(covered, 5406, 'segments must cover the whole page with no gap')
})

test('a very tall narrow page is split by the edge budget', () => {
  const segments = planFullPageSegments(320, 20000, 1)
  assert.ok(segments.length > 1)
  for (const segment of segments) assert.ok(segment.height <= HOST_MAX_EDGE)
  assert.equal(segments.reduce((sum, segment) => sum + segment.height, 0), 20000)
})

test('JPEG dimensions are read from the SOF marker', () => {
  // SOI, APP0 length 16, then SOF0 with height 675 / width 1080.
  const jpeg = Buffer.from([
    0xff, 0xd8,
    0xff, 0xe0, 0x00, 0x10, ...Array(14).fill(0),
    0xff, 0xc0, 0x00, 0x11, 0x08, 0x02, 0xa3, 0x04, 0x38, ...Array(9).fill(0),
  ])
  assert.deepEqual(readEncodedSize(jpeg), { width: 1080, height: 675 })
})

test('PNG dimensions are read from the IHDR chunk', () => {
  const png = Buffer.alloc(33)
  png.writeUInt32BE(0x89504e47, 0)
  png.writeUInt32BE(0x0d0a1a0a, 4)
  png.writeUInt32BE(0x0000000d, 8)
  png.write('IHDR', 12, 'ascii')
  png.writeUInt32BE(390, 16)
  png.writeUInt32BE(844, 20)
  assert.deepEqual(readEncodedSize(png), { width: 390, height: 844 })
})

test('an unrecognized header reports zeroes instead of guessing', () => {
  assert.deepEqual(readEncodedSize(Buffer.from([0x00, 0x01, 0x02])), { width: 0, height: 0 })
})

test('the inline image cap stays under the host message budget', () => {
  // The host refuses a message above 20 images; a flow can produce dozens.
  assert.ok(MAX_INLINE_IMAGES > 0 && MAX_INLINE_IMAGES <= 4)
})

test('every HTML metacharacter is escaped', () => {
  assert.equal(
    escapeHtml('<script>alert("x" & \'y\')</script>'),
    '&lt;script&gt;alert(&quot;x&quot; &amp; &#39;y&#39;)&lt;/script&gt;',
  )
})

test('a console message cannot break out of the report', () => {
  // The realistic vector: a page prints markup into console.error, and the
  // report renders it on the same origin as the host API.
  const escaped = escapeHtml('</dd></dl><img src=x onerror=alert(1)>')
  assert.ok(!escaped.includes('<'))
  assert.ok(!escaped.includes('>'))
})

test('viewport presets resolve to the documented sizes', () => {
  assert.deepEqual(resolveViewport('desktop'), { width: 1440, height: 900 })
  assert.deepEqual(resolveViewport('mobile'), { width: 390, height: 844 })
  assert.deepEqual(resolveViewport({ width: 800, height: 600 }), { width: 800, height: 600 })
  assert.deepEqual(VIEWPORTS.desktop, { width: 1440, height: 900 })
})
