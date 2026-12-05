# dsh-ux-audit 子插件方案（Playwright 确定性探针 + 主模型多模态评审）

> 状态：**v1 已实现落地**（`packages/dsh-ux-audit`，8 个工具 / 6 类探针 / 56 条测试，全仓四门禁通过），本文件冻结 v1 范围作为历史基线。用户已就八个分叉逐项拍板（见「已裁定决策」）。三层扩展方案见 [2026-12-05-dsh-ux-audit-cross-platform.md](./2026-12-05-dsh-ux-audit-cross-platform.md)。
> 承重假设：**UX 审计里只有「美学判断」需要视觉智能，其余全部是确定性探针**，而 DSH 主 Agent 本身是多模态的——因此不引入第二套 VLM，也不引入 Midscene 运行时。

## 背景与目标

### 问题

DSH 现有两个界面自动化插件都**不产出可供主模型直接看的证据**：

- `@logictan/dsh-browser-agent` 只暴露 `browser_agent({url, goal})`，返回结构化 trace。README 的 Scope 一节把 `screenshots` 明确列为 out of scope；源码里没有 `setViewportSize`、没有 `page.on('console'|'pageerror')`、没有 HTML 报告。它的决策主脑是外部 TypeSafe `/v1/systemone`，不是 `ctx.llm`。
- `@logictan/dsh-desktop-agent` 走纯 `ctx.llm` + 截图，但截图只喂给它自己的决策循环，`render` 同样只回 JSON 文本。

两者都是「一次性整段委托」形态，刻意把几十步截图隔离在工具内部以免灌爆主上下文。这个设计对「按目标把事做完」是对的，对「把页面上的 UI/UX 摩擦点挑出来并给出证据」不够——审计的价值在证据本身。

### 目标

1. 让主 Agent 能对一个页面做**双端视觉巡检**（桌面 1440×900 / 移动 390×844），直接看到截图做美学判断。
2. 把「溢出、遮挡、折行、水平滚动条、对比度、焦点顺序、console 报错、狂点无防抖」这些**有可计算谓词**的检查做成确定性探针，不交给模型猜。
3. 按 P0/P1/P2 分级产出报告与可打开的 HTML 回放，复验后再交付。
4. 零第二把 Key：视觉判断由主模型完成，不配任何 VLM 凭据也能跑。
5. 用户无需任何准备动作：插件自启独立 Chrome profile，登录态跨次持久。

## 范围

### v1 交付

1. 新子包 `packages/dsh-ux-audit`，自制形态（不 fork、无 `upstream.json`）。
2. 懒加载工具组 `ux_audit`，八个工具（见「工具表」），全部按需注册，不常驻 schema。
3. 运行时技能 `ux-critic`，经 `ctx.skills.register` 注入 `<available_skills>`。
4. 浏览器层：`playwright-core` + `channel: 'chrome'` 自启系统 Chrome，`launchPersistentContext` 使用独立 profile 目录。
5. 确定性探针集合（见「探针清单」），其中焦点序列、对比度、狂点计数已在本机实测通过。
6. 截图：默认长边降采样，支持视口 / 全页 / 局部原尺寸三种模式。
7. 产物目录 + `report.html` + `findings.json`，经 `webServer.register` 提供预览链接。
8. 插件页配置卡（`Config` schema + 客户端半边）。
9. 可复跑流程剧本 `ux_run_flow(steps)`：一次调用按步骤跑完、逐步骤截图与探针，供回归时重复执行。

### v1 不做

1. **不引入 Midscene 运行时**（不装 `@midscene/web`，不配 `MIDSCENE_MODEL_*`）。只借鉴其 SKILL.md 编排形态与报告产物约定。
2. **不做 axe-core 全量无障碍审计**。v1 只查焦点序列与视觉对比度两项，其余 a11y 规则不查。
3. **不自动修改被测项目代码**。插件只产出分级报告与复验截图，修复由主 Agent 用常规编辑能力完成。
4. **不内置「自然语言生成流程」能力**。流程剧本由主模型首次走查后写定并落盘，之后按剧本复跑；插件不负责从一段自然语言自动推导剧本。
5. 不做实时录制、不做性能 profiling、不做跨浏览器（Firefox/Safari）矩阵。

## 调研证据

### Midscene Skills 的真实形态

**已验证事实**（核实于 2026-12-05，`@midscene/web` / `core` / `cli` / `test` 均 1.19.0）：

- `https://www.midscenejs.com/zh/skills` 介绍的是「Agent Skill 说明文件（SKILL.md）＋ 各平台 npm CLI」的组合，**不是库，也不是 MCP**。仓库 `https://github.com/web-infra-dev/midscene-skills` 共 6 个 skill：`browser`、`computer-automation`、`android-automation`、`ios-automation`、`harmony-automation`、`vitest-midscene-e2e`。没有独立 bridge skill——Chrome Bridge 是 `browser` skill 的 `--bridge` 模式。
- CLI 会话可持久：默认 Puppeteer 模式 spawn 一只 detached Chrome，把 WS endpoint 与 targetId 写到 `/tmp/midscene-puppeteer-endpoint`、`/tmp/midscene-puppeteer-target-id`，后续命令复用同一浏览器与标签页。
- **CLI 硬编码 `--headless=new`**；`@midscene/web` 的参数解析器只认 `--bridge`、`--cdp`、`--viewport-width/height`，**没有 `--headed`**。
- 视口默认 1440×800，`--viewport-*` 仅 Puppeteer 模式可用。
- 截图固定 `page.screenshot({type:'jpeg', quality:90})`，**只有当前视口，无 `fullPage` 选项**。
- **CLI 无 `evaluate`、无 `query`**：`evaluateJavaScript` 只在 SDK；CLI 公共工具只有 `take_screenshot / act / assert`。
- **强依赖 VLM**：`MIDSCENE_MODEL_API_KEY / NAME / BASE_URL / FAMILY` 四项缺一不可，连 `keyboardpress` 这种不走向量定位的调用也会校验模型配置。
- **MCP 已下线**：`https://www.midscenejs.com/zh/mcp.md` 明确停止发布 MCP server。

