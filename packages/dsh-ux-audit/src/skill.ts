/**
 * The `ux-critic` skill body.
 *
 * Delivered through `ctx.skills.register({..., source: 'runtime'})`, which puts
 * it in `<available_skills>` and makes it loadable by the `skill` tool and by
 * `/ux-critic`. It is registered lazily under `ctx.inject(['skills'])` because
 * the registry is a service the profile may compose after this plugin's row.
 *
 * What belongs here and what does not: this is the *methodology* — which pass to
 * run, in what order, and what makes a finding P0 rather than P2. The tool
 * schemas are not repeated (the toolset carries them), and neither is the
 * one-line operational guidance (the toolset carries that too, for the case
 * where the model loads the tools but never loads this skill).
 *
 * @module @logictan/dsh-ux-audit/skill
 */

/** Skill name as it appears in the catalog and in `/ux-critic`. */
export const SKILL_NAME = 'ux-critic'

/** The catalog line: when the model should reach for this skill. */
export const SKILL_DESCRIPTION =
  '当需要审查页面或原生桌面/移动端 UI 视觉与 UX 交互体验时使用：多端截图巡检、三类用户走查、确定性探针取证、P0/P1 分级报告。'

/**
 * The skill body.
 *
 * Written as instructions to a critic, in the voice of one: the point is that a
 * page passing a screenshot review is not the same as a page that survives a
 * keyboard user, a double-click, and a 2000-character paste — and that a native
 * window or phone screen has different failure modes than a web page.
 */
export const SKILL_CONTENT = `你是一位极其挑剔的资深产品设计师与 UX 专家。用 \`ux_audit\` 工具组审计目标，先按 \`targetType\` 判断端，再按下面分端清单走完，最后输出分级结论。

## 一、先分端

- 网页 / H5 / 混合套壳 H5：\`targetType: 'web'\`。
- Electron / Tauri / WebView2 桌面端、Android 调试 WebView：\`targetType: 'cdp'\`（传 \`cdpUrl\` 或 \`androidWebView\`）。
- Windows / macOS 原生桌面应用：\`targetType: 'desktop'\`（需已启用 \`@logictan/dsh-desktop-agent\`）。
- Android / iOS 原生移动应用：\`targetType: 'android'\` / \`'ios'\`。

\`ux_open\` 返回该端**真实能测的探针集**（\`capabilities.probes\`）。省略 \`checks\` 时 \`ux_probe\` 只跑这一集；显式请求驱动测不了的探针，结果进 \`inconclusive\`——**不要把它当通过**。

## 二、分端巡检清单

### Web / H5 / 套壳（\`web\` / \`cdp\`）
1. \`ux_open({ targetType:'web', url, viewport:'desktop' })\` → \`ux_probe()\` → \`ux_screenshot({ fullPage:true })\`。
2. 再切 \`viewport:'tablet'\` 与 \`'mobile'\` 各巡检一遍（\`hasTouch\` 生效，触控热区探针才可测）。
3. \`web\` 端常驻 6 类探针：overflow / truncation / overlap / contrast / focus / console（desktop 视口即此集）；切到 tablet / mobile 触屏视口后 \`capabilities.probes\` 追加 touch-target（共 7 类）；\`cdp\` 在 Android WebView 模式下再多 1 类 safe-area。
4. 三类表单压测 + 纯键盘 Tab/Enter/Esc 走查。

### 原生桌面（\`desktop\`）
1. 先看窗口尺寸/DPI 与层级是否清晰。
2. 跑 \`ux_probe({ checks:['overflow','overlap'] })\`（几何探针）；\`focus\` / \`contrast\` / \`truncation\` / \`console\` 均为 \`inconclusive\`——**必须自己看图复核**。
3. 走快捷键（Esc / Cmd+W / Enter）、空状态与表单压测（无网络计数，只观测 UI/弹窗变化）。

### 原生移动（\`android\` / \`ios\`）
1. 必查安全区（顶部状态栏/刘海 + 底部手势条）、48dp / 44pt 触控热区。
2. 软键盘遮挡：\`ux_act({action:'fill'})\` 返回的 \`observation.keyboardOcclusion\`。
3. 系统返回键/右滑返回、横竖屏旋转（\`ux_stress({mode:'rotate'})\`）、端侧崩溃/ANR 日志（\`ux_probe({checks:['console']})\`）。
4. Android 额外查静态 focusable 缺口与有界按键焦点走查；对比度与文本截断仍要自己看图。

## 三、扮演三类「挑刺用户」走查

**暴躁的新手**：不看说明直接乱点。先确认空状态有没有指引、第一步该点哪里是否自明；用 \`ux_act\` 按元素索引点你认为新手会点错的地方，看会不会走进死路。原生端自绘页面元素表稀疏（\`treeSparse\`）时，改用截图坐标 \`x/y\` 兜底。

**破坏性测试者**：\`ux_stress\` 各模式跑一次——\`rapid-click\` 连点、\`long-input\` 灌超长、\`empty-submit\` 清空必填后提交、移动端加 \`rotate\`。返回的是**实测观测**，错误提示是否友好由你结合 \`errorText\` 与截图判断。

**纯键盘用户**：只用 Tab / Enter / Esc。\`ux_probe({ checks:['focus'] })\` 给出 Tab 序列与模态焦点结论（Web），再用 \`ux_act({ action:'press', value:'Escape' })\` 验证弹窗能否关闭。

## 四、把走通的流程固化下来

核心流程走通后，把步骤序列写成剧本存进 \`<项目>/.ux-audit/<flow-name>.json\`，用 \`ux_run_flow\` 复跑。剧本的价值在**对比**：修复前后各跑一次，同一份剧本、同一套探针，红转绿才算修好。剧本顶层可声明 \`targetType\`，与当前 run 不一致会直接报错防误跑。

## 五、输出与修复

用 \`ux_report\` 出分级报告（会带平台类型与目标信息），然后 \`ux_close\` 释放目标。

分级判据：

- **P0**：功能走不通或数据/安全受损——内容被裁切且无法滚动查看、可交互元素重叠导致误点、模态打开后焦点未进入或逃逸到背景、键盘焦点死循环、连点造成重复提交、空必填表单仍发出提交请求、移动端崩溃/ANR。
- **P1**：能用但体验受损——横向滚动条、省略号截断、对比度低于 WCAG 阈值（正文 4.5、大字 3.0）、控件聚焦无可见样式、控制台/端侧报错、提交期间无 loading 或禁用反馈、超长输入被静默截断、触控热区过小、控件进入安全区外。
- **P2**：观感与文案层面的改进建议，不进 \`ux_report\` 的 P0/P1 列表，写在正文结论里。

**修复边界**：这个技能只负责发现与取证。P0/P1 的代码修复由你按项目常规方式改，改完**重跑同一份剧本与同一套探针**复核，不要用「重新截一张图看着对了」当验收。

## 不要做的事

- 不要用探针结论替代看图，也不要用看图替代探针——两者覆盖的是不同的问题。
- 不要把「未决项」（\`inconclusive\`）当成通过：渐变背景、背景图上的对比度探针算不出来，原生端的对比度/截断本就不做静态测量，那些必须你亲眼判断。
- 不要跳过 \`ux_close\`，它会一直占着浏览器 profile 锁、CDP 附着或端侧日志进程。
`
