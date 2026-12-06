/**
 * Geometry probes over a native control tree (L2 desktop, L3 mobile).
 *
 * These are the only two probes native platforms can decide deterministically:
 * `overflow` (a control whose rectangle leaves the visible frame) and `overlap`
 * (two interactive controls whose rectangles intersect). Everything else —
 * contrast, truncation, focus styling — is `inconclusive` on native and belongs
 * to the calling model's screenshot review.
 *
 * The subtlety that turns a naive version into a false-positive generator is in
 * the exclusions the plan measured:
 *  - a global menu bar is returned relative to the screen and sits above a
 *    non-full-screen window, so its `y < 0` looks like overflow;
 *  - a scrollable list's rows that scrolled out of view are legitimately outside
 *    the frame;
 *  - a full-bleed background container contains the whole frame.
 * All three are excluded by role or by geometry before a finding is emitted.
 *
 * `interactive` is decided by a role whitelist plus a main-trigger-action rule,
 * not `actions.length > 0`: measured, every Electron `AXStaticText` carries
 * `[AXScrollToVisible, AXShowMenu]`, so "has an action" would flag all static
 * text as interactive and produce dozens of phantom overlaps.
 *
 * @module @logictan/dsh-ux-audit/probes/geometry
 */
import type { Finding, InconclusiveItem, ProbeReport } from '../driver.js'

/** One control in a platform-normalised tree, already in screenshot pixel space. */
export type ControlNode = {
  readonly index: number
  /** Platform role, e.g. `AXButton`, `android.widget.Button`, `Button` (UIA). */
  readonly role: string
  readonly label: string
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  readonly parentIndex?: number
  readonly interactive: boolean
  /** Whether this role is a scrollable container (its children scroll legitimately). */
  readonly scrollContainer?: boolean
}

/** The role policy a probe run uses to exclude legitimate cases. */
export type GeometryPolicy = {
  /** Roles that belong to a global menu bar; excluded from overflow. */
  readonly menuRoles: readonly string[]
  /** Roles that are pure展示/container; never considered interactive. */
  readonly containerRoles: readonly string[]
  /** Sub-pixel tolerance. */
  readonly tolerance: number
  /** Minimum overlap fraction of the smaller control to report. */
  readonly overlapRatio: number
}

/** A shared sub-pixel tolerance; layout rounding must not be a defect. */
export const DEFAULT_TOLERANCE = 2
/** Fraction of the smaller control's area that counts as a real overlap. */
export const DEFAULT_OVERLAP_RATIO = 0.2

/**
 * Convert one control frame from a window/system coordinate space to the
 * screenshot pixel space.
 *
 * The frame is in global screen logical coordinates; the screenshot is the
 * window scaled to its PNG size. Subtract the window origin, then scale by the
 * width and height ratios (which differ per window — measured 0.697 for VS Code,
 * 1.730 for System Settings — so there is no fixed ratio).
 *
 * @param frame - control frame in global logical coordinates.
 * @param window - window bounds `{ x, y, width, height }` in the same space.
 * @param shotWidth - screenshot PNG width.
 * @param shotHeight - screenshot PNG height.
 * @returns the rectangle in screenshot pixels.
 */
export function rectFromFrame(
  frame: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  window: { readonly x: number; readonly y: number; readonly width: number; readonly height: number },
  shotWidth: number,
  shotHeight: number,
): { x: number; y: number; width: number; height: number } {
  if (window.width <= 0 || window.height <= 0) return { x: 0, y: 0, width: 0, height: 0 }
  const scaleX = shotWidth / window.width
  const scaleY = shotHeight / window.height
  return {
    x: (frame.x - window.x) * scaleX,
    y: (frame.y - window.y) * scaleY,
    width: frame.width * scaleX,
    height: frame.height * scaleY,
  }
}

/**
 * Run the overflow probe over a control tree.
 *
 * @param nodes - controls in screenshot pixel space.
 * @param shotWidth - screenshot width.
 * @param shotHeight - screenshot height.
 * @param policy - role exclusions and tolerance.
 * @returns findings plus any nodes skipped for a stated reason.
 */
export function probeOverflow(
  nodes: readonly ControlNode[],
  shotWidth: number,
  shotHeight: number,
  policy: GeometryPolicy,
): ProbeReport {
  const findings: Finding[] = []
  const menu = new Set(policy.menuRoles)
  for (const node of nodes) {
    const r = node.rect
    if (r.width <= 0 || r.height <= 0) continue
    if (menu.has(node.role)) continue
    if (isFullFrame(r, shotWidth, shotHeight)) continue
    if (isScrollContainerChild(node, nodes)) continue
    const out = r.x < -policy.tolerance || r.y < -policy.tolerance
      || r.x + r.width > shotWidth + policy.tolerance
      || r.y + r.height > shotHeight + policy.tolerance
    if (!out) continue
    findings.push({
      probe: 'overflow',
      severity: node.interactive ? 'P0' : 'P1',
      title: node.interactive ? '可交互控件越出可视区域无法点击' : '控件越出可视区域',
      selector: node.label !== '' ? node.label : node.role,
      detail: {
        role: node.role,
        rect: `[${Math.round(r.x)},${Math.round(r.y)} ${Math.round(r.width)}x${Math.round(r.height)}]`,
        shot: `${shotWidth}x${shotHeight}`,
      },
    })
  }
  return { findings, inconclusive: [], truncated: 0 }
}