**缺口（未证实）**：官方文档全文检索「遥测 / telemetry / analytics」零命中，属「未查到」而非「确认没有」；web 侧是否实现 `getUITree()` 未验证。

### Midscene 不做本插件核心的理由

三条，任一条都足以否决：

1. **CLI 形态做不全审计**。ux-critic 需要的溢出检测、水平滚动条、焦点顺序、console 报错、全页截图、狂点循环，CLI 一样都做不到——它没有 `evaluate`，截图只有视口。
2. **SDK 形态仍然要第二把 Key**。`AgentOpt.modelConfig` 可注入，但注入的仍是一个 OpenAI 兼容端点。宿主 `LlmProviderInfo` 只有 `{id, name}`，`LlmConfigurableProvider` 只给 `defaultBaseURL` / `baseURLEnv` / `nativeAuth.env` 这类**变量名**，不暴露明文 endpoint 与 key；要用 `ctx.llm` 就得在插件里起一个本地 OpenAI 兼容 shim 转发，而 Midscene 对响应格式（JSON 提取、坐标归一化）有内部假设，grounding 质量完全不可控。
3. **它的核心价值在这里是冗余的**。Midscene 的独特能力是「自然语言 → 视觉 grounding → 精确坐标」。主模型拿到截图（image 块）+ 带索引的元素表，同样能说「点索引 7」，而且这个闭环本仓库已经跑通过（`dsh-desktop-agent` 的视觉通道、`dsh-browser-agent` 的元素表）。

**结论**：借鉴其方法论（SKILL.md 编排、截图→决策→下一步、HTML 回放报告），不引入其运行时。

### DSH 宿主扩展能力（本机源码复验）

| 能力 | 结论 | 证据 |
| --- | --- | --- |
| 懒加载工具组 | `ctx.toolsets.register({name, description, tools, guidance?})`，组内 schema 只在 `get_tools` 后进入调用者 scope | `packages/dsh-tool-toolsets/index.mjs:77-87`；magpie 用法 `packages/dsh-magpie-image/src/index.js:98-111` |
| 插件注入技能 | `ctx.skills.register({name, description, content, source:'runtime'})` 进入 `<available_skills>`，可被 `skill` 工具与 `/name` 加载 | `dsh-skill/lib/types/index.d.ts:78,257`；先例 `packages/dsh-stitch-designer/src/index.js:305-322` |
| `source` 必须显式 | 漏传 `source` 会「目录里有、加载时炸」：`TypeError: loaded skill "..." source must be a string` | `packages/dsh-stitch-designer/src/index.js:313-318` 注释中的实测记录 |
| 工具回图片 | `output.render` 返回 `[{type:'text'},{type:'image',attachment}]`，先把 bytes 经 `ctx.attachments.saveImage` 落成 durable 引用 | `dsh-tool-fs/lib/index.js:966-975`、`:1006`、`:1027` |
| 图像路由门控 | 当前路由 `inputModalities` 不含 `image` 时，宿主把图像改写成占位文本，模型会「对着空气自信作答」 | `dsh-tool-fs/lib/index.js:909-917`；`dsh-desktop-agent/src/route.js` 同款判断 |
| 自定义 HTTP 路由 | `webServer.register({kind:'prefix'|'exact', path, handler})`，必须每请求过 `connection.requestRejection` 信任围栏 | `dsh-host-webserver/lib/types/index.d.ts:34-40,174`；范例 `packages/dsh-magpie-image/src/routes.js` |
| 模型复用 | `ctx.llm.stream` / `resolveModelInfo` 可用；**不暴露** provider baseURL 与 apiKey | `dsh-llm/lib/types/types.d.ts:205-264` |
| 图像尺寸上限 | `maxImageDimension` 默认 8192、`maxImagePixels` 64e6、`maxImageBytes` 20MB；归一化后 `4MB` / `2048²` | `dsh-attachment-local/lib/index.js:912-916,999-1003` |

### Playwright 能力本机实测

环境：macOS，系统 Chrome `158.0.8127.108`，`playwright-core@1.63.0`（`packages/dsh-browser-agent/node_modules` 内已有，未额外下载浏览器）。

| 探针 | 结果 |
| --- | --- |
| `chromium.launch({channel:'chrome', headless:true})` | 成功，零二进制下载 |
| `launchPersistentContext(dir, {channel:'chrome', headless:true, viewport})` | 成功，返回 1 个 page |
| `page.screenshot({fullPage:true})` | 成功，内容溢出页面 9343 bytes |
| 横向溢出度量 `scrollWidth=1600 > clientWidth=1440` | 成功 |
| Tab 焦点序列 `press('Tab')×5` + `document.activeElement` | 普通页得到 `['a','b','c','BODY','a']`（原生行为走完序列自然回到 `BODY`）；含 `tabindex="-1"` 得到 `['x','z','x']`（原生 Tab 自动跳过 `-1`） |
| 合法省略号截断 `overflow:hidden; text-overflow:ellipsis` | `scrollWidth=304 > clientWidth=120` 且 `overflowX="hidden"`，须在 `overflow` 探针中显式排除 `ellipsis` 防 P0/P1 冲突 |
| 对比度计算（`getComputedStyle` + WCAG 相对亮度） | 显式背景 `#9a9a9a` on `#fff` = **2.81**；子元素无自设背景时 `backgroundColor` 为 `rgba(0, 0, 0, 0)`，渐变场景 `backgroundImage` 非 `none` 而 `backgroundColor` 透明——须沿祖先链做 alpha 合成并跳过背景图/渐变 |
| 狂点计数 `locator.click()` × 10 并发 | 页面计数 = 10，可检测缺失防抖 |
| CDP `Page.captureScreenshot` 带 `clip.scale` | `scale:0.75` → 1080×675；`scale:1` → 1440×900；6 屏长页 `scrollHeight=5406` 在 `scale:0.75` 下达 4,379,400 px，超宿主 `2048²`（4,194,304 px）归一化上限，证明分段必须同时受像素预算约束 |

