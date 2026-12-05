/**
 * scripts/ci-publish.mjs 的发布编排契约。
 *
 * 发布顺序是硬约束（子插件先于聚合包），但在同一层（谁都不依赖谁）可以同时发：
 * 每个新版本都要轮询到 registry 可解析，串行等待是发布步骤的主要耗时。这些测试用
 * 一个假的 npm 可执行文件走**真实的 spawn 路径**，从而验证顺序、并发、判重、失败
 * 即停和超时，而不依赖墙钟时间（并发用「握手」证明，不用耗时阈值）。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, chmod, rm, access } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { runPublish } from './ci-publish.mjs'

/**
 * 假 npm：按 args 模拟 `view <spec> version` 与 `publish --access public`。
 * 状态全部落在 state 目录的 control.json + published/ 标记 + calls.log 里。
 */
const FAKE_NPM = `#!/usr/bin/env node
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const state = process.env.FAKE_STATE_DIR
const control = JSON.parse(readFileSync(join(state, 'control.json'), 'utf8'))
const calls = join(state, 'calls.log')
const log = (line) => writeFileSync(calls, line + '\\n', { flag: 'a' })
const enc = (s) => s.replace(/[@/]/g, '_')
const splitSpec = (spec) => {
  const at = spec.lastIndexOf('@')
  return [spec.slice(0, at), spec.slice(at + 1)]
}
const args = process.argv.slice(2)

if (args[0] === 'view') {
  const [name] = splitSpec(args[1])
  log('view ' + args[1])
  // 永远解析不到（模拟 staged）：publish 会「成功」，但注册表始终不可见
  if ((control.neverResolvable ?? []).includes(name)) process.exit(1)
  if ((control.initiallyPublished ?? []).includes(name)) process.exit(0)
  const [, version] = splitSpec(args[1])
  if (existsSync(join(state, 'published', enc(name + '_' + version)))) process.exit(0)
  process.exit(1)
}

if (args[0] === 'publish') {
  const pkg = JSON.parse(readFileSync('package.json', 'utf8'))
  log('publish ' + pkg.name + '@' + pkg.version)
  mkdirSync(join(state, 'published'), { recursive: true })
  mkdirSync(join(state, 'started'), { recursive: true })
  writeFileSync(join(state, 'started', enc(pkg.name)), '')
  if ((control.publishFails ?? []).includes(pkg.name)) process.exit(1)
  // 握手：证明同层确实并发——若被串行调用，先跑的那个等不到同伴的 started 就会超时失败
  const peers = control.handshake ?? []
  if (peers.includes(pkg.name)) {
    const deadline = Date.now() + 2000
    while (Date.now() < deadline) {
      if (peers.every((p) => existsSync(join(state, 'started', enc(p))))) break
      await new Promise((r) => setTimeout(r, 10))
    }
    if (!peers.every((p) => existsSync(join(state, 'started', enc(p))))) {
      log('handshake-timeout ' + pkg.name)
      process.exit(1)
    }
  }
  writeFileSync(join(state, 'published', enc(pkg.name + '_' + pkg.version)), '')
  process.exit(0)
}

process.exit(2)
`

async function setup(spec, control) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-ci-publish-'))
  const state = join(root, 'state')
  await mkdir(state, { recursive: true })
  await writeFile(join(state, 'control.json'), JSON.stringify(control ?? {}))
  const npmBin = join(state, 'npm')
  await writeFile(npmBin, FAKE_NPM)
  await chmod(npmBin, 0o755)
  for (const [dir, pkg] of Object.entries(spec)) {
    const abs = join(root, 'packages', dir)
    await mkdir(abs, { recursive: true })
    await writeFile(join(abs, 'package.json'), JSON.stringify(pkg))
  }
  return { root, state, npmBin }
}

async function callsOf(state) {
  try {
    const text = await readFile(join(state, 'calls.log'), 'utf8')
    return text.trim().split('\n').filter(Boolean)
  } catch { return [] }
}

const entry = (root, dir, pkg) => ({ dir: join(root, 'packages', dir), name: pkg.name, version: pkg.version })

