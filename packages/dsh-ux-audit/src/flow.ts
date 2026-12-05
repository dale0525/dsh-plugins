/**
 * The shared action layer: one locator strategy, one probe runner, two callers.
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
 * @module @logictan/dsh-ux-audit/flow
 */
import type { Page } from 'playwright-core'

import type { ElementRef } from './browser.js'
import { runDomProbes, runFocusProbe } from './probes.js'
import type { Finding, ProbeName, ProbeReport } from './probes.js'

/** One action a flow step or a direct `ux_act` call can perform. */
export type ActionName = 'click' | 'fill' | 'press' | 'scroll' | 'hover'

/** What one action resolved to and what changed. */
export interface ActionResult {
  readonly target: string
  readonly changed: boolean
}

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
    const locator = page.locator(element.selector).first()
    if (await locator.count() === 0) {
      throw new Error(`ux_audit: element ${target} (${element.selector}) is no longer in the page; refresh the element table.`)
    }
    return { locator, label: `${element.selector} (${element.role} "${element.name}")` }
  }

  const byRole = page.getByRole('button', { name: target, exact: false })
  const roleCount = await byRole.count()
  if (roleCount === 1) return { locator: byRole, label: `role=button name~"${target}"` }
  if (roleCount > 1) throw ambiguity(target, roleCount, 'role=button')

  const byText = page.getByText(target, { exact: false })
  const textCount = await byText.count()
  if (textCount === 1) return { locator: byText, label: `text~"${target}"` }
  if (textCount > 1) throw ambiguity(target, textCount, 'text')

  const byCss = page.locator(target)
  const cssCount = await byCss.count()
  if (cssCount === 1) return { locator: byCss.first(), label: `css="${target}"` }
  if (cssCount > 1) throw ambiguity(target, cssCount, 'css')
  throw new Error(
    `ux_audit: nothing matched "${target}" as a button role, as text, or as a CSS selector. `
    + 'Use ux_open to get the element table and address the element by index instead.',
  )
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
 * Perform one action and report whether the page responded.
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
  action: ActionName,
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
 * Run the requested probes against the current page state.
 *
 * `console` reads the run's accumulated events rather than the page; every
 * other probe evaluates in the page or drives the keyboard.
 *
 * @param page - the live page.
 * @param checks - the probes to run.
 * @param consoleFindings - the console findings already derived for this run.
 * @returns findings plus what could not be decided.
 */
export async function runProbes(
  page: Page,
  checks: readonly ProbeName[],
  consoleFindings: readonly Finding[],
): Promise<ProbeReport> {
  const findings: Finding[] = []
  const inconclusive: { probe: string; reason: string; count: number }[] = []
  let sequence: readonly string[] | undefined

  const domChecks = checks.filter((check) => check !== 'focus' && check !== 'console')
  if (domChecks.length > 0) {
    const report = await runDomProbes(page, domChecks)
    findings.push(...report.findings)
    inconclusive.push(...report.inconclusive)
  }
  if (checks.includes('focus')) {
    const report = await runFocusProbe(page)
    findings.push(...report.findings)
    inconclusive.push(...report.inconclusive)
    sequence = report.sequence
  }
  if (checks.includes('console')) {
    findings.push(...consoleFindings)
  }

  return {
    findings,
    inconclusive: sequence === undefined
      ? inconclusive
      : [...inconclusive, { probe: 'focus', reason: `Tab 序列：${sequence.join(' → ')}`, count: 1 }],
    truncated: 0,
  }
}

/** One step of a replayable flow. */
export type FlowStep = {
  readonly name: string
  readonly action: 'goto' | 'viewport' | ActionName | 'wait' | 'assert'
  readonly url?: string
  readonly viewport?: 'desktop' | 'mobile' | { readonly width: number; readonly height: number }
  readonly target?: string | number
  readonly value?: string
  readonly key?: string
  readonly ms?: number
  readonly expect?: Expectation
  readonly probe?: readonly ProbeName[]
  readonly screenshot?: 'none' | 'viewport' | 'full'
}

/** A post-condition a step must satisfy. */
export type Expectation = {
  readonly visible?: string
  readonly text?: string
  readonly url?: string
  readonly noError?: boolean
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
  readonly shotPaths: string[]
  readonly reason?: string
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