最后一条是「默认降采样」方案的技术基础：不需要 `sharp` 之类的依赖，CDP 原生支持。

## 架构

### 组成

沿用 `templates/plugin` 范式：宿主半边用 TypeScript（参与 `pnpm typecheck`），浏览器半边用客户端模块协议 `src/client.js`，`build.mjs` 编译宿主半边并拷贝 `client.js` 到 `lib/`。

```
packages/dsh-ux-audit/
├── cordis.patch.yml          # 单行 bare package 名，行 id = ux-audit
├── package.json              # playwright-core 为普通 dependency；声明 prepare/prepack 与 dsh.client
├── tsconfig.json             # 宿主半边类型校验，纳入 pnpm typecheck
├── build.mjs                 # tsc 编译 src/*.ts → lib/，拷贝 src/client.js → lib/client.js
├── README.md                 # 面向人：装什么、怎么用、边界
└── src/
    ├── index.ts              # 宿主半边：分组 ctx.inject 注册工具组、技能、路由、Config
    ├── config.ts             # Config schema（schemastery，全字段 .volatile()）
    ├── browser.ts            # launchPersistentContext / profile 互斥锁 / 空闲回收 / console 监听
    ├── tools.ts              # 八个 defineTool 定义 + toolset guidance
    ├── probes.ts             # DOM 注入自包含探针 + Tab 键盘驱动采集
    ├── flow.ts               # ux_run_flow 执行层（与薄工具共用动作与探针内核）
    ├── shots.ts              # 截图 + 动态长边缩放 + 像素/尺寸分段 + attachment 落盘
    ├── report.ts             # findings → 全量转义 report.html / findings.json + 过期清理
    ├── skill.ts              # ux-critic 技能正文
    ├── routes.ts             # 报告与截图预览路由（信任围栏 + CSP + 路径边界校验）
    └── client.js             # 配置卡（entry id 等于 @logictan/dsh-ux-audit）
```

**宿主服务分组注入**：不声明插件顶层 `export const inject`，改为在 `apply(ctx)` 中按能力独立延后注入：
- `ctx.inject(['toolsets', 'attachments'], ...)` 注册 `ux_audit` 工具组（无 `attachments` 时不挂载）；
- `ctx.inject(['skills'], ...)` 注册运行时技能 `ux-critic`；
- `ctx.inject(['webServer'], ...)` 注册 `/api/dsh-ux-audit` 前缀路由；路由 handler 内按请求通过 `ctx.get('connection')` 现取信任围栏，绝不把 `connection` 写入 `inject` 或在路由内做属性读。

### 浏览器层

`chromium.launchPersistentContext(<profileDir>, { channel:'chrome', headless, viewport, args })`。

- `profileDir` 配置默认值为空串 `""`，运行期通过 `@deepseek-ai/dsh-home-paths` 的 `resolveDshHome()` 回退为 `join(resolveDshHome(), 'ux-audit-profile')`（不向设置文件写入未展开的 `$DSH_HOME` 字面量）。独立于 `chrome-agent-profile`，避免与 browser-agent 争用同一 profile 锁。
- `channel:'chrome'` 用系统已装 Chrome，**不下载任何浏览器二进制**——这是 `playwright-core` 而非 `playwright` 的关键差别，与 `dsh-browser-agent` 的依赖声明方式一致。
- 默认 `headless:true`，配置可开 `headed`。
- **会话生命周期与 profile 互斥锁**：
  - 同一 `profileDir` 同时只允许一个活跃 context；并发调用按单队列串行化或返回明确占用错误，不双开撞 Chrome profile 锁。
  - 一个 `runId` 内复用同一个 context 与 page；`ux_open` 在 `headed` 参数与当前已启 context 不同时，先关闭旧 context 再以新模式重启（保留磁盘 profile 登录态）。
  - 页面在导航前即挂好 `page.on('console')` / `page.on('pageerror')` / `page.on('requestfailed')` 监听，按 `runId` 累积事件供 `ux_probe(['console'])` 读取。
  - 退出路径三道兜底：显式调用 `ux_close`、空闲超时自动关闭（默认 300 秒无调用释放 context 与 profile 锁）、以及插件 dispose / 进程退出钩子关闭 context。

### 工具表

全部经 `ctx.toolsets.register` 注册进 `ux_audit` 组，工具名统一 `ux_` 前缀避免与宿主或其他插件撞名（宿主注册表对重名直接抛错）。注册时一并传入简短 `guidance`（参照 `dsh-stitch-designer` 范式），确保模型仅通过 `get_tools` 加载工具组而不读 `ux-critic` 时也遵守「开页拿 `runId`/元素表 → 探针/动作 → 结束后 `ux_close`」的最小规则。

| 工具 | 入参 | 返回 |
| --- | --- | --- |
| `ux_open` | `{url, viewport?: 'desktop'|'mobile'|{width,height}, headed?, runId?}` | 截图 image 块 + `{runId, title, url, docHeight, docWidth, overflowX, elements, elementsTruncated}` |
| `ux_screenshot` | `{runId?, fullPage?, clip?:{x,y,width,height}, targetLongEdge?, scale?, format?:'jpeg'|'png'}` | image 块（全页分段时多块）+ 尺寸/段号元数据 + 磁盘路径 |
| `ux_probe` | `{runId?, checks: ['overflow','truncation','overlap','contrast','focus','console']}` | 结构化 findings 数组（含元素选择器、实测值、阈值、级别、`inconclusive` 计数与截断计数） |
| `ux_act` | `{runId?, target: number|selector, action:'click'|'fill'|'press'|'scroll'|'hover', value?}` | 动作后截图 + `{runId, url, changed, elements, elementsTruncated}` |
| `ux_stress` | `{runId?, selector, mode:'rapid-click'|'long-input'|'empty-submit', times?, length?}` | 动作后截图 + 确定性观测结果（见「探针清单」） |
| `ux_run_flow` | `{steps: [...], stopOnFailure?, runId?}` | 逐步骤探针结果、全部落盘截图路径、失败定位 `failedAt` + 仅内联返回失败帧与末步帧（见「流程剧本」） |
| `ux_report` | `{findings: [{severity,title,evidence,selector?,shot?}], runId?}` | `{runId, reportPath, findingsPath, previewUrl, summary, truncatedCount}` |
| `ux_close` | `{runId?}` | `{closed, runId}`，关闭浏览器 context 并释放 profile 锁 |

