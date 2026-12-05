/**
 * Form stress: three destructive inputs, measured rather than judged.
 *
 * Each mode answers one question that a screenshot cannot:
 *
 *  - `rapid-click` — does a second submission get through? The observable is the
 *    number of requests the page emitted, not "did it feel debounced".
 *  - `long-input` — what does the field actually keep? A field that silently
 *    truncates and one that rejects are different defects.
 *  - `empty-submit` — does an empty form still reach the network? A client-side
 *    block and a server-side 400 look identical in a screenshot.
 *
 * What is deliberately NOT decided here: whether an error message reads as
 * friendly. That is a judgement, it goes to the model with the text and the
 * screenshot, and pretending otherwise would put a guess in a P1 row.
 *
 * @module @logictan/dsh-ux-audit/stress
 */
import type { Page, Request } from 'playwright-core'

import type { Finding } from './probes.js'
import { resolveTarget } from './flow.js'
import type { ElementRef } from './browser.js'

/** The three stress modes. */
export type StressMode = 'rapid-click' | 'long-input' | 'empty-submit'

/**
 * What one stress run observed.
 *
 * A type alias, not an interface: the value travels inside a tool result and
 * must satisfy `JsonValue`, which an interface cannot (no implicit index
 * signature).
 */
export type StressObservation = {
  readonly mode: StressMode
  readonly clicks: number
  readonly requests: number
  readonly loadingObserved: boolean
  readonly disabledObserved: boolean
  readonly inputLength?: number
  readonly actualLength?: number
  readonly hasMaxlength?: boolean
  readonly truncatedSilently?: boolean
  readonly errorVisible?: boolean
  readonly errorText?: string
  readonly nativeValidationMessage?: string
}

/** Clicks per `rapid-click` run. */
const RAPID_CLICKS = 10

/** Milliseconds between two clicks; short enough to land inside a debounce window. */
const RAPID_GAP_MS = 40

/** Default characters for `long-input`. */
const LONG_INPUT_LENGTH = 2000

/**
 * Run one stress mode.
 *
 * @param page - the live page.
 * @param mode - which stress to apply.
 * @param selector - the control to stress.
 * @param elements - the run's last element table.
 * @param times - click count for `rapid-click`.
 * @param length - character count for `long-input`.
 * @returns the observation and the findings it supports.
 */
export async function runStress(
  page: Page,
  mode: StressMode,
  selector: string,
  elements: readonly ElementRef[],
  times?: number,
  length?: number,
): Promise<{ observation: StressObservation; findings: Finding[] }> {
  const requests: Request[] = []
  const record = (request: Request) => {
    if (request.resourceType() === 'xhr' || request.resourceType() === 'fetch') requests.push(request)
  }
  page.on('request', record)
  try {
    if (mode === 'rapid-click') return await rapidClick(page, selector, elements, times ?? RAPID_CLICKS, requests)
    if (mode === 'long-input') return await longInput(page, selector, elements, length ?? LONG_INPUT_LENGTH, requests)
    return await emptySubmit(page, selector, elements, requests)
  } finally {
    page.off('request', record)
  }
}

/**
 * Click a control faster than a debounce window and count what got through.
 *
 * @param page - the live page.
 * @param selector - the submit control.
 * @param elements - the run's last element table.
 * @param times - click count.
 * @param requests - the request accumulator.
 * @returns the observation and findings.
 */
async function rapidClick(
  page: Page,
  selector: string,
  elements: readonly ElementRef[],
  times: number,
  requests: Request[],
): Promise<{ observation: StressObservation; findings: Finding[] }> {
  const { locator } = await resolveTarget(page, selector, elements)
  let loadingObserved = false
  let disabledObserved = false
  let clicks = 0

  for (let attempt = 0; attempt < times; attempt += 1) {
    if (attempt > 0) await page.waitForTimeout(RAPID_GAP_MS)
    const state = await locator.evaluate((element) => ({
      disabled: element.hasAttribute('disabled') || element.getAttribute('aria-busy') === 'true',
      busy: element.getAttribute('aria-busy') === 'true'
        || document.querySelector('[role="progressbar"],[aria-busy="true"],.loading,.spinner') !== null,
    })).catch(() => ({ disabled: false, busy: false }))
    if (state.disabled) disabledObserved = true
    if (state.busy) loadingObserved = true
    await locator.click({ timeout: 5_000, force: true }).catch(() => {})
    clicks += 1
  }
  await page.waitForTimeout(500)

  const observation: StressObservation = {
    mode: 'rapid-click',
    clicks,
    requests: requests.length,
    loadingObserved,
    disabledObserved,
  }
  const findings: Finding[] = []
  if (requests.length > 1) {
    findings.push({
      probe: 'stress:rapid-click',
      severity: 'P0',
      title: '连点触发多次提交请求，缺少防抖或禁用态',
      selector,
      detail: { clicks, requests: requests.length, loadingObserved, disabledObserved },
    })
  } else if (requests.length === 1 && !loadingObserved && !disabledObserved) {
    findings.push({
      probe: 'stress:rapid-click',
      severity: 'P1',
      title: '提交期间没有 loading 或禁用反馈',
      selector,
      detail: { clicks, requests: requests.length },
    })
  }
  return { observation, findings }
}

