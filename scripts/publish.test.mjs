/**
 * publish 计划解析测试：scripts/publish.mjs 的 resolvePublishPlan 契约。
 *
 * 发布顺序是硬约束：聚合包依赖子插件，子插件必须先上线，否则聚合包安装时
 * 解析不到依赖版本。顺序由 package.json 的 dependencies 边推导，不写死包名 ——
 * 后续新增子插件/聚合包时无需改本脚本。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import { existsSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

import { resolvePublishPlan, resolvePublishLevels, REPO_ROOT } from './publish.mjs'

/** 造一棵最小 packages/ 树：{ '<dir>': { name, version, dependencies?, private? } } */
async function fixture(spec) {
  const root = await mkdtemp(join(tmpdir(), 'dsh-publish-plan-'))
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'root', version: '0.0.0', private: true }))
  for (const [dir, pkg] of Object.entries(spec)) {
    const abs = join(root, 'packages', dir)
    await mkdir(abs, { recursive: true })
    await writeFile(join(abs, 'package.json'), JSON.stringify(pkg))
  }
  return root
}

test('真实仓库：子插件先于聚合包发布', () => {
  const plan = resolvePublishPlan(REPO_ROOT)
  const names = plan.map((p) => p.name)
  const position = new Map(names.map((name, index) => [name, index]))

  // 断言不变量而非写死清单：聚合包依赖谁，谁就必须排在它前面。新增子插件时
  // 本测试无需改动（清单会变，但「依赖方排在被依赖方之后」永远成立）。
  const aggregate = names.indexOf('@logictan/dsh-plugins-all')
  assert.ok(aggregate >= 0, '聚合包必须进入发布计划')
  const aggregateManifest = JSON.parse(
    readFileSync(join(REPO_ROOT, 'packages', 'all', 'package.json'), 'utf8'),
  )
  const internalDeps = Object.keys(aggregateManifest.dependencies ?? {})
  assert.ok(internalDeps.length > 0, '聚合包必须至少依赖一个子插件')
  for (const dep of internalDeps) {
    const depIndex = position.get(dep)
    assert.ok(depIndex !== undefined, `聚合包的依赖 ${dep} 必须出现在发布计划里`)
    assert.ok(depIndex < aggregate, `${dep} 必须先于聚合包发布（子插件 → 聚合包）`)
  }

  for (const p of plan) {
    assert.ok(p.version.length > 0, p.name + ' 必须有 version')
    assert.ok(p.dir.startsWith(join(REPO_ROOT, 'packages')), p.dir + ' 必须在 packages/ 下')
    assert.ok(existsSync(join(p.dir, 'package.json')), p.dir + ' 必须有 package.json')
  }
})

