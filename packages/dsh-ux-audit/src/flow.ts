/**
 * The shared action layer: one locator strategy and one probe runner for web.
 *
 * `ux_act` (explore) and `ux_run_flow` (replay) differ only in who chooses the
 * next step. Keeping them on one executor is what makes a replayed flow
 * comparable to the exploration that produced it: the same element resolution,
 * the same probe set, the same findings.
 *
 * **Text-first locating, ambiguity is an error.** A flow written after one run
 * has to hit the same control on the next. `getByRole`/`getByText` survives a
 * class rename and a DOM reshuffle that a CSS selector does not; but a text
 * match with several candidates is a coin flip, and silently taking the first
 * would attribute a defect to the wrong component. So the count is checked
 * first, and the error names every candidate.
 *
 * This module only drives a DOM `Page`. Non-DOM drivers build their own locator
 * logic; the shared types (action/expectation/step outcome) live in `driver.ts`
 * so both sides agree on the shape.
 *
 * @module @logictan/dsh-ux-audit/flow
 */
import type { Page } from 'playwright-core'

import type {
  ActionResult,
  ElementRef,
  Expectation,
  Finding,
  ProbeName,
  ProbeReport,
} from './driver.js'

export type { ActionResult, Expectation }

/** How a target was addressed. */
export type TargetRef = number | string

/**
 * Resolve a target to a locator, refusing ambiguous text matches.
 *
 * @param page - the live page.
 * @param target - an element index from the last table, or text/CSS.
 * @param elements - the run's last element table, for index addressing.
 * @returns the locator plus the selector text used in findings.
 */
export async function resolveTarget(
  page: Page,
  target: TargetRef,
  elements: readonly ElementRef[],
): Promise<{ locator: ReturnType<Page['locator']>; label: string }> {
  if (typeof target === 'number') {
    const element = elements[target]
    if (element === undefined) {
      throw new Error(
        `ux_audit: element index ${target} is outside the last element table (0..${elements.length - 1}). `
        + 'Call ux_open or ux_act again to refresh the table.',
      )
    }
    const locator = elementLocator(page, element)
    if (await locator.count() === 0) {
      throw new Error(`ux_audit: element ${target} (${element.selector}) is no longer in the page; refresh the element table.`)
    }
    return { locator, label: `${element.selector} (${element.role} "${element.name}")` }
  }

  const byRole = page.getByRole('button', { name: target, exact: false })
  const roleCount = await byRole.count()
  if (roleCount === 1) return { locator: byRole, label: `role=button name~"${target}"` }
  if (roleCount > 1) {
    const fallback = await resolveFromTable(page, target, elements)
    if (fallback !== undefined) return fallback
    throw ambiguity(target, roleCount, 'role=button')
  }

  const byText = page.getByText(target, { exact: false })
  const textCount = await byText.count()
  if (textCount === 1) return { locator: byText, label: `text~"${target}"` }
  if (textCount > 1) {
    const fallback = await resolveFromTable(page, target, elements)
    if (fallback !== undefined) return fallback
    throw ambiguity(target, textCount, 'text')
  }

  const byCss = page.locator(target)
  const cssCount = await byCss.count()
  if (cssCount === 1) return { locator: byCss.first(), label: `css="${target}"` }
  if (cssCount > 1) throw ambiguity(target, cssCount, 'css')

  const fallback = await resolveFromTable(page, target, elements)
  if (fallback !== undefined) return fallback
  throw new Error(
    `ux_audit: nothing matched "${target}" as a button role, as text, or as a CSS selector. `
    + 'Address the element by index from the element table, or pass x/y coordinates for canvas/menu controls.',
  )
}

/**
 * The unique locator for one table element: its injected `ref` when present (a
 * single `[data-ux-idx="N"]`), else the readable but possibly non-unique selector.
 *
 * @param page - the live page.
 * @param element - the table row.
 * @returns a locator scoped to that one node.
 */
function elementLocator(page: Page, element: ElementRef): ReturnType<Page['locator']> {
  return page.locator(element.ref ?? element.selector).first()
}

/**
 * Fall back to the element table when a text target matches several nodes.
 *
 * A canvas node or a menu whose label repeats elsewhere cannot be pinned by
 * text, but the element table holds the specific addressable node. When exactly
 * one row's accessible name equals (or, failing that, contains) the target, its
 * ref clicks that node's geometric center deterministically; a still-ambiguous
 * table still raises the ambiguity error rather than guessing.
 *
 * @param page - the live page.
 * @param target - the text target.
 * @param elements - the run's last element table.
 * @returns the resolved locator, or undefined when the table cannot disambiguate.
 */
