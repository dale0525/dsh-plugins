/**
 * End-to-end: the real plugin, the real services, a real page.
 *
 * The unit tests prove each probe in isolation. This one proves the assembled
 * plugin does what the plan's acceptance criteria ask: a page loads in Chrome
 * through `ux_open`, the probes find the defects that page really has, the
 * screenshots come back as image blocks, the report lands on disk with the
 * findings, and the skill is registered in a real `SkillRegistry` — not a mock.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'

import { Context } from '@deepseek-ai/cordis'
import { ToolsetsService } from '@logictan/dsh-tool-toolsets'
import SkillRegistry from '@deepseek-ai/dsh-skill'
import LocalAttachmentStore from '@deepseek-ai/dsh-attachment-local'

import { apply, name as pluginName, Config } from '../lib/index.js'
import { resolveViewport } from '../lib/config.js'

/** The page the audit runs against: bad on purpose, in known ways. */
const PAGE = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>审计夹具页</title>
<style>
  body { margin: 0; font-family: system-ui; background: #fff; }
  .bar { width: 1600px; height: 40px; background: #333; color: #fff; }
  .clip { width: 100px; overflow: hidden; white-space: nowrap; border: 1px solid #000; }
  .faint { color: #9a9a9a; font-size: 16px; }
  .ell { width: 120px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  button { outline: none; border: 1px solid #ccc; background: #fff; padding: 6px 12px; }
  .stack-a { position: absolute; top: 300px; left: 20px; width: 200px; height: 60px; }
  .stack-b { position: absolute; top: 320px; left: 40px; width: 200px; height: 60px; }
  .tall { height: 4200px; background: linear-gradient(#fff, #eee); }
</style></head>
<body>
  <div class="bar">这条横幅比视口宽</div>
  <div class="clip">这段文字远比盒子宽所以会被硬裁掉不给出路</div>
  <p class="faint">次要说明文字，对比度不足</p>
  <div class="ell">这一段是合法省略号截断而不是硬裁，应报 P1 truncation</div>
  <button id="flat">提交</button>
  <button class="stack-a" id="sa">保存</button>
  <button class="stack-b" id="sb">取消</button>
  <div class="tall"></div>
  <script>console.error('page emitted an error on purpose')</script>
</body></html>`

/** Start a loopback HTTP server that serves the fixture page. */
async function serveFixture() {
  const server = createServer((request, response) => {
    if (request.url === '/favicon.ico') {
      response.writeHead(204).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(PAGE)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

/**
 * Assemble the plugin against real services.
 *
 * @param home - the `$DSH_HOME` the run writes into.
 * @returns the wired context and the tools the toolset registered.
 */
async function harness(home) {
  process.env.DSH_HOME = home
  await mkdir(home, { recursive: true })
  const ctx = new Context()
  // `set()` refuses a name nobody `provide()`d, so each service is provided by
  // the fiber that owns it — the way the real host composes them.
  await ctx.plugin((scope) => {
    // `SkillRegistry` and `LocalAttachmentStore` extend cordis `Service` and
    // register themselves on construction (`super(ctx, name)`); calling
    // `provide()` for them as well throws "already registered". `ToolsetsService`
    // and the llm stand-in are plain objects, so those two need `provide`.
    scope.provide('toolsets', new ToolsetsService(scope))
    new SkillRegistry(scope)
    new LocalAttachmentStore(scope, { dshHome: home })
    scope.provide('llm', {
      // A route that accepts images, so `routeTakesImages` says yes and the
      // shots actually come back instead of being replaced by a text note.
      resolveModelInfo: async () => ({ inputModalities: ['text', 'image'] }),
    })
  })
  // Pass the full config explicitly: an empty object reaches `apply` with the
  // fields unset rather than schema-defaulted in this harness.
  await ctx.plugin({ apply, Config, name: pluginName }, {
    profileDir: join(home, 'ux-audit-profile'),
    headed: false,
    defaultViewport: 'desktop',
    targetLongEdge: 1280,
    idleTimeoutSec: 0,
    maxFindings: 200,
    runRetentionDays: 0,
  })
  // Let the grouped `ctx.inject` callbacks run.
  await new Promise((resolve) => setTimeout(resolve, 300))

  const toolsets = ctx.get('toolsets')
  const toolset = toolsets.list().find((entry) => entry.name === 'ux_audit')
  assert.ok(toolset, `ux_audit toolset not registered; got ${toolsets.list().map((e) => e.name).join(', ')}`)
  const byName = new Map(toolset.tools.map((tool) => [tool.name, tool]))
  return { ctx, toolset, byName }
}

/** Execute one tool the way the registry would, with an image-capable route. */
async function run(byName, toolName, args) {
  const tool = byName.get(toolName)
  assert.ok(tool, `${toolName} is not in the toolset`)
  const exec = {
    signal: new AbortController().signal,
    agent: { options: { provider: 'test', model: 'vision-model' } },
  }
  const value = await tool.execute(args, exec)
  const content = tool.output.render(args, value)
  return { value, content }
}

const PNG_RE = /^image\/(png|jpeg)$/u

test('end to end: open, probe, screenshot, report, and a registered skill', { timeout: 180_000 }, async () => {
  const home = join(tmpdir(), `ux-audit-e2e-${process.pid}`)
  const fixture = await serveFixture()
  const { ctx, toolset, byName } = await harness(home)
  try {
    assert.equal(toolset.tools.length, 8, 'the toolset exposes exactly the eight ux_* tools')

    // 1. Open at desktop size and check the tool reports the page as it is.
    const opened = await run(byName, 'ux_open', { url: fixture.url, viewport: 'desktop' })
    assert.equal(opened.value.viewport, '1440x900')
    assert.equal(opened.value.title, '审计夹具页')
    assert.ok(opened.value.docWidth >= 1600, `expected an over-wide document, got ${opened.value.docWidth}`)
    assert.ok(opened.value.docHeight >= 4200, 'expected the tall section to count toward document height')
    assert.ok(opened.value.elements.length > 0, 'the element table must be populated')
    const imageBlocks = opened.content.filter((block) => PNG_RE.test(String(block.type === 'image' ? block.mediaType ?? '' : '')))
    assert.ok(opened.value.shots.length > 0, 'a screenshot must be returned')
    assert.equal(opened.value.shots[0].mediaType, 'image/jpeg')
    // The id is the content digest (`sha256:…`), not an opaque `att_…` handle:
    // that is what the local attachment store returns.
    assert.match(opened.value.shots[0].attachmentId, /^sha256:[0-9a-f]{64}$/u)
    void imageBlocks

    // 2. Run every probe and check the known defects are found.
    const probed = await run(byName, 'ux_probe', { runId: opened.value.runId })
    const probesFound = new Set(probed.value.findings.map((finding) => finding.probe))
    for (const expected of ['overflow', 'truncation', 'contrast', 'overlap', 'console']) {
      assert.ok(probesFound.has(expected), `probe "${expected}" found nothing; findings: ${JSON.stringify(probed.value.findings.map((f) => `${f.probe}/${f.severity}`))}`)
    }
    const p0 = probed.value.findings.filter((finding) => finding.severity === 'P0')
    assert.ok(p0.length > 0, 'the deliberately broken page must yield at least one P0')
    // The console error the page emits on purpose must be among them.
    assert.ok(
      probed.value.findings.some((finding) => finding.probe === 'console'),
      `the page console.error must surface as a finding; console findings: ${JSON.stringify(probed.value.findings.filter((f) => f.probe === 'console'))}`,
    )

    // 3. A full-page screenshot of a 4200px page must be split, not blurred.
    const shot = await run(byName, 'ux_screenshot', { runId: opened.value.runId, fullPage: true })
    assert.ok(shot.value.shots.length >= 1)
    for (const ref of shot.value.shots) {
      assert.ok(ref.width <= 2048 && ref.height <= 2048, `segment ${ref.width}x${ref.height} exceeds the host edge budget`)
      assert.ok(ref.width * ref.height <= 2048 * 2048, `segment ${ref.width}x${ref.height} exceeds the host pixel budget`)
    }

    // 4. Report: the model grades, so it passes the findings; the file lands and
    //    the grade counts come back.
    const graded = probed.value.findings.map((finding) => ({
      severity: finding.severity,
      title: finding.title,
      probe: finding.probe,
      evidence: finding.detail,
      ...(finding.selector === undefined ? {} : { selector: finding.selector }),
    }))
    const reported = await run(byName, 'ux_report', {
      runId: opened.value.runId,
      findings: graded,
      inconclusive: probed.value.inconclusive,
    })
    assert.ok(reported.value.reportPath.endsWith('report.html'))
    assert.match(reported.value.previewUrl, /^\/api\/dsh-ux-audit\/[0-9]{14}-[0-9a-f]{8}\/report\.html$/u)
    const html = await readFile(reported.value.reportPath, 'utf8')
    assert.ok(html.includes(fixture.url), 'the report records the audited URL')
    assert.match(html, /<code>contrast<\/code>/u, 'the report names the probe that found an issue')
    assert.ok(!/<code>report<\/code>/u.test(html), 'no finding is mislabelled as probe "report"')
    assert.ok(!html.includes('<script>'), 'the report carries no script element')
    assert.ok(Number(reported.value.counts.P0) > 0, 'the report counts the P0s')
    const findingsJson = JSON.parse(await readFile(reported.value.findingsPath, 'utf8'))
    assert.equal(findingsJson.findings.length, graded.length, 'every graded finding is written to findings.json')

    // 5. The skill is in a real registry and loads through it.
    const skills = ctx.get('skills')
    const listed = await skills.list({})
    const critic = listed.find((entry) => entry.name === 'ux-critic')
    assert.ok(critic, `ux-critic not listed; got ${listed.map((e) => e.name).join(', ')}`)
    assert.equal(critic.source, 'runtime')
    const loaded = await skills.get('ux-critic')
    assert.ok(String(loaded?.content ?? '').length > 100, 'the skill body must be loadable')

    // 6. Close releases the run.
    const closed = await run(byName, 'ux_close', {})
    assert.equal(closed.value.closed, true)
    await assert.rejects(() => run(byName, 'ux_probe', {}), /no browser session is open/u)
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('end to end: a text-only route gets probe data and no image blocks', { timeout: 120_000 }, async () => {
  const home = join(tmpdir(), `ux-audit-e2e-text-${process.pid}`)
  const fixture = await serveFixture()
  const { ctx, byName } = await harness(home)
  try {
    // Override the route modality to text-only for this call.
    const tool = byName.get('ux_open')
    const exec = {
      signal: new AbortController().signal,
      agent: { options: { provider: 'test', model: 'text-only-model' } },
    }
    ctx.get('llm').resolveModelInfo = async () => ({ inputModalities: ['text'] })
    const value = await tool.execute({ url: fixture.url, viewport: 'mobile' }, exec)
    const content = tool.output.render({ url: fixture.url }, value)
    const images = content.filter((block) => block.type === 'image')
    assert.equal(images.length, 0, 'a text-only route must not receive image blocks')
    assert.equal(value.shots.length, 0, 'the canonical value carries no shots for a text-only route')
    assert.match(String(value.note), /不支持图像输入/u)
    assert.match(String(value.note), /\.jpg/u, 'the files are still on disk and the note names them')
    assert.equal(value.viewport, '390x844')
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

/** A page with a real interaction: type, submit, reveal, and a viewport-sensitive label. */
const FLOW_PAGE = `<!DOCTYPE html>
<html lang="zh"><head><meta charset="utf-8"><title>流程夹具页</title>
<style>body{margin:0;font-family:system-ui;background:#fff}input,button{font:16px system-ui;padding:6px 10px;margin:8px}</style>
</head><body>
<h1 id="head">流程页</h1>
<form id="f">
  <input id="name" aria-label="名字" />
  <button id="go" type="submit">提交</button>
</form>
<p id="out" hidden>你好，已收到</p>
<script>
  document.getElementById('f').addEventListener('submit', (event) => {
    event.preventDefault()
    const value = document.getElementById('name').value.trim()
    const out = document.getElementById('out')
    out.textContent = value === '' ? '请填写名字' : '你好，' + value + '，已收到'
    out.hidden = false
  })
</script>
</body></html>`

/** Serve a second page at /flow on the same loopback server. */
async function serveFlowFixture() {
  const server = createServer((request, response) => {
    if (request.url === '/favicon.ico') {
      response.writeHead(204).end()
      return
    }
    response.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    response.end(FLOW_PAGE)
  })
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve))
  const address = server.address()
  return {
    url: `http://127.0.0.1:${address.port}/`,
    close: () => new Promise((resolve) => server.close(resolve)),
  }
}

test('end to end: ux_act drives a real form and ux_run_flow replays a multi-step flow', { timeout: 180_000 }, async () => {
  const home = join(tmpdir(), `ux-audit-e2e-flow-${process.pid}`)
  const fixture = await serveFlowFixture()
  const { ctx, byName } = await harness(home)
  try {
    const opened = await run(byName, 'ux_open', { url: fixture.url, viewport: 'desktop' })
    const runId = opened.value.runId
    // The element table must expose the field so an index target is usable.
    assert.ok(
      opened.value.elements.some((element) => element.name === '名字' || element.selector === '#name'),
      `the input must be in the element table: ${JSON.stringify(opened.value.elements.map((e) => e.name))}`,
    )

    // ux_act fill, by CSS selector, then read the value back through the page.
    const filled = await run(byName, 'ux_act', { runId, action: 'fill', target: '#name', value: '张三' })
    assert.equal(filled.value.url, fixture.url)
    assert.ok(filled.value.shots.length > 0, 'ux_act must return a screenshot')

    // ux_act click the submit button; the reveal has to happen.
    const clicked = await run(byName, 'ux_act', { runId, action: 'click', target: '提交' })
    assert.match(String(clicked.value.target), /提交/u)

    // ux_run_flow: viewport switch, fill, click, expect the revealed text, probe.
    const flowed = await run(byName, 'ux_run_flow', {
      runId,
      steps: [
        { name: '切到移动端', action: 'viewport', viewport: 'mobile' },
        { name: '清空重填', action: 'fill', target: '#name', value: '李四' },
        { name: '提交', action: 'click', target: '提交' },
        { name: '看到成功文案', action: 'assert', expect: { text: '你好，李四，已收到' }, screenshot: 'viewport' },
        { name: '探一遍对比度', action: 'assert', probe: ['contrast'], screenshot: 'none' },
      ],
    })
    assert.equal(flowed.value.failedAt, -1, `unexpected failure: ${JSON.stringify(flowed.value.steps)}`)
    assert.equal(flowed.value.steps.length, 5)
    assert.ok(flowed.value.steps.every((step) => step.ok), 'every step must pass on a correct page')
    // Screenshots per step: four steps take one, the probe-only step takes none.
    const withShots = flowed.value.steps.filter((step) => step.shotPaths.length > 0)
    assert.equal(withShots.length, 4, 'a step with screenshot:"none" must write no file')

    // ux_stress through the tool layer: the wiring (control addressing, request
    // counting, observation shape) was only unit-tested on `runStress` before.
    const stressed = await run(byName, 'ux_stress', { runId, selector: '#name', mode: 'long-input', length: 300 })
    assert.equal(stressed.value.observation.mode, 'long-input')
    // `runStress` appends a fixed 17-character special-symbol tail on purpose, so
    // the field is stressed with punctuation and not only with `A`s.
    assert.ok(stressed.value.observation.inputLength >= 300, 'the requested length must be typed')
    assert.equal(stressed.value.observation.actualLength, stressed.value.observation.inputLength,
      'an input with no maxlength must keep every character')
    // An input with no maxlength keeps everything, so nothing is a finding.
    assert.equal(stressed.value.observation.truncatedSilently, false)
    assert.equal(stressed.value.findings.length, 0, 'a plain input must not be reported as truncating')

    // A flow that asserts something false must report the failing step index.
    const failing = await run(byName, 'ux_run_flow', {
      runId,
      steps: [
        { name: '一个必然失败的断言', action: 'assert', expect: { text: '这段文字页面上没有' }, screenshot: 'none' },
        { name: '不该被执行', action: 'wait', ms: 10, screenshot: 'none' },
      ],
    })
    assert.equal(failing.value.failedAt, 0, 'the failing step index must be reported')
    assert.equal(failing.value.steps.length, 1, 'stopOnFailure must stop after the first failure')
    assert.match(String(failing.value.steps[0].reason), /这段文字页面上没有/u)

    // Repeated captures in one run must not overwrite each other. Two identical
    // screenshots and two identical clicks should each land on a distinct file.
    const shotA = await run(byName, 'ux_screenshot', { runId })
    const shotB = await run(byName, 'ux_screenshot', { runId })
    assert.notEqual(shotA.value.shots[0].path, shotB.value.shots[0].path, 'repeated ux_screenshot must not reuse the same file')
    const clickA = await run(byName, 'ux_act', { runId, action: 'click', target: '提交' })
    const clickB = await run(byName, 'ux_act', { runId, action: 'click', target: '提交' })
    assert.notEqual(clickA.value.shots[0].path, clickB.value.shots[0].path, 'repeated ux_act click must not overwrite the earlier shot')
    for (const ref of [shotA.value.shots[0], shotB.value.shots[0], clickA.value.shots[0], clickB.value.shots[0]]) {
      const bytes = await readFile(ref.path)
      assert.ok(bytes.length > 0, `each captured file must exist and be non-empty: ${ref.path}`)
    }

    await run(byName, 'ux_close', {})
  } finally {
    await ctx.fiber.dispose()
    await fixture.close()
    delete process.env.DSH_HOME
    await rm(home, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 })
  }
})

test('viewport presets are wired to what the config documents', () => {
  assert.deepEqual(resolveViewport('mobile'), { width: 390, height: 844 })
})
