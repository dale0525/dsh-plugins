/**
 * The Stitch design conventions, as the plugin announces them.
 *
 * These are **prose**, and deliberately so. "Did you use TailwindCSS?" and "is
 * this pixel-perfect?" have no computable predicate, so a validator for them
 * would be a lie — it would either pass everything or block correct work. They
 * are delivered the way this repository delivers every other non-computable
 * rule: as text the plugin owns, so the model reads it in every session without
 * anyone having to remember to ask.
 *
 * The one convention with a computable predicate — one code project owns one
 * Stitch project — is **not** here. It is enforced in `src/conventions.js`,
 * because a rule the model can silently break is not a rule. This file is only
 * the text.
 *
 * ## Where this text is delivered, and why it moved
 *
 * It used to be a `ctx.systemPrompt.section()`, which made every session in
 * every repository pay ~1,100 characters for rules it would never act on. It
 * now travels on two paths that each match when the rules actually matter:
 *
 *  - **The `stitch_design` toolset's `guidance`**, returned by `get_tools` at
 *    the moment an agent loads the Stitch tools. Commissioning a screen is
 *    exactly when these rules bind, and an agent that never designs anything
 *    pays nothing.
 *  - **An embedded skill (`stitch-design`)**, so the same rules are reachable
 *    when the work is implementing an already-exported
 *    `<project>/docs/design/<screenId>.html` and no Stitch tool is called at
 *    all. That path is why the skill exists rather than the toolset alone.
 *
 * The rules fall in two groups, and the split is the point: commissioning
 * governs what to ask Stitch for, implementation governs what the code does
 * with the result. A brief that over-specifies produces a screen no better than
 * hand-written code, and a screen containing what cannot be built is a defect
 * discovered only at implementation time — both are cheaper to prevent when the
 * model is told before it writes the prompt.
 *
 * @module @logictan/dsh-stitch-designer/guidance
 */

/** Name of the embedded skill carrying these rules. Kebab-case, model-facing. */
export const SKILL_NAME = 'stitch-design';

/** One-line routing description; this is what the skill catalog shows. */
export const SKILL_DESCRIPTION =
  'Commission UI screens from Google Stitch and implement them pixel for pixel. '
  + 'Use when a screen is to be designed or generated with Stitch, or when implementing an '
  + 'already-exported Stitch design (<project>/docs/design/<screenId>.html) as code.';

/**
 * What the model is told about Stitch, and about implementing its designs.
 *
 * Written for a reader who has just been handed a design and is about to write
 * code from it — the moment these rules matter and the only moment they can be
 * acted on.
 */
export const STITCH_GUIDANCE = [
  '用 Stitch 设计稿实现界面时，遵守以下规范：',
  '1. 一个代码项目只对应一个 Stitch 项目，对应关系记录在该代码项目根目录的 `.stitch.json`。继续沿用已记录的那个项目，不要为同一个代码项目再调 `create_project`——插件会直接报错拒绝，并告知已绑定的项目 id。记录指向的 Stitch 项目已被删除时，插件会自动清掉记录，可重新创建。',
  '2. 实现时使用 TailwindCSS，与 Stitch 生成设计稿的方式保持一致；除非该项目已有架构无法兼容 TailwindCSS，此时先说明是哪一处不兼容、为什么不兼容，再动手。',
  '3. 先导出 Stitch 的设计稿 HTML，照着它实现，尽可能做到像素级还原。设计稿 HTML 落在 `<项目>/docs/design/<screenId>.html`，应提交到版本库。凡实现需要与设计稿不一致的地方，先问用户并给出理由，不要自行偏离。',
  '',
  '下单给 Stitch 时，遵守以下规范：',
  '4. 提示词只说明三样东西：需要显示什么内容、用哪些已有组件，以及不需要显示什么（不要出现的模块、数据、交互）。布局、间距、装饰性配色、字体、动效等样式一律不写，让它自由发挥。把样式写死成一份详细规格，等于让它照着抄，产出的稿子不会比你自己写的更好。',
  '5. 有一类样式必须写进提示词：带功能语义、实现时不能改的样式。典型的是状态指示色（成功／警告／错误、在线／离线、必填标记），以及已有组件自带的尺寸或强调层级——它们表达信息，不是装饰，改掉就等于改需求。只点名这类样式要表达什么、在哪些元素上，不要借此扩写成整套视觉规格。',
  '6. 唯一需要交代整套样式的情况：实现必须与某个既有设计语言保持一致时（例如要求按 `@logictan/dsh-macos-theme` 出稿）。但只报名字没用，Stitch 不认识你的包名和主题名。要把那套语言实际长什么样告诉它：颜色取值、圆角、描边、字重与字号层级、间距密度、明暗关系。项目里已有设计系统说明（如主题包的设计系统文档或 Stitch 的 design system）就直接给原文，不要只给一个标识符。没有这种一致性要求时，不要指定任何设计语言。',
  '7. 下单前先看目标项目自己已经定了什么：设计文档与设计系统、状态色表、可复用的宿主组件与共享组件层。稿子要由这些组件拼出来，而不是重画一套长得像的；项目已有的视觉约定优先于你的临场发挥。要沿用项目里已存的设计系统时，先用 `mcp__stitch__get_project` 读出它的资产再改，不要凭空猜 `create_design_system` / `update_design_system` 的字段（schema 三层嵌套、字体枚举 68 个）。',
  '',
  '审核设计稿时，遵守以下规范：',
  '8. 设计稿最终要被逐像素还原，所以稿子里不得出现无法实现的功能和元素。写提示词时就假定它会被逐像素实现：不要许愿一个做不到的交互、一个实现不了的效果，或一份拿不到的数据。',
  '9. 出稿后先按这条审核，再动代码：**除动态数据外，设计稿必须能被逐像素还原**。动态数据指运行时才有的值（真实用户名、接口返回的列表、时间戳、图表数值），它们在稿里可以是示意内容。除此之外——结构、层级、间距、颜色、字体、圆角、描边、图标、文案、状态——都必须能在实现里照抄到位。发现做不到的结构或效果、编造的字段、拿不到的数据，不要带着问题进实现：先用 `edit_screens` 在原稿上改掉，改完把被取代的旧 id 清掉。',
  '10. 改设计稿尽量用 `edit_screens` 在原稿上改，不要重新 `generate_screen_from_text` 出一张新稿来替代它。同一份设计稿在项目里只保留一份：`edit_screens` 会生成新的 screen id 而不是原地覆盖，所以改完要把被取代的旧 id 用 `mcp__stitch__remove_screens_from_canvas` 从画布移除（传一个 id 就是删一张）。画布上只该有当前有效的那一稿，废弃的旧稿、试出来的变体稿都按这条清掉。移除不可撤销，删之前先确认哪些 id 已被取代。',
  '11. 先出明色（亮色）版。暗色只另外出一页，用来确定暗色下的配色 token（背景、表面、描边、文字、强调色各自的取值与层级）；不要为每一页都出暗色稿——那一页就够，其余页面靠它定的 token 在实现时一并给出。此后新增、修改、删除设计稿一律只针对明色版，不要再给暗色出稿。暗色不是把明色反相，而是同一套设计语言在暗色下的取值：颜色、描边、层级都要按暗色重新给，实现时两边共用同一套 token。',
].join('\n');