test('private 包被排除（根包与任何 private 成员）', async () => {
  const root = await fixture({
    child: { name: '@x/child', version: '1.0.0' },
    hidden: { name: '@x/hidden', version: '1.0.0', private: true },
  })
  try {
    const names = resolvePublishPlan(root).map((p) => p.name)
    assert.deepEqual(names, ['@x/child'], 'private:true 不得进入发布计划')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('按依赖拓扑排序，而非目录名/字母序', async () => {
  // 目录名 aaa 是聚合包、依赖 zzz 子插件：字母序会先发 aaa（错），拓扑必须 zzz 先
  const root = await fixture({
    aaa: { name: '@x/agg', version: '1.0.0', dependencies: { '@x/leaf': '^1.0.0' } },
    zzz: { name: '@x/leaf', version: '1.0.0' },
  })
  try {
    const names = resolvePublishPlan(root).map((p) => p.name)
    assert.deepEqual(names, ['@x/leaf', '@x/agg'], '依赖方必须排在被依赖方之后')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('多层依赖链按序；无依赖关系时按包名稳定排序', async () => {
  const root = await fixture({
    c: { name: '@x/c', version: '1.0.0' },
    a: { name: '@x/a', version: '1.0.0' },
    b: { name: '@x/b', version: '1.0.0', dependencies: { '@x/a': '^1.0.0' } },
  })
  try {
    const names = resolvePublishPlan(root).map((p) => p.name)
    assert.deepEqual(names, ['@x/a', '@x/b', '@x/c'], 'a 先于 b；a/b 与 c 之间按名排序')
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('外部依赖（非本仓库包）不构成顺序约束', async () => {
  const root = await fixture({
    one: { name: '@x/one', version: '1.0.0', dependencies: { lodash: '^4.0.0', 'js-yaml': '^5.0.0' } },
    two: { name: '@x/two', version: '1.0.0' },
  })
  try {
    const names = resolvePublishPlan(root).map((p) => p.name)
    assert.deepEqual(names, ['@x/one', '@x/two'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('循环依赖 → 抛错（不得静默给出错误顺序）', async () => {
  const root = await fixture({
    x: { name: '@x/x', version: '1.0.0', dependencies: { '@x/y': '^1.0.0' } },
    y: { name: '@x/y', version: '1.0.0', dependencies: { '@x/x': '^1.0.0' } },
  })
  try {
    assert.throws(() => resolvePublishPlan(root), /circular|cycle|循环/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('缺 name/version 的 package.json → 报错而非静默跳过', async () => {
  const root = await fixture({ broken: { description: 'no name or version' } })
  try {
    assert.throws(() => resolvePublishPlan(root), /name|version/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a peer dependency orders the publisher first, like a dependency does', async () => {
  // A shared UI package is consumed through `peerDependencies` — it is the
  // correct field for it, because pinning it as a hard dependency would install
  // a second physical copy next to the host's. But peer edges are still
  // install-time requirements: a consumer published before its peer makes the
  // registry resolution fail, and every consumer that follows fails with it.
  //
  // This is not hypothetical: the first release carrying
  // `@logictan/dsh-plugins-shared-client` put the shared package 13th while
  // five of its consumers sat ahead of it.
  const root = await fixture({
    consumer: { name: '@x/consumer', version: '1.0.0', peerDependencies: { '@x/shared': '^1.0.0' } },
    shared: { name: '@x/shared', version: '1.0.0' },
  })
  try {
    const names = resolvePublishPlan(root).map((p) => p.name)
    assert.deepEqual(names, ['@x/shared', '@x/consumer'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a peer pointing outside the workspace does not constrain the order', async () => {
  // React is the common case: a real peer, not a workspace package. Treating it
  // as an ordering edge would demand a plan entry that does not exist.
  const root = await fixture({
    ui: { name: '@x/ui', version: '1.0.0', peerDependencies: { react: '^18.0.0' } },
  })
  try {
    assert.deepEqual(resolvePublishPlan(root).map((p) => p.name), ['@x/ui'])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('a cycle through peer edges is still reported', async () => {
  const root = await fixture({
    a: { name: '@x/a', version: '1.0.0', peerDependencies: { '@x/b': '^1.0.0' } },
    b: { name: '@x/b', version: '1.0.0', peerDependencies: { '@x/a': '^1.0.0' } },
  })
  try {
    assert.throws(() => resolvePublishPlan(root), /circular|cycle|循环/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})

// --- resolvePublishLevels：同一层的包互不依赖，可并发发布 ---

test('真实仓库：每层包都晚于其所有 workspace 依赖的层，聚合包在最后一层', () => {
  const levels = resolvePublishLevels(REPO_ROOT)
  const levelOf = new Map()
  levels.forEach((level, index) => { for (const p of level) levelOf.set(p.name, index) })

  // 拓扑不变量：依赖方所在层严格晚于被依赖方。取任一包的 dependencies +
  // peerDependencies 里属于本仓库的部分来核对。
  for (const [index, level] of levels.entries()) {
    for (const p of level) {
      assert.equal(levelOf.get(p.name), index)
      const manifest = JSON.parse(readFileSync(join(p.dir, 'package.json'), 'utf8'))
      const internal = [
        ...Object.keys(manifest.dependencies ?? {}),
        ...Object.keys(manifest.peerDependencies ?? {}),
      ].filter((dep) => levelOf.has(dep))
      for (const dep of internal) {
        assert.ok(levelOf.get(dep) < index, `${dep} 必须在 ${p.name} 之前的一层（或其更早）`)
      }
    }
    // 层内按包名稳定排序，保证跨机器/多次运行顺序一致
    const names = level.map((p) => p.name)
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)))
  }
  assert.ok(levels.at(-1).some((p) => p.name === '@logictan/dsh-plugins-all'), '聚合包应在最后一层')
})

test('无依赖关系的多个包落在同一层（可并发）', async () => {
  const root = await fixture({
    a: { name: '@x/a', version: '1.0.0' },
    b: { name: '@x/b', version: '1.0.0' },
    c: { name: '@x/c', version: '1.0.0' },
  })
  try {
    const levels = resolvePublishLevels(root)
    assert.deepEqual(levels.map((l) => l.map((p) => p.name)), [['@x/a', '@x/b', '@x/c']])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('依赖链分层：叶子层先，聚合包在其后一层', async () => {
  // c → b → a：c 依赖 b，b 依赖 a
  const root = await fixture({
    a: { name: '@x/a', version: '1.0.0' },
    b: { name: '@x/b', version: '1.0.0', dependencies: { '@x/a': '^1.0.0' } },
    c: { name: '@x/c', version: '1.0.0', dependencies: { '@x/b': '^1.0.0' } },
    d: { name: '@x/d', version: '1.0.0' },
  })
  try {
    const names = resolvePublishLevels(root).map((l) => l.map((p) => p.name))
    // a 与 d 无依赖 → 同层；b 依赖 a → 第二层；c 依赖 b → 第三层
    assert.deepEqual(names, [['@x/a', '@x/d'], ['@x/b'], ['@x/c']])
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('peer 边同样决定层级（共享包在被消费者之前的一层）', async () => {
  const root = await fixture({
    consumer: { name: '@x/consumer', version: '1.0.0', peerDependencies: { '@x/shared': '^1.0.0' } },
    shared: { name: '@x/shared', version: '1.0.0' },
  })
  try {
    assert.deepEqual(
      resolvePublishLevels(root).map((l) => l.map((p) => p.name)),
      [['@x/shared'], ['@x/consumer']],
    )
  } finally { await rm(root, { recursive: true, force: true }) }
})

test('循环依赖 → resolvePublishLevels 也抛错', async () => {
  const root = await fixture({
    x: { name: '@x/x', version: '1.0.0', dependencies: { '@x/y': '^1.0.0' } },
    y: { name: '@x/y', version: '1.0.0', dependencies: { '@x/x': '^1.0.0' } },
  })
  try {
    assert.throws(() => resolvePublishLevels(root), /circular|cycle|循环/i)
  } finally { await rm(root, { recursive: true, force: true }) }
})