async function resolveFromTable(
  page: Page,
  target: string,
  elements: readonly ElementRef[],
): Promise<{ locator: ReturnType<Page['locator']>; label: string } | undefined> {
  const exact = elements.filter((element) => element.name === target)
  const candidates = exact.length > 0 ? exact : elements.filter((element) => element.name.includes(target))
  if (candidates.length !== 1) return undefined
  const element = candidates[0]
  if (element === undefined) return undefined
  const locator = elementLocator(page, element)
  if (await locator.count() === 0) return undefined
  return { locator, label: `${element.ref ?? element.selector} (${element.role} "${element.name}") via element table` }
}

/**
 * Build the ambiguity error, listing what matched.
 *
 * @param target - the requested target.
 * @param count - how many candidates matched.
 * @param strategy - which locator strategy produced them.
 * @returns the error to throw.
 */
function ambiguity(target: string, count: number, strategy: string): Error {
  return new Error(
    `ux_audit: "${target}" is ambiguous — ${count} elements matched by ${strategy}. `
    + 'Pass a more specific target or an element index from the element table; taking the first match would audit the wrong element.',
  )
}

/**
 * Perform one DOM action and report whether the page responded.
 *
 * @param page - the live page.
 * @param action - the action to take.
 * @param target - element index or text/CSS target; unused by `press`.
 * @param value - input text for `fill`, key name for `press`.
 * @param elements - the run's last element table.
 * @returns what was addressed and whether the page changed.
 */
export async function performAction(
  page: Page,
  action: 'click' | 'fill' | 'press' | 'scroll' | 'hover',
  target: TargetRef | undefined,
  value: string | undefined,
  elements: readonly ElementRef[],
): Promise<ActionResult> {
  const before = await page.content()
  if (action === 'press') {
    if (value === undefined || value === '') {
      throw new Error('ux_audit: press requires a key name, e.g. "Tab", "Enter" or "Escape".')
    }
    await page.keyboard.press(value)
    const after = await page.content()
    return { target: `key:${value}`, changed: before !== after }
  }

  if (target === undefined) throw new Error(`ux_audit: ${action} requires a target.`)
  const { locator, label } = await resolveTarget(page, target, elements)

  if (action === 'click') {
    await locator.click({ timeout: 10_000 })
  } else if (action === 'fill') {
    if (value === undefined) throw new Error('ux_audit: fill requires a value.')
    await locator.fill(value, { timeout: 10_000 })
  } else if (action === 'hover') {
    await locator.hover({ timeout: 10_000 })
  } else {
    await locator.scrollIntoViewIfNeeded({ timeout: 10_000 })
  }

  const after = await page.content()
  return { target: label, changed: before !== after }
}

/**
 * Check one expectation against the page.
 *
 * @param page - the live page.
 * @param expect - the expectation.
 * @param consoleErrorCount - console errors observed so far, for `noError`.
 * @returns undefined when satisfied, else why not.
 */
export async function checkExpectation(
  page: Page,
  expect: Expectation,
  consoleErrorCount: number,
): Promise<string | undefined> {
  if (expect.visible !== undefined) {
    const locator = page.getByText(expect.visible, { exact: false })
    const count = await locator.count()
    if (count === 0) return `expected "${expect.visible}" to be visible, but nothing matched`
  }
  if (expect.text !== undefined) {
    const body = await page.evaluate(() => document.body.innerText)
    if (!body.includes(expect.text)) return `expected page text to contain "${expect.text}"`
  }
  if (expect.url !== undefined) {
    const url = page.url()
    if (!url.includes(expect.url)) return `expected URL to contain "${expect.url}", got "${url}"`
  }
  if (expect.noError === true && consoleErrorCount > 0) {
    return `expected no console errors, but ${consoleErrorCount} occurred`
  }
  return undefined
}

/** One step of a replayable flow. */
export type FlowStep = {
  readonly name: string
  readonly action: 'goto' | 'viewport' | 'click' | 'fill' | 'press' | 'scroll' | 'hover' | 'hotkey' | 'swipe' | 'rotate' | 'wait' | 'assert'
  readonly url?: string
  readonly viewport?: 'desktop' | 'tablet' | 'mobile' | { readonly width: number; readonly height: number }
  readonly target?: string | number
  readonly value?: string
  readonly key?: string
  readonly keys?: readonly string[]
  readonly x?: number
  readonly y?: number
  readonly direction?: 'up' | 'down' | 'left' | 'right'
  readonly amount?: number
  readonly durationMs?: number
  readonly ms?: number
  readonly expect?: Expectation
  readonly probe?: readonly ProbeName[]
  readonly screenshot?: 'none' | 'viewport' | 'full'
  readonly refreshTree?: boolean
}

/**
 * What one executed step produced.
 *
 * A type alias, not an interface: the value travels inside a tool result and
 * must satisfy `JsonValue`.
 */
export type StepOutcome = {
  readonly index: number
  readonly name: string
  readonly ok: boolean
  readonly findings: Finding[]
  readonly inconclusive: { probe: string; reason: string; count: number }[]
  readonly shotPaths: string[]
  readonly reason?: string
}
