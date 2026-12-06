/**
 * Android parsing and the injection guard: the pure functions behind the driver.
 *
 * The injection test here is the reverse-verification the plan asks for: with the
 * escaping in place, `'; rm -rf /; echo '` produces exactly one quoted argument;
 * with the escaping removed it would break into separate commands.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { encodeInputText, assertPackage, assertWebViewSocket, parseBounds, parseUiXml, parseInsets, parseImeFrame } from '../lib/drivers/android.js'

test('encodeInputText quotes the value and escapes the inner single quote', () => {
  assert.equal(encodeInputText('hello'), `'hello'`)
  assert.equal(encodeInputText("it's"), `'it'\\''s'`)
  assert.equal(encodeInputText('a b'), `'a%sb'`)
})

test('encodeInputText neutralizes a shell metacharacter injection', () => {
  const encoded = encodeInputText("'; rm -rf /; echo '")
  // The whole payload ends up inside one single-quoted string; the embedded `'`
  // is closed-escaped-reopened, so the device shell never ends the command early.
  assert.equal(encoded, String.raw`''\'';%srm%s-rf%s/;%secho%s'\'''`)
  // Sanity: the encoding contains the escaped-quote idiom, not a bare `; rm`.
  assert.ok(encoded.includes(`'\\''`), 'the inner quote must be escaped')
})

test('encodeInputText rejects control characters, a leading dash, and literal %s', () => {
  assert.throws(() => encodeInputText('a\nb'), /control characters/u)
  assert.throws(() => encodeInputText('-e'), /leading/u)
  assert.throws(() => encodeInputText('a%s b'), /"%s"/u)
})

test('assertPackage accepts a dotted id and rejects path/flag characters', () => {
  assert.equal(assertPackage('com.android.settings'), 'com.android.settings')
  assert.throws(() => assertPackage('-e'), /invalid shape/u)
  assert.throws(() => assertPackage('pkg/OtherActivity'), /invalid shape/u)
  assert.throws(() => assertPackage('no-dots'), /invalid shape/u)
  assert.throws(() => assertPackage('a:b.c'), /invalid shape/u)
})

test('assertWebViewSocket accepts a socket name and rejects a leading dash', () => {
  assert.equal(assertWebViewSocket('webview_devtools_remote_1234'), 'webview_devtools_remote_1234')
  assert.throws(() => assertWebViewSocket('-bad'), /invalid shape/u)
  assert.throws(() => assertWebViewSocket('a/b'), /invalid shape/u)
})

test('parseBounds turns a uiautomator bounds attribute into a rectangle', () => {
  assert.deepEqual(parseBounds('[0,136][1080,2205]'), { x: 0, y: 136, width: 1080, height: 2069 })
  assert.deepEqual(parseBounds('garbage'), { x: 0, y: 0, width: 0, height: 0 })
})

test('parseUiXml reads attributes and real parent indices, trimming the trailing hint line', () => {
  const xml = '<?xml version="1.0"?><hierarchy rotation="0">'
    + '<node index="0" text="" resource-id="" class="android.widget.FrameLayout" bounds="[0,0][1080,2340]" clickable="false" focusable="false" enabled="true">'
    + '<node index="1" text="确定" resource-id="com.x:id/ok" class="android.widget.Button" bounds="[100,200][300,260]" clickable="true" focusable="true" enabled="true" focused="true"/>'
    + '</node></hierarchy>'
    + 'UI hierchary dumped to: /dev/tty'
  const nodes = parseUiXml(xml)
  assert.equal(nodes.length, 2)
  assert.equal(nodes[1].text, '确定')
  assert.equal(nodes[1].resourceId, 'com.x:id/ok')
  assert.equal(nodes[1].clickable, true)
  assert.equal(nodes[1].focused, true)
  assert.equal(nodes[1].parentIndex, 0, 'the button is a child of the FrameLayout')
})

test('parseInsets selects the insets for the requested rotation, not ROTATION_0', () => {
  // Measured shape: ROTATION_0 Rect(0, 136 - 0, 66); ROTATION_90 Rect(136, 0 - 0, 66)
  const text = 'mCurrentRotation=ROTATION_90\n'
    + 'ROTATION_0 nonDecorInsets=Rect(0, 136 - 0, 66)\n'
    + 'ROTATION_90 nonDecorInsets=Rect(136, 0 - 0, 66)\n'
  const r0 = parseInsets(text, 0)
  assert.deepEqual(r0, { left: 0, top: 136, right: 0, bottom: 66 })
  const r90 = parseInsets(text, 1)
  assert.deepEqual(r90, { left: 136, top: 0, right: 0, bottom: 66 })
})

test('parseImeFrame reads the ITYPE_IME visible frame', () => {
  const text = 'InsetsSource type=ITYPE_IME frame=[0,1836][1080,2340] visible=true'
  assert.deepEqual(parseImeFrame(text), { x: 0, y: 1836, width: 1080, height: 504 })
  assert.equal(parseImeFrame('no ime here'), undefined)
})