`ux_open` 与 `ux_act` 返回的 `elements` 数组上限为 120 项（超出时置 `elementsTruncated: true` 并附总数），每项含 `{index, role, name, selector, rect}`。`ux_act` 的 `target` 接受数字索引时，索引来自**最近一次 `ux_open` / `ux_act` 返回的 `elements`**——这是「主模型看图说点哪个」的落地方式，与 `dsh-browser-agent` 的元素索引同构。其余工具省略 `runId` 时默认使用当前活跃 `runId`。

### 流程剧本

`ux_run_flow` 接受一个步骤数组，一次调用跑完并逐步取证。设计目标是**可复跑**：同一份剧本在改动前后各跑一次，对比两次的探针结果即可判断修复是否生效，不必重走一遍对话。

每个步骤的形状：

```json
{
  "name": "打开登录弹窗",
  "action": "click",
  "target": "登录",
  "expect": { "visible": "密码" },
  "probe": ["focus"],
  "screenshot": "viewport"
}
```

| 字段 | 必填 | 说明 |
| --- | --- | --- |
| `name` | 是 | 步骤标签，进报告与截图文件名 |
| `action` | 是 | `goto` / `viewport` / `click` / `fill` / `press` / `scroll` / `hover` / `wait` / `assert` |
| `url` | `goto` 必填 | 目标 URL |
| `viewport` | `viewport` 必填 | `'desktop'` / `'mobile'` / `{width, height}`，支持单剧本双端回归 |
| `target` | `click`/`fill`/`hover`/`scroll` 必填 | 文本/ARIA 描述或 CSS 选择器 |
| `value` | `fill` 必填 | 输入文本 |
| `key` | `press` 必填 | 按键名（如 `Tab`、`Enter`、`Escape`） |
| `ms` | `wait` 必填 | 等待毫秒数 |
| `expect` | `assert` 必填，其余可选 | `assert` 仅做无操作断言；其余 action 中作为操作后置条件（`visible` / `text` / `url` / `noError`） |
| `probe` | 否 | 该步后要跑的 `ux_probe` 探针名数组 |
| `screenshot` | 否 | `none` / `viewport` / `full`，默认 `viewport`（全部落盘；内联回传受单消息上限约束） |

**失败语义**：`stopOnFailure` 默认 `true`——某步执行异常或 `expect` 不成立时立即停止，返回已执行步骤的结果与失败步骤截图，并在结果里给出 `failedAt` 索引与具体原因。设为 `false` 则继续执行后续步骤，适合「就算前面挂了也要把所有步骤的证据收齐」。

**截图内联上限**：每步截图按步骤序号全部落盘至 `$DSH_HOME/ux-audit/<runId>/shots/`，但 `ux_run_flow` 单次工具返回只内联**失败步骤帧 + 末步帧**（默认最多 4 张内联图，远离宿主 `maxImagesPerMessage = 20` 限制）；其余步骤提供文件路径与预览 URL，主模型按需查看。

**定位策略**：`target` 优先按文本/ARIA 定位（`getByRole` / `getByText` 的等价实现），失败再退 CSS 选择器。文本定位命中多个元素时报错并列出候选，**不静默取第一个**——审计工具选错元素会把问题归到错的组件上。

**剧本来源**：主模型首次走查时用薄工具逐步探索，走通后把步骤序列写进 `<项目>/.ux-audit/<flow-name>.json` 落盘（不写入 `docs/`，避免与项目文档目录治理冲突）。之后回归直接读该文件传给 `ux_run_flow`。插件自身不生成剧本。

**与薄工具的关系**：`ux_run_flow` 与 `ux_act` / `ux_probe` 共用同一执行层，不是第二套实现。薄工具是「探索态」，`ux_run_flow` 是「固化态」。

### 探针清单

按执行机制分为三类，边界清楚，不混在同一个模型里：

#### 页内探针与键盘采样（`ux_probe`）

页内求值函数必须是自包含函数（不能引用模块作用域变量，与 `dsh-browser-agent/src/observe.js` 的 `snapshot` 同一约束）；其中 `focus` 由 Playwright 驱动 `keyboard.press('Tab')` 配合页内只读读取 `document.activeElement` 完成。

| 探针 | 机制 | 确定性判据 | 级别 |
| --- | --- | --- | --- |
| `overflow` | DOM 注入 | 页面级：`documentElement.scrollWidth > clientWidth + 2`（P1 横向滚动条）；元素级：`scrollWidth > clientWidth + 2` 且 `overflow-x` 非 `auto/scroll` 且**排除** `text-overflow: ellipsis`（P0 内容被裁切） | P1 / P0 |
| `truncation` | DOM 注入 | `text-overflow: ellipsis` 且 `scrollWidth > clientWidth + 2`；或文本节点 `Range.getBoundingClientRect()` 超出父容器 `> 2px` | P1 |
| `overlap` | DOM 注入 | 同一 stacking context 内两个可见可交互元素矩形相交面积占比 > 20% | P0 |
| `contrast` | DOM 注入 | 沿祖先链按 Porter-Duff `source-over` 合成半透明 `backgroundColor` 与 `opacity`（画布默认 `#ffffff` 兜底），算 WCAG 相对亮度比值 `< 4.5`（正文）或 `< 3.0`（大字）；祖先含 `background-image`（非 `none`，含渐变/图片）、`backdrop-filter`、`mix-blend-mode` 或底层媒体覆盖时记为 `inconclusive` 跳过，交由主模型看图判断 | P1 |
| `focus` | 按键驱动 + 页内读取 | ① 模态/弹窗（`dialog` / `[aria-modal="true"]`）打开后焦点未进入模态内部（P0）；② 模态打开期间按 Tab 焦点逃逸到模态外部含背景 `body`（P0）；③ Tab 序列出现焦点死循环/键盘陷阱（连续 Tab 停在同一元素或无法离开非模态局部死环，P0）；④ 可交互控件聚焦后无可见焦点样式变化（P1）。正常页面走完 Tab 序列回到 `BODY` 与原生跳过 `tabindex="-1"` 均属合法行为，**不误报** | P0 / P1 |

