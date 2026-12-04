/**
 * Tests for the design conventions and how they reach the model.
 *
 * The conventions are prose, so the only properties worth pinning are the ones
 * a refactor could silently break: that each rule is still in the text, and
 * that the text is delivered on the two paths that make it cheap to skip.
 *
 * That second half is the load-bearing one. The rules used to be a system-prompt
 * section, which every session paid for; they now ride the toolset's `guidance`
 * and an embedded skill. A refactor that quietly restored the section, or that
 * dropped the skill, would leave the rules either expensive or unreachable —
 * and neither would fail any test that only read the string.
 */
import test from 'node:test';
import assert from 'node:assert/strict';

const { SKILL_DESCRIPTION, SKILL_NAME, STITCH_GUIDANCE } = await import('../src/guidance.js');
const { apply, inject, name: pluginName } = await import('../src/index.js');

test('the conventions state the implementation rules', () => {
  // Each assertion is one rule, checked by the words that carry it rather than
  // by the whole string — the text should stay editable.
  assert.match(STITCH_GUIDANCE, /一个代码项目只对应一个 Stitch 项目/);
  assert.match(STITCH_GUIDANCE, /TailwindCSS/);
  assert.match(STITCH_GUIDANCE, /像素级还原/);
  assert.match(STITCH_GUIDANCE, /先问用户/);
  // The export location is a promise the reader will act on, so it is named.
  assert.match(STITCH_GUIDANCE, /docs\/design/);
});

test('the brief says what to show, what to omit, and what functional style to keep', () => {
  // A Stitch screen is only useful if the brief let the model design rather
  // than transcribe. These are the constraints the user set for how a screen
  // is commissioned, and each one changes what gets generated.
  assert.match(STITCH_GUIDANCE, /需要显示什么内容/, 'the brief states what to show');
  assert.match(STITCH_GUIDANCE, /不需要显示什么/, 'the brief also states what must be absent');
  assert.match(STITCH_GUIDANCE, /样式一律不写/, 'the brief must not fix layout, spacing or colour');
  assert.match(STITCH_GUIDANCE, /自由发挥/, 'the model must be left room to design');
  // The one carve-out from "no style in the brief": a style that carries
  // meaning cannot be left to the generator, because changing it changes the
  // requirement. Status colours are the case that made this explicit.
  assert.match(STITCH_GUIDANCE, /带功能语义/, 'functional style is the stated exception');
  assert.match(STITCH_GUIDANCE, /状态指示色/, 'status colour is the named example');
  assert.match(STITCH_GUIDANCE, /不要借此扩写成整套视觉规格/, 'the exception must not widen into a full spec');
  // Project-owned conventions outrank the model's own taste, and they are read
  // before the brief is written rather than discovered afterwards.
  assert.match(STITCH_GUIDANCE, /下单前先看目标项目自己已经定了什么/, 'project conventions are read first');
});

test('a screen is reviewed for pixel fidelity before any code is written', () => {
  // The review gate is the reason a bad screen never reaches the codebase: it
  // is cheap to regenerate a screen and expensive to discover mid-implementation
  // that a layout cannot be built.
  assert.match(STITCH_GUIDANCE, /无法实现/, 'the screen must not contain what the implementation cannot express');
  assert.match(STITCH_GUIDANCE, /除动态数据外/, 'the review states the dynamic-data carve-out');
  assert.match(STITCH_GUIDANCE, /必须能被逐像素还原/, 'the review states the standard itself');
  assert.match(STITCH_GUIDANCE, /出稿后先按这条审核，再动代码/, 'the review happens before implementation');
  assert.match(STITCH_GUIDANCE, /动态数据指运行时才有的值/, 'what counts as dynamic data is spelled out');
  assert.match(STITCH_GUIDANCE, /edit_screens/, 'a failing screen is revised rather than regenerated');
  assert.match(STITCH_GUIDANCE, /只保留一份/, 'the superseded version does not stay on the canvas');
  assert.match(STITCH_GUIDANCE, /remove_screens_from_canvas/, 'the superseded ids are the tool that clears them');
  assert.match(STITCH_GUIDANCE, /暗色只另外出一页/, 'dark is pinned by one token screen, not a per-screen variant');
  assert.match(STITCH_GUIDANCE, /只针对明色版/, 'later adds, edits and deletes touch only the light screens');
});