/**
 * Run the overlap probe over a control tree.
 *
 * Only interactive, non-parent/child controls are compared, so a container never
 * "overlaps" its own content.
 *
 * @param nodes - controls in screenshot pixel space.
 * @param policy - tolerance and overlap ratio.
 * @returns findings.
 */
export function probeOverlap(nodes: readonly ControlNode[], policy: GeometryPolicy): ProbeReport {
  const findings: Finding[] = []
  const interactive = nodes.filter((node) => node.interactive && node.rect.width > 0 && node.rect.height > 0)
  for (let i = 0; i < interactive.length; i += 1) {
    for (let j = i + 1; j < interactive.length; j += 1) {
      if (findings.length >= 20) break
      const a = interactive[i]
      const b = interactive[j]
      if (a === undefined || b === undefined) continue
      if (isAncestor(a, b, nodes) || isAncestor(b, a, nodes)) continue
      const width = Math.min(a.rect.x + a.rect.width, b.rect.x + b.rect.width) - Math.max(a.rect.x, b.rect.x)
      const height = Math.min(a.rect.y + a.rect.height, b.rect.y + b.rect.height) - Math.max(a.rect.y, b.rect.y)
      if (width <= 0 || height <= 0) continue
      const smaller = Math.min(a.rect.width * a.rect.height, b.rect.width * b.rect.height)
      if (smaller <= 0) continue
      const ratio = (width * height) / smaller
      if (ratio > policy.overlapRatio) {
        findings.push({
          probe: 'overlap',
          severity: 'P0',
          title: '两个可交互控件重叠',
          selector: a.label !== '' ? a.label : a.role,
          detail: {
            other: b.label !== '' ? b.label : b.role,
            ratio: Number(ratio.toFixed(3)),
          },
        })
      }
    }
  }
  return { findings, inconclusive: [], truncated: 0 }
}

/**
 * Build the structured inconclusive list for probes native platforms cannot decide.
 *
 * @param probes - the probe names to mark unable.
 * @param reason - why (same for all).
 * @returns one item per probe.
 */
export function inconclusiveFor(probes: readonly string[], reason: string): InconclusiveItem[] {
  return probes.map((probe) => ({ probe, reason, count: 1 }))
}

/**
 * Whether a rectangle covers the whole frame.
 *
 * @param r - the rectangle.
 * @param w - frame width.
 * @param h - frame height.
 * @returns whether it is a full-bleed container.
 */
function isFullFrame(
  r: { x: number; y: number; width: number; height: number },
  w: number,
  h: number,
): boolean {
  return r.x <= 0 && r.y <= 0 && r.x + r.width >= w && r.y + r.height >= h
}

/**
 * Whether a node is a child of a scrollable container.
 *
 * @param node - the node.
 * @param nodes - the whole tree.
 * @returns whether any ancestor is a scroll container.
 */
function isScrollContainerChild(node: ControlNode, nodes: readonly ControlNode[]): boolean {
  let parent = node.parentIndex
  const byIndex = new Map(nodes.map((entry) => [entry.index, entry]))
  let guard = 0
  while (parent !== undefined && guard < 64) {
    const ancestor = byIndex.get(parent)
    if (ancestor === undefined) return false
    if (ancestor.scrollContainer === true) return true
    parent = ancestor.parentIndex
    guard += 1
  }
  return false
}

/**
 * Whether one node is an ancestor of another via `parentIndex`.
 *
 * @param ancestorCandidate - the potential ancestor.
 * @param node - the node to walk up from.
 * @param nodes - the tree.
 * @returns whether `ancestorCandidate` is an ancestor of `node`.
 */
function isAncestor(ancestorCandidate: ControlNode, node: ControlNode, nodes: readonly ControlNode[]): boolean {
  const byIndex = new Map(nodes.map((entry) => [entry.index, entry]))
  let parent = node.parentIndex
  let guard = 0
  while (parent !== undefined && guard < 64) {
    if (parent === ancestorCandidate.index) return true
    const next = byIndex.get(parent)
    if (next === undefined) return false
    parent = next.parentIndex
    guard += 1
  }
  return false
}
