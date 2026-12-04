/**
 * Composition test: the conventions reach a real host through the two paths the
 * plugin claims, with no fakes.
 *
 * What this file exists to catch is a contract mismatch that a fake service
 * cannot show. `ctx.skills.register()` fills in `invocation` and `provider` but
 * NOT `source`, while `SkillRegistry.get()` validates `source` as a string — so
 * a skill registered without it lands in the catalog and then fails to load.
 * Measured against the real registry on 2026-12-04:
 *
 *   TypeError: loaded skill "stitch-design" source must be a string
 *
 * `tests/guidance.test.js` uses a fake `skills` service and therefore cannot
 * see this: the fake records the registration and never validates it. The same
 * shape applies to the toolset path — `guidance` is returned by this repo's own
 * `get_tools`, so only a mounted host proves it arrives intact.
 *
 * The host here is real throughout: cordis, `dsh-tools`'s ToolRuntime,
 * `dsh-system-prompt`, `dsh-skill`'s registry and `dsh-tool-toolsets`. Only the
 * network is stubbed, because a live Stitch key is the one dependency a test
 * must not need.
 *
 * @module @logictan/dsh-stitch-designer/tests/skill
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { Context } from '@deepseek-ai/cordis';
import { createScope } from '@deepseek-ai/dsh-scope';
import SkillRegistry from '@deepseek-ai/dsh-skill';
import SystemPrompt from '@deepseek-ai/dsh-system-prompt';
import ToolRuntime from '@deepseek-ai/dsh-tools';
import ToolsetsPlugin from '@logictan/dsh-tool-toolsets';

import { SKILL_NAME, STITCH_GUIDANCE } from '../src/guidance.js';
import { apply, inject, name as pluginName } from '../src/index.js';

/** The upstream `tools/list` catalog, reduced to what the bridge reads. */
const UPSTREAM = ['create_project', 'get_project', 'list_screens', 'generate_screen_from_text', 'edit_screens'].map(
  (raw) => ({ name: raw, description: raw, inputSchema: { type: 'object', properties: {} } }),
);

/** Stub `globalThis.fetch` for the plugin's two transports. */
function stubFetch() {
  const original = globalThis.fetch;
  globalThis.fetch = async (_url, init) => {
    const body = JSON.parse(init.body);
    if (body.method === 'tools/list') {
      return { ok: true, json: async () => ({ jsonrpc: '2.0', result: { tools: UPSTREAM } }) };
    }
    return { ok: true, json: async () => ({ jsonrpc: '2.0', result: { content: [{ type: 'text', text: '{}' }] } }) };
  };
  return () => {
    globalThis.fetch = original;
  };
}

/** Poll until `predicate` holds; the toolset is built from an async fetch. */
async function waitFor(label, predicate, timeoutMs = 2000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
  assert.fail(`${label} did not happen within ${timeoutMs}ms`);
}

/** Build a host with every service this plugin binds to, and mount it. */
async function host() {
  const restore = stubFetch();
  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(SkillRegistry);
  await ctx.plugin(ToolsetsPlugin);
  ctx.provide('credentials', { resolve: async () => ({ value: 'test-key' }) });
  await ctx.plugin({ name: pluginName, inject, apply });
  await waitFor('the stitch_design toolset', () =>
    ctx.toolsets.list().some((candidate) => candidate.name === 'stitch_design'),
  );
  return { ctx, restore };
}

/** Mint an agent-shaped scope the way `dsh-agent-loop` does. */
function mintAgent(service) {
  const agent = {};
  const scope = createScope(service.ownCtx, agent);
  agent.ctx = scope.ctx ?? scope;
  return agent;
}

test('the conventions are NOT a system-prompt section', async (t) => {
  // The cost this pins: as a section, every session in every repository paid
  // ~1,100 characters for rules it would never act on. Restoring it would be
  // invisible to any test that only checked the text still exists somewhere.
  const { ctx, restore } = await host();
  t.after(restore);

  const agent = mintAgent(ctx.toolsets);
  const assembly = await ctx.systemPrompt.assemble({ scope: agent });

  assert.ok(
    !assembly.sections.some((section) => String(section.name).includes('stitch')),
    'no stitch section may sit in the system prompt',
  );
  const text = assembly.sections.map((section) => section.text).join('\n');
  assert.doesNotMatch(text, /逐像素还原/, 'the conventions must not be paid for by every session');
});

test('the skill is listed AND its body loads from the real registry', async (t) => {
  // Listing alone is not enough, and that is exactly the trap: a skill
  // registered without `source` appears in the catalog and fails on load.
  const { ctx, restore } = await host();
  t.after(restore);

  const listed = await ctx.skills.list();
  assert.ok(
    listed.some((summary) => summary.name === SKILL_NAME),
    `the ${SKILL_NAME} skill must appear in the catalog`,
  );

  const loaded = await ctx.skills.get(SKILL_NAME);
  assert.ok(loaded !== undefined, `the ${SKILL_NAME} skill must load`);
  assert.equal(loaded.content, STITCH_GUIDANCE, 'the body is the conventions verbatim');
  assert.equal(typeof loaded.source, 'string', 'source must be a string or loading throws');
  assert.match(loaded.description, /Stitch/, 'the description routes the model here');
});

test('loading the toolset returns the conventions, and the rendered text carries them', async (t) => {
  // The path that covers "an agent is about to commission a screen": the rules
  // arrive with the tools rather than with the system prompt.
  const { ctx, restore } = await host();
  t.after(restore);

  const agent = mintAgent(ctx.toolsets);
  const catalog = ctx.tools.get('get_tools', agent);
  assert.ok(catalog !== undefined, 'the catalog tool resolves for the agent');

  const value = await catalog.execute({ toolset: 'stitch_design' }, { agent, signal: new AbortController().signal });
  assert.equal(value.guidance, STITCH_GUIDANCE, 'the toolset hands over the conventions verbatim');

  const rendered = catalog.output.render({ toolset: 'stitch_design' }, value).map((block) => block.text).join('\n');
  assert.match(rendered, /除动态数据外/, 'the review gate reaches the model');
  assert.match(rendered, /状态指示色/, 'the functional-style carve-out reaches the model');
  assert.match(rendered, /像素级还原/, 'the fidelity rule reaches the model');
});

test('a host without a skill registry keeps the Stitch tools', async (t) => {
  // `skills` in the plugin-level `inject` would make a missing registry skip
  // `apply` entirely — no tools, no skill, no warning. The nested inject costs
  // only the skill.
  const restore = stubFetch();
  t.after(restore);

  const ctx = new Context();
  await ctx.plugin(SystemPrompt);
  await ctx.plugin(ToolRuntime);
  await ctx.plugin(ToolsetsPlugin);
  ctx.provide('credentials', { resolve: async () => ({ value: 'test-key' }) });
  await ctx.plugin({ name: pluginName, inject, apply });

  await waitFor('the stitch_design toolset without a skill registry', () =>
    ctx.toolsets.list().some((candidate) => candidate.name === 'stitch_design'),
  );
  assert.equal(
    ctx.toolsets.list().find((candidate) => candidate.name === 'stitch_design').tools.length,
    UPSTREAM.length + 1,
    'the tools must register regardless of whether a skill registry exists',
  );
});