test('the conventions name a design language only as the exception', () => {
  // The default is no style constraint at all. Matching an existing visual
  // system is the one case where a whole style is specified — and a name alone
  // is not enough, because Stitch does not know our package or theme names.
  assert.match(STITCH_GUIDANCE, /唯一需要交代整套样式的情况/, 'the design-language rule is marked as an exception');
  assert.match(STITCH_GUIDANCE, /@logictan\/dsh-macos-theme/, 'the exception names the language to match');
  assert.match(STITCH_GUIDANCE, /只报名字没用/, 'a bare identifier cannot convey a visual language');
  assert.match(STITCH_GUIDANCE, /颜色取值/, 'the language is conveyed by its actual values');
  assert.match(STITCH_GUIDANCE, /没有这种一致性要求时，不要指定任何设计语言/, 'absent that constraint, nothing is named');
  assert.match(STITCH_GUIDANCE, /复用/, 'existing components are reused rather than redrawn');
});

test('apply registers the conventions as a skill and never as a prompt section', () => {
  // The cost this pins: the text used to be a system-prompt section, paid by
  // every session in every repository. Registering it again would be invisible
  // to any test that only checked the skill exists.
  const registered = [];
  const ctx = {
    get: () => undefined,
    toolsets: { register: () => () => {} },
    effect: (factory) => factory(),
    on: () => () => {},
    logger: { info() {}, warn() {} },
    inject: (names, run) => {
      registered.push(names);
      run({
        get: (name) => (name === 'skills' ? { register: (skill) => (registered.push(skill), () => {}) } : { register: () => () => {} }),
        effect: (factory) => factory(),
        logger: { info() {}, warn() {} },
        on: () => () => {},
      });
    },
  };

  apply(ctx);

  assert.ok(
    !registered.some((entry) => Array.isArray(entry) && entry.includes('systemPrompt')),
    'the conventions must not be announced as a system-prompt section',
  );
  const skill = registered.find((entry) => !Array.isArray(entry) && entry.name === SKILL_NAME);
  assert.ok(skill !== undefined, `the ${SKILL_NAME} skill must be registered`);
  assert.equal(skill.content, STITCH_GUIDANCE);
  assert.equal(skill.description, SKILL_DESCRIPTION);
  // `source` is NOT defaulted by `skills.register()` — it fills in `invocation`
  // and `provider` only — while `get()` validates it as a string. Omitting it
  // registers a catalog entry whose body cannot be loaded: measured against the
  // real registry on 2026-12-04, `TypeError: loaded skill "stitch-design"
  // source must be a string`.
  assert.equal(skill.source, 'runtime');
});

test('a host without a skills service still gets the Stitch tools', () => {
  // The failure this pins: putting `skills` in the plugin-level `inject` would
  // make a missing registry skip `apply` entirely — no tools, no skill, no
  // warning. The nested `inject` costs only the skill.
  const injected = [];
  const ctx = {
    get: () => undefined,
    toolsets: { register: () => () => {} },
    effect: (factory) => factory(),
    on: () => () => {},
    logger: { info() {}, warn() {} },
    inject: (names, run) => {
      injected.push(names);
      if (names.includes('skills')) return;
      run({
        get: () => ({ register: () => () => {} }),
        effect: (factory) => factory(),
        logger: { info() {}, warn() {} },
        on: () => () => {},
      });
    },
  };

  assert.doesNotThrow(() => apply(ctx));
  assert.deepEqual(injected, [['toolsets', 'credentials'], ['skills']]);
});
