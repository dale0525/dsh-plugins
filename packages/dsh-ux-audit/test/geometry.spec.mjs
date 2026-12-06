/**
 * Geometry probes over native control trees: the exclusions that prevent the
 * false positives the plan measured.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'

import { rectFromFrame, probeOverflow, probeOverlap, DEFAULT_TOLERANCE, DEFAULT_OVERLAP_RATIO } from '../lib/probes/geometry.js'

const POLICY = { menuRoles: ['AXMenuBar', 'AXMenuBarItem'], containerRoles: ['AXStaticText'], tolerance: DEFAULT_TOLERANCE, overlapRatio: DEFAULT_OVERLAP_RATIO }

test('rectFromFrame subtracts the window origin before scaling', () => {
  // A window at (85,30) 1835x1050 captured at 1279x732 (VS Code's measured ratio).
  const rect = rectFromFrame(
    { x: 285, y: 130, width: 100, height: 100 },
    { x: 85, y: 30, width: 1835, height: 1050 },
    1279,
    732,
  )
  // (285-85)*0.697 ≈ 139.4 ; (130-30)*0.697 ≈ 69.7
  assert.ok(Math.abs(rect.x - 139.4) < 1)
  assert.ok(Math.abs(rect.y - 69.7) < 1)
})

test('rectFromFrame without the origin offset would report overflow; with it reports none', () => {
  const window = { x: 515, y: 230, width: 975, height: 650 }
  const state = { shotWidth: 1280, shotHeight: 853 }
  // A control fully inside the window but at global x=1200 (outside the screenshot without offset).
  const frame = { x: 1000, y: 300, width: 300, height: 60 }
  const mapped = rectFromFrame(frame, window, state.shotWidth, state.shotHeight)
  const nodes = [{ index: 0, role: 'AXButton', label: 'ok', rect: { ...mapped, x: Math.round(mapped.x), y: Math.round(mapped.y), width: Math.round(mapped.width), height: Math.round(mapped.height) }, interactive: true }]
  const report = probeOverflow(nodes, state.shotWidth, state.shotHeight, POLICY)
  assert.equal(report.findings.length, 0, 'a control inside the window must not be reported after offset')
  // Reverse-verification: the naive frame (no origin subtraction) DOES overflow here,
  // which is exactly the false positive the origin subtraction removes.
  const naive = { index: 0, role: 'AXButton', label: 'ok', rect: { x: 1000, y: 300, width: 300, height: 60 }, interactive: true }
  assert.equal(probeOverflow([naive], state.shotWidth, state.shotHeight, POLICY).findings.length, 1, 'the un-offset frame must overflow, proving the offset is load-bearing')
})

test('overlap: two interactive siblings intersecting >20% are P0', () => {
  const nodes = [
    { index: 0, role: 'AXButton', label: 'a', rect: { x: 20, y: 20, width: 200, height: 60 }, interactive: true },
    { index: 1, role: 'AXButton', label: 'b', rect: { x: 40, y: 40, width: 200, height: 60 }, interactive: true },
  ]
  const report = probeOverlap(nodes, POLICY)
  assert.equal(report.findings.length, 1)
  assert.equal(report.findings[0].severity, 'P0')
})

test('overlap: a parent and its child do not count as overlapping each other', () => {
  const nodes = [
    { index: 0, role: 'AXGroup', label: 'container', rect: { x: 0, y: 0, width: 300, height: 300 }, interactive: true },
    { index: 1, role: 'AXButton', label: 'inner', rect: { x: 50, y: 50, width: 100, height: 40 }, interactive: true, parentIndex: 0 },
  ]
  assert.equal(probeOverlap(nodes, POLICY).findings.length, 0)
})

test('overflow: a global menu bar at y<0 is excluded, not reported', () => {
  // A non-full-screen window's menu bar sits above the frame (negative y).
  const nodes = [{ index: 0, role: 'AXMenuBarItem', label: 'File', rect: { x: 10, y: -20, width: 40, height: 24 }, interactive: true }]
  assert.equal(probeOverflow(nodes, 1000, 700, POLICY).findings.length, 0)
})

test('overflow: a scrolled-out row inside a scroll container is excluded', () => {
  const nodes = [
    { index: 0, role: 'AXOutline', label: 'list', rect: { x: 0, y: 0, width: 200, height: 400 }, interactive: false, scrollContainer: true },
    { index: 1, role: 'AXRow', label: 'off-screen', rect: { x: 0, y: 600, width: 200, height: 30 }, interactive: false, parentIndex: 0 },
  ]
  assert.equal(probeOverflow(nodes, 1000, 700, POLICY).findings.length, 0)
})

test('overflow: an interactive control out of frame is P0; static text is P1', () => {
  const nodes = [
    { index: 0, role: 'AXButton', label: 'gone', rect: { x: 1200, y: 10, width: 100, height: 40 }, interactive: true },
    { index: 1, role: 'AXStaticText', label: 'label', rect: { x: 1200, y: 80, width: 100, height: 20 }, interactive: false },
  ]
  const findings = probeOverflow(nodes, 1000, 700, POLICY).findings
  assert.equal(findings.length, 2)
  assert.equal(findings.find((f) => f.selector === 'gone')?.severity, 'P0')
  assert.equal(findings.find((f) => f.selector === 'label')?.severity, 'P1')
})

test('overflow: a full-bleed background container is excluded', () => {
  const nodes = [{ index: 0, role: 'AXGroup', label: 'bg', rect: { x: 0, y: 0, width: 1000, height: 700 }, interactive: false }]
  assert.equal(probeOverflow(nodes, 1000, 700, POLICY).findings.length, 0)
})