#### 页面事件监听（`ux_probe(['console'])`）

由 `browser.js` 在导航前通过 `page.on('console')` / `page.on('pageerror')` / `page.on('requestfailed')` 持续收集并按 `runId` 缓存；`ux_probe(['console'])` 直接读取缓存事件，不注入页面。

| 探针 | 机制 | 确定性判据 | 级别 |
| --- | --- | --- | --- |
| `console` | Playwright 事件监听 | 页面加载与操作期间 `console.error` / `pageerror` 事件条数 > 0 | P1 |

#### 表单与交互压测（`ux_stress`）

归 `ux_stress` 工具独立执行（不进 `ux_probe`），只产出确定性观测数据；错误文案是否「友好」交由主模型结合返回文本与截图判定。

| 模式 | 动作 | 确定性判据与返回观测 | 级别 |
| --- | --- | --- | --- |
| `rapid-click` | 短间隔连点目标控件 N 次（默认 10） | 触发 > 1 次提交请求判 P0（重复提交）；点击期间未观测到禁用态或 loading 态判 P1。返回 `{clicks, requests, loadingObserved, disabledObserved}` | P0 / P1 |
| `long-input` | 向目标输入超长字符串（默认 2000 字符）并尝试提交 | 输入值被静默截断且无 `maxlength`/字数提示判 P1；采集并原样返回 `{inputLength, actualLength, hasMaxlength, truncatedSilently, errorVisible, errorText}`，文案友好度归主模型判断 | P1 |
| `empty-submit` | 清空必填字段后点击提交 | 空值仍发出提交网络请求判 P0；未阻止提交且无任何可见校验提示（原生 `validationMessage` 或可见错误节点）判 P1。返回 `{requests, nativeValidationMessage, errorVisible, errorText}` | P0 / P1 |

### 截图策略

- **按目标长边动态缩放**：通过配置 `targetLongEdge`（默认 `1280`）动态计算 `scale = Math.min(1, targetLongEdge / Math.max(width, height))`。桌面 1440×900 算出 `scale ≈ 0.889`（输出 1280×800）；移动 390×844 长边已 ≤ 1280，保持 `scale = 1` 不缩小已小图。`ux_screenshot({clip, scale:1})` 需要局部原尺寸时显式传 `scale: 1`。
- **编码格式严格一致**：CDP `Page.captureScreenshot` 默认输出 `jpeg`（`quality: 85`），落盘扩展名为 `.jpg`，传给 `ctx.attachments.saveImage` 的 `mediaType` 固定 `'image/jpeg'`；仅当调用方显式传 `format: 'png'` 时输出无损 PNG（`.png` + `'image/png'`），杜绝格式不匹配触发宿主 `IMAGE_TYPE_MISMATCH`。
- **全页截图双约束自动分段**：先读 `scrollWidth` / `scrollHeight`，每段同时满足单边 ≤ `8192`（宿主 `maxImageDimension`）且渲染像素 `scaledWidth × scaledHeight ≤ 2048² = 4,194,304`（宿主 `normalizedImageMaxPixels`，避免被宿主 `sharp` 二次压缩变糊）。超出任一上限即自动按纵向分段，每段单独一张图并标注段号与纵坐标区间——不静默裁掉底部。
- **单次工具返回内联图上限**：`ux_screenshot` 全页分段与 `ux_run_flow` 多步骤截图全部落盘，单次工具调用最多内联回传 4 张图片（远离宿主 `maxImagesPerMessage = 20` 上限）；超出部分仅返回磁盘路径与预览 URL，主模型按需查看。
- **图像能力门控**：`ux_*` 工具执行前用 `llm.resolveModelInfo` 查当前路由 `inputModalities`。**不含 `image` 时只回文本探针数据 + 明确提示「当前模型不支持图像输入，截图未回传，请切到多模态模型或改用文件路径」**，绝不把会被宿主改写成占位文本的图像块交出去。

### 技能

`ux-critic`，经 `ctx.skills.register({..., source:'runtime'})` 注册。正文固化的是用户给的三步方法论（双端巡检 → 三类用户走查 → 输出与修复），并插入一步「固化流程」把走通的核心流程变成可复跑剧本，把「用什么工具」写实：

- 第一步双端巡检：`ux_open` 桌面 → `ux_probe(['overflow','truncation','overlap','contrast','console'])` → `ux_screenshot({fullPage:true})` → 切 mobile 重复。
- 第二步三类用户走查：暴躁新手（先看空状态与引导，`ux_act` 按截图判断乱点）、破坏性测试者（`ux_stress` 三种模式）、纯键盘用户（`ux_probe(['focus'])` 拿 Tab 序列与模态焦点，再用 `ux_act({action:'press'})` 验 Esc 关模态）。
- 第三步固化流程：走通核心流程后，把步骤序列写成剧本文件存进 `<项目>/.ux-audit/<flow-name>.json`，后续回归用 `ux_run_flow` 一次跑完并对比探针结果。
- 第四步输出与修复：`ux_report` 产分级报告，`ux_close` 释放浏览器；P0/P1 修复由主 Agent 改码后**重新跑同一份剧本与同一套探针**对比，不是重新截图「看着对」。