test('按层发布：被依赖方先于依赖方（下一层不早于上一层完成）', async () => {
  const a = { name: '@x/a', version: '1.0.0' }
  const b = { name: '@x/b', version: '1.0.0' }
  const { root, state, npmBin } = await setup({ a, b })
  try {
    await runPublish({
      root,
      levels: [[entry(root, 'a', a)], [entry(root, 'b', b)]],
      npmBin,
      pollIntervalMs: 10,
      timeoutMs: 500,
      env: { ...process.env, FAKE_STATE_DIR: state },
    })
    const calls = await callsOf(state)
    assert.ok(calls.includes('publish @x/a@1.0.0'))
    assert.ok(calls.includes('publish @x/b@1.0.0'))
    // a 的 publish 必须早于对 b 的任何 view（b 的层在 a 的层解析后才开始）
    assert.ok(
      calls.indexOf('publish @x/a@1.0.0') < calls.indexOf('view @x/b@1.0.0'),
      '聚合/依赖方只能在被依赖方上线后才处理',
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('同层并发：两个包同时在发（握手证明，不靠耗时阈值）', async () => {
  const a = { name: '@x/a', version: '1.0.0' }
  const b = { name: '@x/b', version: '1.0.0' }
  const { root, state, npmBin } = await setup(
    { a, b },
    { handshake: ['@x/a', '@x/b'] },
  )
  try {
    await runPublish({
      root,
      levels: [[entry(root, 'a', a), entry(root, 'b', b)]],
      npmBin,
      pollIntervalMs: 10,
      timeoutMs: 1000,
      env: { ...process.env, FAKE_STATE_DIR: state },
    })
    const calls = await callsOf(state)
    assert.ok(!calls.some((c) => c.startsWith('handshake-timeout')), '同层必须并发；串行会握手超时')
    assert.ok(calls.includes('publish @x/a@1.0.0'))
    assert.ok(calls.includes('publish @x/b@1.0.0'))
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('已上线版本判重跳过，不发也不轮询', async () => {
  const a = { name: '@x/a', version: '1.0.0' }
  const b = { name: '@x/b', version: '2.0.0' }
  const { root, state, npmBin } = await setup(
    { a, b },
    { initiallyPublished: ['@x/a'] },
  )
  try {
    await runPublish({
      root,
      levels: [[entry(root, 'a', a), entry(root, 'b', b)]],
      npmBin,
      pollIntervalMs: 10,
      timeoutMs: 500,
      env: { ...process.env, FAKE_STATE_DIR: state },
    })
    const calls = await callsOf(state)
    assert.ok(!calls.includes('publish @x/a@1.0.0'), '已发布的包不得再 publish')
    assert.ok(calls.includes('publish @x/b@2.0.0'), '新版本的包照常发布')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('publish 失败 → 整体 reject，且后续层不发布', async () => {
  const a = { name: '@x/a', version: '1.0.0' }
  const b = { name: '@x/b', version: '1.0.0' }
  const { root, state, npmBin } = await setup(
    { a, b },
    { publishFails: ['@x/a'] },
  )
  try {
    await assert.rejects(
      runPublish({
        root,
        levels: [[entry(root, 'a', a)], [entry(root, 'b', b)]],
        npmBin,
        pollIntervalMs: 10,
        timeoutMs: 500,
        env: { ...process.env, FAKE_STATE_DIR: state },
      }),
      /@x\/a/,
    )
    const calls = await callsOf(state)
    assert.ok(!calls.includes('publish @x/b@1.0.0'), '上一层失败时不得继续发布下一层')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('publish 成功但始终不可解析（staged）→ 超时 reject', async () => {
  const a = { name: '@x/a', version: '1.0.0' }
  const { root, state, npmBin } = await setup(
    { a },
    { neverResolvable: ['@x/a'] },
  )
  try {
    await assert.rejects(
      runPublish({
        root,
        levels: [[entry(root, 'a', a)]],
        npmBin,
        pollIntervalMs: 10,
        timeoutMs: 150,
        env: { ...process.env, FAKE_STATE_DIR: state },
      }),
      /resolvable|staged|@x\/a/i,
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})