/**
 * Type far more than a field expects and observe what it kept.
 *
 * @param page - the live page.
 * @param selector - the input.
 * @param elements - the run's last element table.
 * @param length - characters to type.
 * @param requests - the request accumulator.
 * @returns the observation and findings.
 */
async function longInput(
  page: Page,
  selector: string,
  elements: readonly ElementRef[],
  length: number,
  requests: Request[],
): Promise<{ observation: StressObservation; findings: Finding[] }> {
  const { locator } = await resolveTarget(page, selector, elements)
  const filler = 'A'.repeat(length) + '!@#$%^&*()_+<>"\';'
  await locator.fill(filler, { timeout: 10_000 })

  const state = await locator.evaluate((element) => {
    const input = element as HTMLInputElement | HTMLTextAreaElement
    return {
      actualLength: typeof input.value === 'string' ? input.value.length : 0,
      hasMaxlength: element.hasAttribute('maxlength'),
    }
  })

  const submit = page.getByRole('button', { name: /提交|保存|确定|submit|save/i })
  if (await submit.count() > 0) {
    await submit.first().click({ timeout: 5_000 }).catch(() => {})
    await page.waitForTimeout(500)
  }

  const feedback = await page.evaluate(() => {
    const nodes = Array.from(document.querySelectorAll('[role="alert"],[aria-live],.error,.error-message,.field-error'))
    const text = nodes.map((node) => (node.textContent ?? '').trim()).filter((value) => value !== '')
    return { errorVisible: text.length > 0, errorText: text.slice(0, 2).join(' | ').slice(0, 200) }
  })

  const truncatedSilently = state.actualLength < filler.length && !state.hasMaxlength
  const observation: StressObservation = {
    mode: 'long-input',
    clicks: 0,
    requests: requests.length,
    loadingObserved: false,
    disabledObserved: false,
    inputLength: filler.length,
    actualLength: state.actualLength,
    hasMaxlength: state.hasMaxlength,
    truncatedSilently,
    errorVisible: feedback.errorVisible,
    errorText: feedback.errorText,
  }
  const findings: Finding[] = []
  if (truncatedSilently) {
    findings.push({
      probe: 'stress:long-input',
      severity: 'P1',
      title: '超长输入被静默截断且没有字数提示',
      selector,
      detail: { typed: filler.length, kept: state.actualLength },
    })
  }
  return { observation, findings }
}

/**
 * Submit an empty required form and see whether it reached the network.
 *
 * @param page - the live page.
 * @param selector - the submit control.
 * @param elements - the run's last element table.
 * @param requests - the request accumulator.
 * @returns the observation and findings.
 */
async function emptySubmit(
  page: Page,
  selector: string,
  elements: readonly ElementRef[],
  requests: Request[],
): Promise<{ observation: StressObservation; findings: Finding[] }> {
  const cleared = await page.evaluate(() => {
    let clearedCount = 0
    for (const element of Array.from(document.querySelectorAll('input,textarea'))) {
      const input = element as HTMLInputElement | HTMLTextAreaElement
      if (input.type === 'hidden' || input.disabled) continue
      if (input.value === '') continue
      input.value = ''
      input.dispatchEvent(new Event('input', { bubbles: true }))
      input.dispatchEvent(new Event('change', { bubbles: true }))
      clearedCount += 1
    }
    return clearedCount
  })

  const { locator } = await resolveTarget(page, selector, elements)
  await locator.click({ timeout: 5_000 }).catch(() => {})
  await page.waitForTimeout(600)

  const state = await page.evaluate(() => {
    const invalid = document.querySelector('input:invalid,textarea:invalid,select:invalid') as HTMLInputElement | null
    const nodes = Array.from(document.querySelectorAll('[role="alert"],[aria-live],.error,.error-message,.field-error'))
    const text = nodes.map((node) => (node.textContent ?? '').trim()).filter((value) => value !== '')
    return {
      nativeValidationMessage: invalid?.validationMessage ?? '',
      errorVisible: text.length > 0,
      errorText: text.slice(0, 2).join(' | ').slice(0, 200),
    }
  })

  const observation: StressObservation = {
    mode: 'empty-submit',
    clicks: 1,
    requests: requests.length,
    loadingObserved: false,
    disabledObserved: false,
    errorVisible: state.errorVisible,
    errorText: state.errorText,
    nativeValidationMessage: state.nativeValidationMessage,
  }
  const findings: Finding[] = []
  if (requests.length > 0) {
    findings.push({
      probe: 'stress:empty-submit',
      severity: 'P0',
      title: '空必填表单仍然发出了提交请求',
      selector,
      detail: { clearedFields: cleared, requests: requests.length },
    })
  } else if (!state.errorVisible && state.nativeValidationMessage === '') {
    findings.push({
      probe: 'stress:empty-submit',
      severity: 'P1',
      title: '空表单提交被拦下但没有任何可见提示',
      selector,
      detail: { clearedFields: cleared },
    })
  }
  return { observation, findings }
}