与工具组 `guidance` 的分工：`ux_audit` 的 `guidance` 只放最小操作约束（开页拿 `runId`/元素表、按索引操作、结束后 `ux_close`），`ux-critic` 技能正文承载完整四步审计方法论与 P0/P1/P2 分级标准，均不重复工具 schema。

### 产物与预览

`$DSH_HOME/ux-audit/<runId>/`（根目录由 `resolveDshHome()` 解析）：

```
shots/desktop-1440x900-full.jpg
shots/mobile-390x844-full.jpg
shots/<timestamp>-<label>.jpg     # 显式 format:'png' 时为 .png
findings.json
report.html
```

- **同源 XSS 防护**：`report.html` 生成阶段对所有动态文本（`title`、`url`、`selector`、`evidence`、`console` 消息、元素文本等）做全量 HTML 转义，**禁止**写入任何 `<script>`、事件属性或外链资源，图片仅用相对路径引用同次 run 的 `shots/`。
- **路由安全与路径边界**：`webServer.register({kind:'prefix', path:'/api/dsh-ux-audit'})` 提供报告页与截图读端点（仅允许 `GET`）：
  1. 每请求通过 `ctx.get('connection')` 现取信任围栏并执行 `requestRejection(req)`（`connection` 为空返回 403，拒绝码原样回 401/403）。
  2. `runId` 必须匹配白名单正则 `^[a-z0-9][a-z0-9_-]{0,63}$`，文件名仅允许 `report.html`、`findings.json` 或 `shots/^[a-zA-Z0-9._-]+\\.(jpg|png)$`。
  3. 对 `path.resolve`（及实路径）做严格前缀边界校验，确保落点在 `$DSH_HOME/ux-audit/` 内，拒绝 `..`、空字节与符号链接逃逸。
  4. 响应强制附带安全头：`Content-Security-Policy: default-src 'none'; img-src 'self'; style-src 'unsafe-inline'`、`X-Content-Type-Options: nosniff`、`Cache-Control: no-store`。
- **过期清理触发点**：每次 `ux_open` 创建新 `runId` 时及插件启动后异步触发一次非阻塞清理，扫描 `$DSH_HOME/ux-audit/`，删除 `mtime` 早于 `runRetentionDays` 天的历史目录（跳过当前活跃 `runId`；`runRetentionDays === 0` 时禁用清理，读取默认值必须用 `??` 而非 `||`）。

### 配置项

| 字段 | 类型 | 默认 | 说明 |
| --- | --- | --- | --- |
| `profileDir` | string | `""` | 持久化登录态的 Chrome profile；空串时运行期解析为 `join(resolveDshHome(), 'ux-audit-profile')` |
| `headed` | boolean | `false` | 是否显示浏览器窗口 |
| `defaultViewport` | string 字面量 | `desktop` | `desktop` / `mobile` |
| `targetLongEdge` | number | `1280` | 回传截图的目标长边像素（只缩小不放大，原图更小时 `scale=1`） |
| `idleTimeoutSec` | number | `300` | 浏览器上下文空闲自动关闭秒数（`0` 表示禁用自动关闭，仍受 `ux_close` 与进程退出回收） |
| `maxFindings` | number | `200` | 单次报告条目上限，防超长页面淹没（超限时报告显式标注截断条数） |
| `runRetentionDays` | number | `7` | 产物目录保留天数（`0` 表示禁用自动清理） |

每字段带 `.volatile()`（否则宿主拒绝写入，控件变只读）；所有数值配置项的默认值回退必须用 `??`，避免把显式 `0` 吞成默认值。

## 关键契约

1. **工具组名 `ux_audit`**，匹配 `^[a-z][a-z0-9_-]*$`；八个工具统一 `ux_` 前缀，注册时携带简短 `guidance`。
2. **patch 行 id `ux-audit`**，等于宿主半边 `export const name`；客户端产物 entry `id` 与 `cordis.patch.yml` 的 bare package 名均为 `@logictan/dsh-ux-audit`，`package.json` 完整声明 `dsh.client` manifest。
3. **发布期构建与类型校验**：`package.json` 同时声明 `prepare` 与 `prepack` 钩子执行 `node build.mjs`；宿主半边使用 TypeScript + `tsconfig.json` 纳入 `pnpm typecheck`。
4. **依赖声明与服务注入**：`@deepseek-ai/*`（含 `@deepseek-ai/dsh-home-paths`）一律写 `peerDependencies`，`playwright-core` 写 `dependencies`；不写插件顶层 `export const inject`，改为分组 `ctx.inject`，路由处理器内只用 `ctx.get('connection')`。
5. **`source: 'runtime'` 不可省**（见「DSH 宿主扩展能力（本机源码复验）」一节的表格），且必须用真实 `SkillRegistry` 写回归测试。
6. **同源报告安全**：`report.html` 全量 HTML 转义无脚本；`/api/dsh-ux-audit` 每请求过 `requestRejection`、下发 `CSP` + `nosniff`、执行 `runId`/文件名白名单与目录边界校验。
7. **图像预算与模态门控**：回传前必查路由 `inputModalities`，不支持时降级为文本 + 提示；全页分段同时受 `8192px` 与 `2048²` 像素预算约束，单次调用内联图上限 4 张，编码格式与 `mediaType` 严格一致。
8. **页内求值函数必须自包含**，注入页面执行时不能引用模块作用域。

## 已裁定决策

| 决策 | 结论 | 被否选项与理由 |
| --- | --- | --- |
| Midscene 定位 | **v1 不引入，只借鉴方法论** | 引入 SDK + shim：要抱依赖且 grounding 质量不可控；仅保留视觉断言工具：与主模型直接看图重复 |
| 交互形态 | **白盒薄工具组 + `ux-critic` 技能** | 黑盒单工具 `ux_audit(url)`：过程不可干预、美学判断得内置；双层（薄工具 + 黑盒一键 `ux_audit(url)`）：实现与测试量翻倍 |
| 修复边界 | **插件只出报告与复验，改码归主 Agent** | 插件自动改被测代码：需声明可改范围，风险与复杂度都高 |
| 浏览器接入 | **自启独立 Chrome profile** | 接管用户调试端口：需用户手动起 Chrome 且受其标签页/扩展干扰；两者都支持：多一套验证 |
| 截图成本 | **默认降采样 + 按需局部原图** | 全部原尺寸：一轮双端巡检 20k+ tokens；只给路径：美学判断多一步 |
| 无障碍深度 | **v1 只查焦点与对比度** | axe-core 全量：多依赖且报告混入大量与 UX 无关的规则 |
| 流程范围 | **薄工具探索 + 可复跑剧本固化** | 只有薄工具：回归无法一键复跑；只做剧本：探索阶段不能逐步看图 |
| 浏览器可见性 | **默认无头，可配可见** | 默认可视：抢焦点；登录可见后转无头：多一层状态判断 |

## 风险与未验证项

1. **未验证**：`channel:'chrome'` 下 `launchPersistentContext` 的 profile 锁在 DSH 插件进程长期驻留时是否会与用户手动开的 Chrome 冲突。缓解：profile 目录独立 + 单会话互斥队列 + 空闲自动关闭，启动失败时回明确错误而非静默重试。
2. **未验证**：`overlap` 探针在同一 stacking context 内的判定准确率。只用矩形相交会误报大量装饰性重叠，需要实测若干真实页面后定阈值。
3. **未验证**：按 `targetLongEdge = 1280` 降采样后，主模型对 12px 正文的对比度与层级判断是否仍可靠。若不可靠，退路是「降采样给全貌 + 局部原图给细节」的双图策略。
4. **未验证**：`ux_stress` 的请求计数需要监听 `page.on('request')`，对 SPA 的 XHR/fetch 是否都覆盖（`fetch` 在部分 polyfill 下可能绕过）。备选：注入 `window.fetch` / `XMLHttpRequest` 包装。
5. **未验证**：`ux_run_flow` 的文本定位在动态列表、虚拟滚动、重复文案页面上能否稳定命中同一元素。同一剧本两次跑可能点到不同元素，导致「修复前后对比」失真。缓解：命中多个候选时报错并列候选，不静默取第一个；实测若干真实页面后再决定是否引入 `data-testid` 优先策略。
6. **风险**：探针注入页面执行会污染被测页面的全局作用域。必须用完即清理，且不能影响被测页自身的错误上报。
7. **风险**：`maxFindings` 上限会截断真实问题。报告必须显式标注「已截断 N 条」，不能静默丢弃。
8. **风险**：剧本文件会随被测项目演进失效（改文案、改流程即断）。失败结果必须定位到具体步骤与原因，而不是笼统报「流程失败」。

## 验收判据

1. 在真实页面上跑通双端巡检，产出含截图的 `report.html`，链接可从 Web GUI 打开；`ux_close` 与空闲超时均能正确关闭 context 并释放 profile 锁。
2. 焦点探针在正常页面上对「走完 Tab 回到 `BODY`」与 `tabindex="-1"` 零误报，而在「模态外逃逸 / 焦点死循环」页面上稳定报出 P0；`overflow` 对合法 `text-overflow: ellipsis` 零 P0 误报；`contrast` 能正确合成祖先半透明背景并跳过渐变/背景图。
3. `ux_stress` 三种模式（`rapid-click`、`long-input`、`empty-submit`）均有独立回归测试：狂点在无防抖表单上数出 N 次请求、带防抖表单上数出 1 次；空值提交能捕获未拦截网络请求；超长输入返回确定性截断观测与原始错误文案。
4. 当前模型不支持图像时，工具返回文本探针数据 + 明确提示，不出现占位图。
5. 长页截图在总像素超 `2048²`（如 6 屏 5406px）或高度超 `8192px` 时自动分段，单段不触发宿主尺寸拒收或二次压缩；`ux_run_flow` 超过 20 步时内联图受 4 张上限约束，不触发宿主 `maxImagesPerMessage` 报错。
6. `routes.js` 安全测试：无认证/非信任来源返回 401/403，含 `../` 或非法 `runId` 返回 400/403，响应含 `CSP` 与 `nosniff` 头，含 `<script>alert(1)</script>` 的页面标题在 `report.html` 中全量转义。
7. `ux-critic` 技能经真实 `SkillRegistry`（非假 mock）测试通过，可出现在 `<available_skills>` 并由 `skill` 工具与 `/ux-critic` 成功加载。
8. 全仓四门禁通过：`aggregate.mjs --check`、`pnpm test`、`pnpm typecheck`、`pnpm run check:host`。
9. 反向验证：把探针实现退回缺陷版（如去掉 `scrollWidth` 判断或去掉 `ellipsis` 排除），对应测试必须变红。
10. 同一份剧本（含 `viewport` 切双端）在改动前后各跑一次，能定位到「哪一步、哪条探针」从红转绿；某步 `expect` 不成立时报告给出失败步骤索引与截图。

## 实施顺序

1. 包骨架（TS 宿主 + `tsconfig.json` + `prepare`/`prepack` + `dsh.client`）+ `aggregate.yml` 双列入 + `Config` + 配置卡，跑通四门禁（空壳）。
2. 浏览器层（`launchPersistentContext` + `resolveDshHome` + profile 互斥锁 + 空闲回收 + `console` 监听）+ `ux_open` / `ux_close` / `ux_screenshot`（动态长边缩放 + 双约束分段），验证截图能进主上下文并被主模型正确描述。
3. `ux_probe` 的 `overflow` / `truncation` / `overlap` / `contrast`（含透明背景合成）/ `focus`（含模态焦点）/ `console` + 单元测试与真实页面误报回归。
4. `ux_act` 元素表（≤120 上限）与索引寻址。
5. `ux_stress` 三种模式（`rapid-click` / `long-input` / `empty-submit`）+ 请求计数。
6. `ux_run_flow` 执行层（含 `viewport` 动作、文本定位、失败定位、内联图上限；与薄工具共用同一执行层）。
7. `ux_report` + `routes.js`（`requestRejection` + `CSP` + 路径边界）+ 全量转义 `report.html` + 过期清理。
8. `ux-critic` 技能正文 + 工具组 `guidance` + 真实 `SkillRegistry` 回归测试；用真实页面端到端跑一遍，按结果回调技能措辞。
9. README 写清能力边界（哪些查、哪些不查），发版。

## 盲审记录

- **审查基线**：`docs/plans/2026-12-05-dsh-ux-audit-plugin.md`（修订前 303 行，`sha256: 1fa2f29af56285388840beddd79eaf7ee27cab4fe20fff47b5168a2cf4d52820`，仓库 `HEAD: 0d81b4d41`）。
- **席位与降级说明**：本轮触发**单席降级**（仅 Root 第一席自审，无第二席与辩论轮次）。经 `list_subagent_models` 核验，当前会话仅注册 `magpie` 一个 provider 且仅开放 `magpie/group/auto`（与 Root 同路由），显式探测 `magpie/group/deepseek-flash` 与 `magpie/group/gemini-4-neon` 均被会话路由策略拒绝；按盲审规范拒绝以同族模型凑数。
- **发现与处置**（共 13 条：P0 × 3、P1 × 6、P2 × 4，经用户授权全部采纳落盘）：

| 编号 | 轴向 | 级别 | 发现摘要 | 核验依据 | 处置 |
| --- | --- | --- | --- | --- | --- |
| S1 | 规格 | P0 | 同源托管 `report.html` 缺 XSS 防护与路径穿越校验 | `dsh-host-webserver/lib/` 检索无 CSP；`dsh-client-connection/lib/index.js:737-750` `requestRejection` 仅做 Host/Origin 与 Peer 认证 | 已采纳：全量 HTML 转义 + 强制 CSP/`nosniff` + `runId`/文件名白名单与目录边界校验 |
| S2 | 规格 | P0 | `ux_close` 未进工具表，`runId`/元素表/profile 锁契约断裂 | 文档工具表与浏览器层对照 | 已采纳：补齐 `ux_close` 与空闲回收、`ux_open`/`ux_act` 返回 `runId` 与 ≤120 上限 `elements`、明确互斥队列与 `headed` 重启 |
| S3 | 规格 | P0 | `focus` 与 `overflow` 判据在正常页面必报 P0 误报 | 本机 Playwright 实测：合法省略号 `scrollW=304 > clientW=120`；正常 Tab 序列 `['a','b','c','BODY','a']`；`tabindex="-1"` 跳过 | 已采纳：`overflow` 排除 `ellipsis` 并加 `>2px` 容差；`focus` 改判模态逃逸与焦点死循环 |
| S4 | 规格 | P1 | 探针机制、压测归属与确定性边界矛盾 | 文档探针表与工具表对照 | 已采纳：拆分为 DOM 注入/键盘采样、Playwright 事件监听、`ux_stress` 三类，补 `empty-submit`，文案友好度归还主模型 |
| S5 | 规格 | P1 | 固定 `0.75` 缩坏小图、漏 `2048²` 像素预算、流程多图超 20 张上限 | 宿主 `dsh-attachment-local/lib/index.js:912,1000,1012`；6 屏长页 5406px 实测 4,379,400 px 超上限 | 已采纳：改 `targetLongEdge=1280` 动态缩放、双约束分段、单次内联图上限 4 张 |
| S6 | 规格 | P1 | 剧本字段歧义、缺 `viewport` 动作、落盘 `docs/` 违背治理 | 文档剧本表与 `doc-governance` 对照 | 已采纳：明确各 action 字段、补 `viewport`、限定 `assert` 用法、剧本迁至 `.ux-audit/` |
| S7 | 规格 | P1 | `contrast` 未处理透明背景与背景图/渐变 | 本机 Playwright 实测子元素 `rgba(0,0,0,0)` 与 `linear-gradient` | 已采纳：补祖先链 `source-over` alpha 合成与 `inconclusive` 跳过规则 |
| S8 | 规格 | P1 | 缺分组 `ctx.inject`、`resolveDshHome` 与清理触发点 | `dsh-plugin-host-api`、`dsh-ssh/src/index.js:36`、`dsh-magpie-image/src/index.js:98-116` | 已采纳：分组延后注入、`profileDir` 空串回退 `resolveDshHome()`、定义启动/新建 run 清理触发与 `??` 默认值语义 |
| S9 | 规格 | P2 | 截图编码 JPEG 与产物路径 `.png` 不一致 | 宿主 `dsh-attachment-local/lib/index.js:306` 严格校验 `mediaType` | 已采纳：默认统一 JPEG/JPG/`image/jpeg`，显式 `format:'png'` 时统一 PNG |
| N1 | 规范 | P1 | 遗漏 `prepare`/`prepack`、`dsh.client`/entry `id`、TS typecheck 与工具组 `guidance` | `AGENTS.md`、`templates/plugin/package.json`、`dsh-stitch-designer` | 已采纳：补齐构建钩子、TS 宿主 + `tsconfig.json`、客户端契约与工具组 `guidance` 分工 |
| N2 | 规范 | P2 | `dsh-attachment-local` 引用行号漏 `999-1002` | `dsh-attachment-local/lib/index.js:999-1003` | 已采纳：修正为 `912-916,999-1003` |
| N3 | 规范 | P2 | 验收判据未覆盖安全围栏、长图分段、全量压测与真实 `SkillRegistry` | 文档验收判据与 `dsh-plugin-host-api` 对照 | 已采纳：补齐 4 类验收用例 |
| N4 | 规范 | P2 | 「已裁定决策」两行对「双层」的表述有字面冲突 | 文档决策表交互形态行与流程范围行对照 | 已采纳：明确被否的是「薄工具 + 黑盒一键 `ux_audit(url)`」双层 |
