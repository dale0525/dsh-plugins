# dsh-ux-audit 三层全平台扩展方案（Web/CDP + 原生桌面 + 原生移动）

> 状态：**方案已修订（历经两轮盲审：首轮 42 条 + 次轮单席 23 条已逐条修正，并补齐 Android `focus` 与 CDP Android WebView `safe-area` 完整设计），待拍板开工**。本文件在 v1 方案 [2026-12-05-dsh-ux-audit-plugin.md](./2026-12-05-dsh-ux-audit-plugin.md) 已实现落地的基础上，规划 `@logictan/dsh-ux-audit` 向混合套壳应用、Windows/macOS 原生桌面应用与 Android/iOS 原生移动应用的三层扩展架构。
> 承重假设：**视觉美学与交互合理性仍由多模态主模型看截图判断；跨端差异只收口在底层驱动（采集截图、控件树、执行动作、收集确定性探针与系统日志），对外不裂变工具组、报告链路与评审方法论**。
> 结论标注：本文事实分三档——**实测**（本轮真机/真窗/真浏览器验证，附命令或数据）、**读码**（引用仓库内源码行号）、**推演**（尚未验证的设计判断，统一收在「风险与前置未验证项」）。

## 背景与既有基线

`@logictan/dsh-ux-audit` v1 已完成交付并通过全仓四门禁（`packages/dsh-ux-audit` 当前含 8 个工具、6 类探针、56 条测试）：

- 懒加载工具组 `ux_audit`：`ux_open` / `ux_screenshot` / `ux_probe` / `ux_act` / `ux_stress` / `ux_run_flow` / `ux_report` / `ux_close`（[tools.ts](../../packages/dsh-ux-audit/src/tools.ts)）。
- 底层完全绑定 Playwright `Page` 与自启 Chrome persistent context（[browser.ts](../../packages/dsh-ux-audit/src/browser.ts)），无法覆盖三类实际测试场景：
  1. 已运行的 Electron / Tauri / WebView2 桌面端与 Android 调试 WebView（需 CDP 附着而非自启 Chrome）；
  1. Windows / macOS 原生桌面应用（无 DOM/CSS，需系统级窗口截屏与无障碍树/输入驱动）；
  1. 原生 Android / iOS / Flutter / React Native 移动应用（需端侧设备通道、安全区与软键盘遮挡检测、端侧崩溃日志）。
- 同时，仓库内已存在 `@logictan/dsh-desktop-agent`（[driver.js](../../packages/dsh-desktop-agent/src/driver.js)），它已封装跨平台原生引擎 `@trycua/cua-driver`（0.33.1，支持 darwin/win32/linux），并在宿主 `ctx.tools` 注册 `cua_driver_native__*` 工具（对模型隐藏广播，供子调用消费）。

### 设计原则

1. **外壳不裂变**：保持单一插件 `@logictan/dsh-ux-audit` 与单一懒加载工具组 `ux_audit` 的 8 个工具名，避免出现 3 套插件、24 个工具污染模型工具目录；现有 Web 调用参数 100% 向后兼容。
1. **能力声明与诚实未决**：每个驱动显式声明支持的探针、动作与压测模式。对平台天然无法采集的数据（如原生桌面 CSS 对比度、原生移动 HTTP 计数），**绝不返回 0 findings 伪装通过**，必须记入 `inconclusive` 并指明需主模型结合截图人工复核。该承诺必须贯穿到 `ux_run_flow` 的每一步（见「核心状态约定」）。
1. **复用已有底座，不引入重型原生新依赖**：桌面端复用 `@logictan/dsh-desktop-agent` 已发布的 `cua_driver_native__*` 通道；移动端优先基于系统命令行工具（`adb`、`xcrun simctl`、`idb`）；插件自身不新引入 `sharp`、Appium 或图像库依赖（宿主 `dsh-attachment-local` 已依赖 `sharp 0.35.5`，截图归一化由它承担）。
1. **不绕过安全边界**：现有 `report.html` 全量 HTML 转义、[routes.ts](../../packages/dsh-ux-audit/src/routes.ts) 的 `requestRejection` 信任围栏、`Content-Security-Policy: default-src 'none'` 与 `realpath` 目录边界校验在三层扩展中一律保持不变。
1. **坐标空间唯一**：模型看到的像素、探针算的像素、动作工具的入参像素，三者必须是同一个空间。跨端差异只在驱动内部做一次换算，绝不让调用方猜。

## 总体架构与驱动契约

把当前耦合在 [browser.ts](../../packages/dsh-ux-audit/src/browser.ts)、[tools.ts](../../packages/dsh-ux-audit/src/tools.ts)、[flow.ts](../../packages/dsh-ux-audit/src/flow.ts) 与 [stress.ts](../../packages/dsh-ux-audit/src/stress.ts) 中的 Playwright `Page` 调用抽离为统一的 `AuditDriver` 契约，会话编排保留单活队列与空闲回收：

```text
主模型（多模态视觉评审 + 决策） + ux-critic 技能
                  │
     ux_audit 工具组（保持 8 个工具名向后兼容）
     ux_open / ux_screenshot / ux_probe / ux_act /
     ux_stress / ux_run_flow / ux_report / ux_close
                  │
    AuditSession（单活 run 队列、全部工具入队、空闲回收、统一落盘与报告）
                  │
      ┌───────────┼───────────┬───────────┐
      ▼           ▼           ▼           ▼
  PlaywrightDriver          L2: desktop  L3: mobile
  （web 自启 / cdp 附着）   复用本仓      Android(adb)
  同一驱动 + 连接器缝隙     cua-driver    iOS(simctl/idb)
```

### 目录演进规划

```text
packages/dsh-ux-audit/src/
├── index.ts              # 插件入口（增加可选 ctx.get('tools') 供 L2 转发）
├── config.ts             # 配置 schema（新增 3 个 volatile 字段）
├── session.ts            # AuditSession：单活 AuditRun、全工具互斥队列、空闲回收
├── driver.ts             # AuditDriver / DriverCallContext / DriverCapabilities 接口定义
├── drivers/
│   ├── playwright.ts     # L1：web（launchPersistentContext）与 cdp（connectOverCDP）共用
│   │                     #     Page 逻辑，差异收在内部 Connection 缝隙
│   ├── desktop.ts        # L2：通过 ctx.tools.execute 调度 cua_driver_native__*
│   ├── android.ts        # L3a：adb + uiautomator + logcat
│   └── ios.ts            # L3b：xcrun simctl + idb（环境准入门禁，见 Phase 3）
├── probes/
│   ├── dom.ts            # 现有 Web/CDP 页内探针 + 新增 touch-target 与 WebView safe-area 探针
│   ├── geometry.ts       # L2/L3 通用控件树几何探针（扣原点越界、交互白名单重叠、热区、安全区）
│   └── logcat.ts         # L3 Android/iOS 崩溃与异常日志解析器
├── shots.ts              # 截图采集、预算分段与归一化策略
├── flow.ts               # 跨端共享动作、期望断言与剧本执行层
├── stress.ts             # 跨端压测调度（按驱动能力决定观测维度）
├── report.ts             # 统一 HTML/JSON 报告生成（兼容 target 元信息）
├── routes.ts             # 同源预览与安全围栏（保持不变）
├── skill.ts              # ux-critic 分端走查方法论
└── tools.ts              # 8 个工具定义（面向 AuditSession + AuditDriver）
```

`web` 与 `cdp` **不并列成两个 `AuditDriver` 实现**：二者共享 90% 以上的 `Page` 操作（截图、元素表、DOM 探针、`fill`/`click`、压测），差异只在连接器生命周期（自启 persistent context vs `connectOverCDP` + 可选 `adb forward` + 多页筛选 + 非破坏断开）与视口策略。合并为单一 `PlaywrightDriver`，连接器作为内部缝隙由 `targetType` 选择。

### 核心接口契约

#### 统一元素引用（`ElementRef`）

在现有 `{ index, role, name, selector, rect }`（见 [browser.ts](../../packages/dsh-ux-audit/src/browser.ts)）基础上扩展可选平台寻址字段，保持类型别名为 `JsonValue` 兼容：

```ts
export type ElementRef = {
  readonly index: number
  readonly role: string
  readonly name: string
  readonly selector: string
  /** 控件矩形，一律在「最近一次返回给主模型的截图」像素空间内表达。 */
  readonly rect: { readonly x: number; readonly y: number; readonly width: number; readonly height: number }
  /** L2 桌面 cua-driver 颁发的短期控件令牌；重采窗口状态后失效。 */
  readonly token?: string
  /** L3 Android resource-id 或 iOS accessibilityIdentifier。 */
  readonly resourceId?: string
  /** L2/L3 控件树父节点索引，供 overlap 探针排除父子包含关系。 */
  readonly parentIndex?: number
  /** L2/L3 控件是否可交互（L2 按交互角色白名单与主触发动作判定，不盲取 actions.length > 0；L3 按 clickable/enabled 判定）。 */
  readonly interactive?: boolean
}
```

定位铁律跨四驱动一致：**按索引直查最新一次观察表；按文本定位命中多个候选时报错并列出全部候选，绝不静默取第一个**。

#### 驱动接口（`AuditDriver`）与能力声明

每个方法都接收当次调用的 `DriverCallContext`。L2 的嵌套子调度必须透传当次 `exec`（PTC 部署下缺 `parent` 会被工具注册表判为 `UNKNOWN_TOOL`），因此**禁止在 `open()` 里缓存 `exec` 供后续调用复用**——那会拿到已结束的 `AbortSignal` 与错误的 `callId`/`rootCallId`。

```ts
export type TargetKind = 'web' | 'cdp' | 'desktop' | 'android' | 'ios'
export type CloseReason = 'user' | 'switch' | 'idle' | 'dispose'

/** 一次工具调用带给驱动的执行上下文；逐调用传入，绝不跨调用缓存。 */
export interface DriverCallContext {
  /** 宿主工具执行上下文，供 L2 取 exec.token / rootCallId / callId / agent。 */
  readonly exec: unknown
  /** 当次调用的取消信号，驱动必须传给底层（含原生子调用与子进程）。 */
  readonly signal: AbortSignal
}

export interface DriverCapabilities {
  readonly fullPageScreenshot: boolean
  readonly clipScreenshot: boolean
  readonly viewportResize: boolean
  /** 本驱动在当前视口/模式下**真正能测**的探针；省略 `checks` 时只跑这一集。 */
  readonly probes: readonly ProbeName[]
  readonly actions: readonly ActionName[]
  readonly stressModes: readonly StressMode[]
  readonly networkCounting: boolean
}

export type InconclusiveItem = { readonly probe: string; readonly reason: string; readonly count: number }

/** `open()` 与 `describeTarget()` 共用的目标快照，消除两套重复字段。 */
export type TargetDescriptor = {
  readonly targetLabel: string
  readonly title: string | null
  readonly url: string | null
  readonly viewport: string
  readonly docWidth: number
  readonly docHeight: number
  /** 仅 Web/CDP 有水平溢出像素值；非 Web 端固定 `null`（绝不填 0 冒充通过）。 */
  readonly overflowX: number | null
}

export type OpenTarget = {
  readonly targetType: TargetKind
  readonly url?: string
  readonly cdpUrl?: string
  readonly pageMatch?: string
  readonly androidWebView?: string
  readonly app?: string
  readonly windowId?: number
  readonly deviceId?: string
  readonly appPackage?: string
  readonly bundleId?: string
}

export type ElementSnapshot = {
  readonly elements: ElementRef[]
  readonly truncated: boolean
  /** 树采集超时降级沿用旧树时为 true（L3 Android）。 */
  readonly stale?: boolean
  /** 本次控件树采集耗时毫秒（供诊断与超时校准）。 */
  readonly dumpMs?: number
  /** 自绘/未开语义树导致节点极少时为 true，提示主模型退化为截图坐标操作。 */
  readonly treeSparse?: boolean
}

export type ActionRequest = {
  readonly action: ActionName
  /** 三选一寻址之一/二：元素表索引字符串或可见文本/CSS 选择器。 */
  readonly target?: string
  /** 三选一寻址之三：最近一次返回给主模型的截图空间像素坐标（兜底点击/滑动起点）。 */
  readonly x?: number
  readonly y?: number
  readonly value?: string
  readonly key?: string
  readonly keys?: readonly string[]
  readonly direction?: 'up' | 'down' | 'left' | 'right'
  readonly amount?: number
  readonly durationMs?: number
}

export type ActionResult = {
  readonly target: string
  readonly changed: boolean
  /** 动作附带观测（如移动端 `fill` 后的 `keyboardOcclusion`）。 */
  readonly observation?: Record<string, JsonValue>
}

export type StressRequest = {
  readonly mode: StressMode
  /** `rotate` 不需要控件选择器，故为可选。 */
  readonly selector?: string
  readonly times?: number
  readonly length?: number
}

export type StressOutcome = {
  readonly observation: Record<string, JsonValue>
  readonly findings: Finding[]
  /** 无法判定的维度统一走结构化未决数组，不写自由字符串。 */
  readonly inconclusive: readonly InconclusiveItem[]
}

export interface AuditDriver {
  readonly kind: TargetKind
  readonly capabilities: DriverCapabilities
  open(target: OpenTarget, options: OpenOptions, call: DriverCallContext): Promise<TargetDescriptor>
  screenshot(options: DriverShotOptions, call: DriverCallContext): Promise<CaptureResult>
  /** 工具层在 `attachments.saveImage` 归一化完成拿到最终 `ref.width/height` 后回传，确保模型看到的图、`ElementRef.rect` 与后续坐标反算共享同一像素空间。 */
  syncShotFrame?(width: number, height: number): void
  readElements(call: DriverCallContext): Promise<ElementSnapshot>
  probe(checks: readonly ProbeName[], call: DriverCallContext): Promise<ProbeReport>
  act(request: ActionRequest, elements: readonly ElementRef[], call: DriverCallContext): Promise<ActionResult>
  stress(request: StressRequest, elements: readonly ElementRef[], call: DriverCallContext): Promise<StressOutcome>
  checkExpectation(expect: Expectation, call: DriverCallContext): Promise<string | undefined>
  /** 剧本需要：导航与视口切换（非 Web 驱动按能力降级或报错）。 */
  goto?(url: string, call: DriverCallContext): Promise<void>
  setViewport?(size: ViewportRequest, call: DriverCallContext): Promise<void>
  /** 实时读取，供 `ux_open` / `ux_act` / `ux_report` 使用。 */
  describeTarget(): TargetDescriptor
  /** 单一幂等清理入口（用户关闭 / 跨端切换 / 空闲回收 / 插件停用均复用此方法）。 */
  close(reason?: CloseReason): Promise<void>
}
```

核心状态约定：

- **单活与跨端切换**：`AuditSession` 同一时刻仅维持一个活跃 `AuditRun`。**全部 8 个工具的执行体都经 `session.exclusive()` 入队**（v1 只有 `ux_open`/`ux_close` 入队，其余 6 个直连，空闲回收或跨端切换会在操作中途拆毁驱动、删 `adb forward`、杀 `logcat`）。当 `ux_open` 切换到不同 `targetType` 时，先 `close('switch')` 当前驱动释放资源，再初始化新驱动。
- **长流程防空闲误杀**：`session.exclusive(fn)` 进入执行体前必须先 `clearIdleTimer()` 暂停空闲倒计时，待 `fn` 结束在 `finally` 中（若 run 仍存活且会话未停用）再调用 `touch()` 重启计时器（对照 `browser.ts:100-104,175-183` 与 `tools.ts:285`，v1 只在调用开始前 `touch()`）。否则 30 步 Android 剧本（单步 `uiautomator dump` 实测 2.678s，总耗时可达 120–150s）会在运行中途触发 `idleTimer` 把 `close('idle')` 排入队列，导致剧本刚结束会话就被销毁、紧接着的 `ux_report` 报错。
- **未支持探针的统一降级**：`checks` 省略时只跑 `driver.capabilities.probes`（驱动在当前视口/模式下真正能测的集合），**不是**全量 `PROBE_NAMES`；显式请求而驱动不支持时写入 `inconclusive: [{ probe, reason, count: 1 }]`，不抛错中断，也不返回伪绿。这条规则对 `ux_probe` 与 `ux_run_flow` 的每一步同样生效。
- **非破坏性与幂等资源清理**：`AuditDriver` 只保留单一幂等 `close(reason?)`（避免与 `dispose()` 职责重叠形成浅双方法），`AuditSession.dispose()` 负责标记永久停用（`disposed = true`、拒绝后续入队、清计时器）并委派调用 `driver.close('dispose')`。各驱动在 `close()` 内完成全部兜底释放，且**绝不强杀用户被测应用**：
  - `web`：关闭自启的 `BrowserContext` 释放 profile 锁，并 detach 持久 `CDPSession`；
  - `cdp`：先按序恢复覆写状态（`Emulation.clearDeviceMetricsOverride` + `Emulation.setTouchEmulationEnabled({ enabled: false })` + `cdp.detach()`），再清理自建 `adb forward --remove`，最后断开 CDP 连接（`browser.close()` 在 `playwright-core` 1.63 的 `connectOverCDP` 下已在 `dsh-browser-agent/src/index.js:162` 确认为仅断 WS），**绝不调用 `context.close()` 或 `page.close()`**；
  - `desktop`：中止进行中的 `cua_driver_native__*` 调用（经 `AbortSignal`）并释放会话缓存，不关闭用户桌面窗口；
  - `android` / `ios`：终止后台 `logcat` 子进程、恢复 `rotate` 改过的系统设置、释放会话状态，不强杀被测 App。

## 三层能力与探针矩阵

探针共 8 类：`overflow` / `truncation` / `overlap` / `contrast` / `focus` / `console` / `touch-target` / `safe-area`。软键盘遮挡不是独立探针（它只在某次输入框聚焦的瞬间成立，独立调用只能返回 `inconclusive`），改由 `ux_act({action:'fill'})` 的 `observation.keyboardOcclusion` 返回。

| 维度 | L1a：`web`（增强） | L1b：`cdp`（套壳与调试 WebView） | L2：`desktop`（原生桌面） | L3：`android` / `ios`（原生移动） |
| --- | --- | --- | --- | --- |
| **覆盖对象** | PC / 平板 / 手机网页、混合 App 的 H5 阶段 | Electron / Tauri / WebView2、Android 调试 WebView | Windows / macOS 原生应用、Qt、Flutter Desktop、自绘应用 | Android 真机/模拟器、iOS 模拟器（首期不做真机 WDA，见「已知边界」） |
| **底层通道** | `playwright-core` `launchPersistentContext` | `playwright-core` `connectOverCDP`（+ 可选 `adb forward tcp:0`） | 通过 `ctx.tools.execute` 调用 `cua_driver_native__*` | Android：`adb` + `uiautomator` + `logcat`；iOS：`simctl` + `idb` |
| **视觉评审截图** | CDP `clip.scale` 降采样 + 双约束整页分段 | 同左 | `get_window_state(max_dimension)` 原生缩放 | `adb screencap`（不走 `targetLongEdge`，超 `2048²` 由宿主 `sharp` 归一化后回传 `syncShotFrame`） / `simctl io screenshot` |
| **坐标空间** | 截图 CSS px（`clip.scale` 后） | 同左 | 截图 PNG px（`frame` 扣窗口原点后换算，见 L2） | 最终返回给主模型的截图 PNG px（按当前旋转有效显示尺寸反算到 Android 物理 px / iOS pt） |
| `overflow` 溢出/裁切 | DOM 精确（排除 `ellipsis`） | DOM 精确 | 控件 `frame` 扣原点换算后越出窗口边界（排除全局菜单栏与可滚列表容器子项，见 L2） | 控件 `bounds` 越出当前旋转方向有效显示边界 |
| `truncation` 省略号截断 | DOM 精确 | DOM 精确 | `inconclusive`（主模型看图） | `inconclusive`（主模型看图） |
| `overlap` 控件重叠 | DOM 精确（非祖先且交集 > 20%） | DOM 精确 | 非父子且命中交互白名单/主触发动作的 AX `frame` 交集 > 20%（排除纯展示与容器角色，见 L2） | 非父子可交互 `bounds` 交集 > 20% |
| `contrast` 对比度 | WCAG + 祖先链 alpha 合成 | WCAG + 祖先链 alpha 合成 | `inconclusive`（主模型看图） | `inconclusive`（主模型看图） |
| `focus` 键盘/焦点 | Tab 序列 + `:focus-visible` 样式 + 模态逃逸 | 同左 | `inconclusive`（元素表无 `focused` 字段，见 L2） | Android：静态 `focusable` 缺口 + 有界 `TAB`/`DPAD` 走查（焦点样式标 `inconclusive`，见 L3）；iOS 标 `inconclusive` |
| `console` / 崩溃日志 | `console.error` + `pageerror` + `requestfailed` | 同左 | `inconclusive`（可选读取用户指定日志路径，默认不做） | Android：`logcat` Fatal/ANR/Crash；iOS：模拟器崩溃日志 |
| `touch-target` 触控热区（新增） | 移动/平板视口：可点击元素 `< 44×44 CSS px` 判 P1；桌面视口不在 `capabilities.probes` 内 | 同左 | 不适用（`inconclusive`） | Android `< 48×48 dp` / iOS `< 44×44 pt` 判 P1 |
| `safe-area` 安全区（新增） | 不适用（仅端侧） | Android WebView 模式下测 `env(safe-area-inset-*)` 与交互元素相交（桌面 CDP 不在 `capabilities.probes` 内，见 L1b） | 不适用 | 按当前旋转取 `nonDecorInsets`，非全幅可点击控件与 inset 相交（含被完全盖住）判 P1（仅排除反向包住整个 inset 的全幅容器，见 L3） |
| `ux_stress` 压测 | `rapid-click`（网络计数）/`long-input`/`empty-submit` | 同左 | `rapid-click`（UI 状态/弹窗变化观测）/`long-input`/`empty-submit` | `rapid-click`（UI 变化 + 崩溃观测）/`long-input`/`empty-submit`/`rotate` |

> Web 端的 `console` 探针现状：`attachConsoleListeners`（[probes.ts](../../packages/dsh-ux-audit/src/probes.ts) 第 358–385 行）只监听 `console`（`type()==='error'`）、`pageerror`、`requestfailed`（`request.failure()?.errorText`），**没有任何响应码判定**——500 在 Chromium 里不算 `requestfailed`。若要真的抓 5xx，需在 L1 新增 `page.on('response')` 判 `status >= 500`，这是新增功能而非既有能力。

## L1：Web 增强与 CDP 附着

L1 在不增加任何外部依赖的前提下，一次打通**移动端网页版、平板响应页、Electron/Tauri/WebView2 桌面端、Android 调试 WebView**四类高占比场景。

### 移动端与平板真实度增强（`web` 驱动）

1. **新增 `tablet` 视口预设**：[config.ts](../../packages/dsh-ux-audit/src/config.ts) 的视口枚举扩展为三档：`desktop`（`1440×900`）、`tablet`（`768×1024`，对应 Playwright `iPad (gen 5)` / `iPad (gen 6)` / `iPad Mini` 预设尺寸）、`mobile`（`390×844`），并在 `defaultViewport` 的 `description` 里同步补上 `tablet = 768×1024`（现描述只写了两档）。
1. **触摸与移动语义仿真**：创建 `launchPersistentContext` 时，当预设为 `mobile` 或 `tablet`（或显式传 `mobile: true`），**只启用 `hasTouch: true`，不启用 `isMobile`，不设 `deviceScaleFactor`**。
   - **为什么不用 `isMobile`**（实测，`playwright-core` 1.63.0 + 本机 Chrome）：

     | 配置 | `innerWidth` | `pointer: coarse` | `hover: none` |
     | --- | --- | --- | --- |
     | 默认 | 390 | false | false |
     | `hasTouch: true` | **390** | **true** | **true** |
     | `isMobile: true` | **980** | false | false |
     | `isMobile` + `hasTouch` | 980 | true | true |

     `isMobile: true` 会让无 `<meta name="viewport">` 的页面按 **980px** 布局，而截图仍按 390 宽裁切——右侧 590px 直接丢失，`overflow` 探针也按错误的文档宽度计算。`hasTouch` 单独就能拿到 `pointer: coarse` 与 `hover: none`，且宽度保持真实。v1 的 `page.setViewportSize` 只改视口不改 `isMobile`，因此本方案**彻底不引入 `isMobile`**，`sameShape` 里不需要 `isMobile` 的重建分支（但 `hasTouch` 仍需纳入，见下条）。
   - **为什么不设 `deviceScaleFactor`**：实测 raw CDP `Page.captureScreenshot({ clip: { …, scale } })` 的输出像素与 `deviceScaleFactor` **无关**（dpr=1/2/3 下 `390×844` 恒定为 `390×844`），而 `shots.ts` 全程走 raw CDP（`captureBand`，无一处 `page.screenshot`）。设 dpr 只改变被测页面自身的 DPR 与媒体查询结果，属于纯副作用。
   - **约束与流中原地切换**：`hasTouch` 是 `BrowserContext` 级选项，`page.setViewportSize` 不能原地改变 `BrowserContext.hasTouch`；因此 `open()` 复用判断需把 `hasTouch` 纳入 `sameShape`（跨 `desktop ↔ mobile/tablet` 重建 `BrowserContext`，profile 目录不变、登录态保留）。但在 `ux_run_flow` 的 `action: 'viewport'`（`setViewport()`）中不能重建上下文（会销毁流程内页面状态）；经本轮实测（`playwright-core` 1.63 + 本机 Chrome），在一条**持久保持附着**的 `CDPSession` 上调用 `Emulation.setTouchEmulationEnabled({ enabled: isTouch, maxTouchPoints: isTouch ? 5 : 0 })` 可原地切换 `@media (pointer: coarse)` 与 `(hover: none)`（注意：`cdp.detach()` 会立即还原为 `false`，所以该 `CDPSession` 必须伴随 `run` 存活直到 `close()`）。这样流内切视口与 `ux_open` 的媒体查询语义完全一致。
1. **新增 `touch-target` 探针**：在移动/平板视口下扫描可见可交互元素，若渲染盒 `width < 44 || height < 44` CSS px 报 P1 `触控热区过小`。
   - 选择器必须与既有 `INTERACTIVE`（[probes.ts](../../packages/dsh-ux-audit/src/probes.ts) 第 419 行：`a[href],button,input,select,textarea,[role="button"],[role="link"],[role="tab"],[tabindex]:not([tabindex="-1"])`）对齐并取其子集，不要另起一套。
   - **行内正文链接豁免的确定性判据**：实测 `<p>超过40字符正文 <a href="#1">服务条款</a> ...</p>` 中 **`<a>` 自身** `getComputedStyle(el).display === 'inline'`（`64×22 px`），而其父元素 `<p>` 为 `display: 'block'`。因此豁免条件定义为：元素为 `<a>`、**元素自身** `getComputedStyle(el).display === 'inline'`（排除 `inline-block`/`block`/`flex` 等按钮化链接）、不在 `<nav>` / `[role="navigation"]` 祖先内，且其最近的块级祖先内纯文本长度 > 40 字符。判据全部基于 `getComputedStyle` 与 DOM 结构，不做启发式猜测。

### CDP 附着驱动（`cdp` 驱动）

1. **连接与发现**：通过 `playwright-core` 的 `chromium.connectOverCDP(cdpUrl, { timeout: 10_000 })` 连接目标应用的调试端口（如 Electron 启动参数 `--remote-debugging-port=9222`、WebView2 `--remote-debugging-port`）。`url` 在 `cdp` 模式下为可选：省略时直接审计已打开的当前页，传入时才导航。
1. **目标页筛选**：`browser.contexts()` 往往包含多个页面（Electron 主窗口、DevTools 窗口、背景页）。`ux_open` 支持可选 `pageMatch`（匹配页面标题或 URL 子串）；未指定时过滤掉 `devtools://` 与 `chrome-extension://` 页面，若仅剩 1 个业务页则选中，若仍有多个则报错并列出所有候选页标题与 URL，**不静默取第一个**。
1. **Android 调试 WebView 一键桥接**：当 `ux_open` 传入 `targetType: 'cdp'` 且给出 `androidWebView`（`auto` 自动探测，或显式给 WebView abstract socket 名）时：
   - 设备一律复用顶层 `deviceId?`（不再在 `androidWebView` 里重复承载序列号）；未给 `deviceId` 且多台在线时按多设备歧义报错。
   - 用 `adb -s <serial> forward tcp:0 localabstract:<socket>` 由 `adb` **原子分配**端口（实测可用，返回如 `64390`），避免手工挑端口的 TOCTOU；再用 `connectOverCDP('http://127.0.0.1:<port>')` 接入，完整复用全部 DOM/CSS/网络探针。
   - `close()`（含用户关闭、切端、空闲回收、插件停用）与 `open()` 失败路径均执行 `adb forward --remove tcp:<port>`。
   - `auto` 探测读 `/proc/net/unix` 的 `webview_devtools_remote_*`，**必须去掉前导 `@`**；命中多个 socket 时报歧义并列出全部，不静默取第一个。
1. **Android WebView `safe-area` 探针（完整设计）**：
   - **适用范围与能力声明**：仅当 `targetType === 'cdp'` 且启用 `androidWebView`（或测试中显式配置了 CDP 安全区覆写）时，`driver.capabilities.probes` 包含 `'safe-area'`；桌面 Electron/WebView2 场景不含 `'safe-area'`（显式请求时返回 `inconclusive`）。
   - **测量方法**：在 `probes/dom.ts` 中注入一个临时不可见 `position: fixed` 探测节点（`padding: env(safe-area-inset-top,0px) env(safe-area-inset-right,0px) env(safe-area-inset-bottom,0px) env(safe-area-inset-left,0px)`），读 `getComputedStyle` 提取四边安全区 CSS 像素 `{ top, right, bottom, left }` 后立即移除节点（本轮实测可用，且在 Chrome 下可通过 CDP `Emulation.setSafeAreaInsetsOverride({ insets })` 驱动集成测试）。
   - **判定规则**：
     - 当 `max(top, right, bottom, left) > 0`：遍历可见 `INTERACTIVE` 控件（`rect.width >= 1 && rect.height >= 1 && rect.height < innerHeight * 0.9`）；构造非零边对应的不安全带（如顶带 `[0, 0, innerWidth, top]`、底带 `[0, innerHeight - bottom, innerWidth, bottom]`、左右带同理）。若控件 `getBoundingClientRect()` 与任一不安全带相交（两轴交集均 > 2px）且**该控件并未反向包住整个不安全带**（排除全幅背景/遮罩层），报 **P1 `交互元素进入 WebView 安全区外`**，附 `{ edge, insetPx, rect, selector, text }`。
     - 当四边 `env(safe-area-inset-*)` 均为 `0px`：**绝不**把整屏 `dumpsys` 的 `nonDecorInsets` 硬搬进 DOM 坐标（非 edge-to-edge 的 WebView 已被原生布局避让，硬搬会导致顶部导航栏 100% 误报）；而是返回 `inconclusive: [{ probe: 'safe-area', reason: 'WebView env(safe-area-inset-*) 均为 0px（页面可能未开启 edge-to-edge / viewport-fit=cover，或宿主原生容器已做安全区避让）', count: 1 }]`，既不误报也不伪绿。
1. **视口覆写、安全与非破坏约束**：
   - `cdpUrl` 必须同时通过两道校验：① 协议白名单 `http:` / `ws:`（`https:` / `wss:` 亦允许，其余拒绝）；② 主机为 loopback（`127.0.0.1`、`localhost`、`[::1]`）。接入前对 `/json/version` 返回的 `webSocketDebuggerUrl` 再校验一次主机，防止经重定向连到非 loopback 调试口（SSRF / 误连生产）。
   - **CDP 视口与触摸覆写**：当 `cdp` 调用显式指定移动/平板视口（或在 `ux_run_flow` 执行 `action: 'viewport'`）时，在持久 `CDPSession` 上下发 `Emulation.setDeviceMetricsOverride({ width, height, deviceScaleFactor: 0, mobile: false })`（`deviceScaleFactor: 0` 保持宿主原 DPR，`mobile: false` 避免 980px 假布局）与 `Emulation.setTouchEmulationEnabled({ enabled: isTouch, maxTouchPoints: isTouch ? 5 : 0 })`；切回桌面视口时同步将 `setTouchEmulationEnabled` 置 `false`。
   - **成对复原与非破坏断开**：实测 `Emulation.clearDeviceMetricsOverride` **不会**清除触摸仿真（调用后 `pointer: coarse` 仍为 `true`）。因此 `close()` 必须按序执行：① `Emulation.clearDeviceMetricsOverride`；② `Emulation.setTouchEmulationEnabled({ enabled: false })`；③ `cdp.detach()`；④ 清理监听器与 `adb forward --remove`；⑤ 断开 CDP 连接（`browser.close()` 在 `connectOverCDP` 下已确认为仅断 WS，见「核心状态约定」），**绝不调用 `context.close()` 或 `page.close()`** 关掉用户页面。

## L2：原生桌面驱动（Windows / macOS）

L2 面向 Windows 与 macOS 原生应用（含 Qt、WPF、SwiftUI/AppKit、Flutter Desktop 及无 DOM 的自绘桌面软件），核心策略是**直接复用 `@logictan/dsh-desktop-agent` 已封装并发布的 `cua_driver_native__*` 工具**，避免在两个插件里重复装载原生 Rust 动态库导致工具名冲突或双倍内存占用。

### 通道集成方式

1. **通过 `ctx.tools.execute` 嵌套子调度**：沿用 [dsh-desktop-agent/src/index.js](../../packages/dsh-desktop-agent/src/index.js) 第 63 行（`export const inject = []`）、第 76 行（`ctx.get('tools')` 惰性读取）与第 134–147 行的嵌套子调度机制——携带当次调用的 `exec.token` 作为 `parent`、`exec.rootCallId` 与 `exec.agent`，并用 `ToolCallId(`${String(exec.callId)}:ux:${n}`)` 构造品牌 `callId`（`ToolCallId` 取自 `@deepseek-ai/dsh-llm`，[package.json](../../packages/dsh-ux-audit/package.json) 第 67 行已声明为 optional peerDependency，无须新增包依赖；`dsh-desktop-agent` 使用 `:ptc:` 后缀，实查宿主 `dsh-tools/lib/index.js:3182` 确认嵌套放行仅校验 `parent: exec.token` 而非后缀），调用 `cua_driver_native__*` 工具。插件上下文注册的工具落在 `ScopedLayers.global`，跨插件可见；带 `parent` 属嵌套子调度，不会被 PTC 的 `UNKNOWN_TOOL` 拒绝。
   - **为什么不用 `ctx.inject(['tools'])` 做强依赖**：延续 [dsh-ux-audit/src/index.ts](../../packages/dsh-ux-audit/src/index.ts) 的局部降级原则，通过 `ctx.get('tools')` 在调用 L2 时动态检查 `tools.get('cua_driver_native__list_windows')` 是否已注册。若用户未安装或禁用了 `@logictan/dsh-desktop-agent`，Web/CDP/Mobile 功能完全不受影响，仅在调用 `targetType: 'desktop'` 时返回明确提示：「原生桌面审计依赖 `@logictan/dsh-desktop-agent` 提供的 Cua Driver 运行时，请先启用该插件」。
   - **为何不直接调 `desktop_agent` 工具**：`desktop_agent` 是黑盒自治循环，截图被刻意隔离在循环内不回传主模型，且不产出步骤级探针和可复跑回归证据。
1. **窗口解析与坐标契约**：
   - **按同一规则独立实现窄子集，不做跨包 import**：`dsh-desktop-agent` 的 `package.json` 只导出 `.` / `./client` / `./package.json`，窗口解析函数（[index.js](../../packages/dsh-desktop-agent/src/index.js) 第 248–355 行 `resolveTarget`（第 248 行）与 `topmost`（第 353–355 行））未对外导出。规则本身照搬：支持 `windowId` 或 `app`（匹配 `app_name` / `title`），过滤 `is_on_screen === true`，同应用下有标题主窗优先于无标题浮层/弹窗。防漂移手段是**在 ux-audit 侧对这条规则写单测**（用固定的窗口列表夹具），而不是加一层共享包。
   - **`elements[].frame` 在全局屏幕逻辑坐标，必须先扣窗口原点再缩放**（实测，`cua-driver@0.33.1` + `get_window_state({max_dimension: 1280})`，本机 10 个在屏窗口）：

     | 应用 | 窗口 `window_bounds` | 截图尺寸 | 不扣原点误判越界 | 扣原点后越界 |
     | --- | --- | --- | --- | --- |
     | Visual Studio Code | `(85, 30, 1835×1050)` | `1279×732` | 9 / 114 | **0 / 114** |
     | QSpace Pro | `(85, 30, 1835×1050)` | `1279×732` | 13 / 66 | **0 / 66** |
     | OrbStack | `(515, 230, 975×650)` | `1280×853` | 48 / 91 | 6 / 91（均为全局菜单栏） |
     | 系统设置 | `(590, 243, 740×625)` | `1280×1081` | 43 / 48 | 18 / 48（均为滚出视区列表行） |

     实测 `AXWindow` 的 `frame` 与 `window_bounds` 完全重合，处于全局屏幕逻辑坐标，而非窗口局部坐标（不同窗口缩放比也不相同，如 `系统设置` 为 `1280/740 = 1.730`）。驱动读入时必须校验 `wb.width > 0 && wb.height > 0`，并按：
     `scaleX = screenshot_width / wb.width`、`scaleY = screenshot_height / wb.height`、
     `x = (frame.x - wb.x) * scaleX`、`y = (frame.y - wb.y) * scaleY`、`w = frame.w * scaleX`、`h = frame.h * scaleY`
     把 `frame` 变换到截图 PNG 像素空间写入 `ElementRef.rect`。**动作工具（`click`/`scroll`）的 `{x, y}` 参数则直接是截图 PNG 像素，不做任何二次换算**——这一点由 `dsh-desktop-agent/src/geometry.js` 第 9–16 行实测锁死（`screenshot_scale` 不是乘数）。两套语义必须在代码里分开命名（`rectFromFrame()` vs `actionPoint()`），不要混用。
   - 每次 `ux_act` 后强制重新调用 `get_window_state` 刷新 `element_token`（新截屏会使旧 token 报 `stale_element_token`）。
   - `deliveryMode` 默认 `'background'`，仅在配置为 `'foreground'` 时传入 `delivery_mode: 'foreground'`；默认不主动调用 `bring_to_front`，仅当显式开启 `allowBringToFront` 或用户参数要求时才前置窗口。

### 桌面端探针与动作设计

1. **截图采集**：调用 `cua_driver_native__get_window_state({ pid, window_id, include_accessibility_tree: true, max_dimension: targetLongEdge, max_elements: 300 })`。`pid` 与 `window_id` **都必须传**（实测只传 `window_id` 会报 `Missing required integer field: pid`）。
   - 返回的 PNG 经 `readEncodedSize` 检查，若超宿主像素预算（`2048²`）则以更小的 `max_dimension` 重采一次；`mediaType` **必须按白名单校验**为 `image/png` 或 `image/jpeg`（`tools.ts:90,231` 与 `routes.ts:42,142` 只认这两种），driver 返回其他 `mimeType` 时报错，不得错写成 `.jpg`。
   - 将返回的 `elements[]` 映射为统一 `ElementRef[]`（携带 `token`、`role`、`name: label`、`rect: rectFromFrame(frame, window_bounds)`、`parentIndex` 与按白名单算出的 `interactive`）；同时解析 `tree_markdown` 补全只读展示文本（供 `expect.text` 断言使用——实测原生 AppKit 窗口如 QSpace Pro 的 `elements[]` 不含 `AXStaticText`，全靠 `tree_markdown` 补齐；而 Electron/Chromium 窗口的 `elements[]` 反而包含大量带滚动/菜单动作的 `AXStaticText`）。
1. **确定性几何探针（`src/probes/geometry.ts`）**：
   - **桌面 `interactive` 白名单判定（防 Electron 假阳）**：本轮实测 10 个在屏窗口中 `actions` 为空的元素为 **0**——Electron/Chromium 里 `AXStaticText`（VS Code 66/115）、`AXHeading`、`AXToolbar`、`AXOutline`、`AXRow` 全部携带 `[AXScrollToVisible, AXShowMenu]`。因此桌面端**严禁**用 `actions.length > 0` 判 `interactive`，必须采用双条件：**角色命中交互白名单**（`AXButton`/`AXPopUpButton`/`AXMenuButton`/`AXCheckBox`/`AXRadioButton`/`AXTextField`/`AXTextArea`/`AXSearchField`/`AXComboBox`/`AXLink`/`AXTab`/`AXSlider`/`AXSwitch`/`AXIncrementor`/`AXDisclosureTriangle` 等，Windows UIA 对应 `Button`/`Edit`/`CheckBox`/`RadioButton`/`ComboBox`/`Hyperlink`/`TabItem`/`Slider`/`MenuItem`）**或**具备主触发动作（`AXPress`/`AXConfirm`/`AXPick`/`AXIncrement`/`AXDecrement`），且**显式排除**纯展示与容器角色（`AXStaticText`/`AXHeading`/`AXImage`/`AXWindow`/`AXWebArea`/`AXToolbar`/`AXOutline`/`AXTable`/`AXList`/`AXRow`/`AXGroup`/`AXMenuBar`/`AXMenuBarItem`/`AXMenu`/`AXMenuItem`）。
   - `overflow`：检查每个有非零 `rect`（已扣窗口原点并换算到截图空间）的可见控件是否越出截图框（`x < -2 || y < -2 || x + w > shotW + 2 || y + h > shotH + 2`），命中判 P0/P1（`interactive === true` 越界无法点击判 P0，非交互展示控件越界判 P1）。**实测修正排除规则（不再依赖 `AXScrollArea`）**：本轮实测 10 个 macOS 窗口的 `elements[]` 与 `tree_markdown` 中 `AXScrollArea` 总数为 **0**（`cua-driver` 遍历时剪除了无动作滚动容器），故改为排除三类真实合法情形：
     1. **全局菜单栏角色**：`AXMenuBar`、`AXMenuBarItem`、`AXMenu`、`AXMenuItem`（实测 6/10 窗口带回屏幕顶部 `y=0..24` 的全局菜单栏，相对非贴顶窗口 `y < 0` 必误报）；
     1. **可滚列表/表格/网页容器子项**：自身为 `AXRow`/`AXCell`/`AXColumn` 或祖先链存在 `AXOutline`/`AXTable`/`AXList`/`AXScrollArea` 的子项（实测 `系统设置` 18 条、`GitHub Desktop` 1 条越界全部是 `AXRow → AXOutline/AXTable` 的正常滚出项）；
     1. **全幅容器**：控件完整包含整个截图框（背景/根节点）。
   - `overlap`：仅比较**`interactive === true`（按上述白名单，已排除 `AXStaticText` 与容器）且非父子包含关系**的控件对。`parent_index` 已由驱动提供（实测元素表含该字段），直接用真实父子索引排除，不需要「大框包含小框 90%」的启发式兜底；交集占较小控件面积 > 20% 判 P0。
   - `focus`：**直接记 `inconclusive`**，不发送 Tab 按键。实测 `get_window_state` 的 `elements[]` 共 15 个属性（`actions`/`depth`/`element_index`/`element_token`/`enabled`/`frame`/`in_web_content`/`label`/`max`/`min`/`parent_index`/`role`/`selected`/`value`/`value_description`），**不含 `focused`/`AXFocused`**；`cua-driver@0.33.1` 的 `WindowElement` 契约同样未定义该字段。在没有焦点字段的前提下连发 20 次 Tab，只会盲改用户桌面窗口的焦点状态而不产生任何可判定的结果。
   - `truncation` / `contrast` / `console`：原生窗口拿不到可靠静态值，统一记入 `inconclusive`，由 `ux-critic` 引导主模型通过截图复核。
1. **动作映射（`ux_act` / `ux_run_flow`）**：
   - `click` → `cua_driver_native__click`（优先传 `element_token`，无 token 时传截图 PNG 像素 `{x, y}`）；
   - `fill` → 优先 `cua_driver_native__set_value`（有 token 时），失败退化为先点击聚焦再 `cua_driver_native__type_text`；
   - `press` → `cua_driver_native__press_key`，键名用驱动契约的**小写**形式（`press_key` 的 `key` 参数描述原文是「Key name: return, tab, escape, up, down, etc.」）；新增 `hotkey`（如 `["cmd","w"]` / `["ctrl","s"]`）→ `cua_driver_native__hotkey`；
   - `scroll` → `cua_driver_native__scroll`（参数 `direction` 必填，`amount` 可选步数）。
1. **桌面端 `ux_stress`**：
   - `rapid-click`：连续触发 N 次点击，因无网络拦截能力，观测指标改为「是否触发新弹窗/新窗口、按钮状态是否出现 disabled/busy、是否崩溃消失」，`observation.requests` 标 `null`，并在 `StressOutcome.inconclusive` 写入结构化项 `{ probe: 'networkCounting', reason: '原生桌面驱动无 HTTP 拦截能力，仅观测 UI/弹窗状态变化', count: 1 }`；
   - `long-input`：输入 2000 字符 + 特殊符号，重采控件 `value` 比对保留长度（若控件 `value` 不可读，如密码框，同样记结构化 `inconclusive`）；
   - `empty-submit`：清空控件后点击提交，检查是否出现错误提示文本或窗口状态变化。清空依赖 `set_value('')` 的能力探测——驱动不支持时在 `inconclusive` 写入 `{ probe: 'empty-submit', reason: '目标控件不支持清空能力探测', count: 1 }`，不静默当作「已清空」。

## L3：原生移动驱动（Android / iOS）

L3 覆盖真机与模拟器上的原生 Android / iOS、Flutter、React Native 及完整打包的混合 App，补齐网页版测不到的**安全区、软键盘遮挡、触摸热区（dp/pt）、系统手势/返回、横竖屏旋转、端侧崩溃日志**。

### Android 驱动（`src/drivers/android.ts`，L3 优先落地）

全部通过 `node:child_process` `execFile` 调用 `adb`。**注意：`execFile` 只挡住宿主机 shell，`adb shell` 会把参数重新拼成一条命令交给设备端 `/system/bin/sh` 执行**（实测：`adb shell 'echo A; echo B'` 输出两行，`exit=0`；`adb shell echo one ';' echo two` 同样两行）。因此凡进入设备 shell 的值都必须按字段严格约束：

- **按字段拆分标识符白名单（全部禁止前导 `-` 与 `..`，防选项注入与路径拼装）**：
  - `deviceId`（USB 序列号或 `host:port`）：`^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$`；
  - `appPackage` / `bundleId`：`^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_]+)+$`（显式禁止 `/`、`:`、`@` 与前导 `-`）；
  - `androidWebView` socket 名：`^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$`（`auto` 探测先去前导 `@` 再校验）；
  - `uiautomator` 回退路径固定为常量 `/data/local/tmp/ux-audit-ui.xml`，绝不接受外部入参。
- **自由文本（`input text` 的值）**：先拒绝控制字符（`[\x00-\x1f\x7f]`，含 `\n`/`\r`/`\t`/`\0`）；对可打印 ASCII 整体包单引号并把内层 `'` 转义为 `'\''`、空格编码为 `%s`。注意两类边界：① 含字面 `%s`（Android `input text` 会将其解码为空格）或前导 `-` 时，优先走已启用的 ADBKeyboard 广播，否则显式在 `observation` 注明或报错；② `long-input`（默认 2000 字符）经 `adb shell input text` 逐键注入耗时极高，已启用 ADBKeyboard 时走单次广播，否则按 200 字符分片注入并在片间检查 `call.signal` 与单片超时（`15s`）。
- **`keyevent` 封闭映射表**：仅允许 `Back`（`KEYCODE_BACK`）、`Home`（`KEYCODE_HOME`）、`Enter`（`KEYCODE_ENTER`）、`Tab`（`KEYCODE_TAB`）、`Escape`（`KEYCODE_ESCAPE`）、`Delete`（`KEYCODE_DEL`）、`MoveEnd`（`KEYCODE_MOVE_END`）、`DpadUp`/`DpadDown`/`DpadLeft`/`DpadRight`（`KEYCODE_DPAD_*`），不接受任意串。
- 反向验证用例：把转义或前导 `-` 校验去掉后，「含 `;` / `$(...)` / 反引号或前导 `-e` 的输入不会逃逸或注入选项」测试必须变红。

路径来自配置 `adbPath` 或自动查 `PATH`（本机实测 `adb` 可用，`adb version` 首行为 `Android Debug Bridge version 1.0.41`）。

1. **设备与会话**：`adb devices -l` 发现已连接真机或模拟器；仅 1 台在线时自动选中，多台在线且未指定 `deviceId` 时报错列出全部设备序列号，**不静默选第一台**。可选传入 `appPackage` 拉起被测应用：
   - `am start <pkg>` 只对带 LAUNCHER activity 的包有效（实测 `com.android.settings` 成功；无 launcher activity 的包返回 `No activity found`）。采用**两级兜底**：① 先执行 `cmd package resolve-activity --brief <pkg>`（本机实测输出**两行**——首行 `priority=0 ...`，末行才是 `com.android.settings/.Settings`），解析末行含 `/` 的组件名并校验后执行 `am start -n <component>`；② 失败再退 `monkey -p <pkg> -c android.intent.category.LAUNCHER 1`；两级均失败时报错并说明该包没有可拉起的入口。
   - 用 `wm size` 与 `wm density` 读取屏幕硬件物理像素和 `density`（用于 `px → dp` 换算；实测本机 Pixel 4a：`1080x2340`、`density 440`，即 `scale 2.75`、屏宽 `392.7 dp`），并在每次截屏/探针前结合 `dumpsys window displays` 的 `mCurrentRotation` 计算当前旋转方向下的有效显示尺寸 `(effWidth, effHeight)`（`ROTATION_90`/`ROTATION_270` 时宽高互换）。
1. **截图与坐标换算**：`adb -s <serial> exec-out screencap -p` 直接从 stdout 读 PNG 字节（不写手机存储、不留垃圾文件）。
   - **明确不做客户端 `targetLongEdge` 缩放**：实测 `adb shell screencap -h` 仅支持 `-h`/`-p`/`-d`，无任何缩放参数；且本方案不引入 `sips`、Canvas 或额外图像库。实测 `1080×2340`（2,527,200 px）低于宿主 `normalizedImageMaxPixels`（`4194304`）1.66 倍余量，宿主 `sharp` 零缩放直通；1440p 级机型（`1440×3200` = 4,608,000 px）经 `dsh-attachment-local` `saveImage` 归一化实测输出 **`1373×3051`**（边长损失 4.7%），清晰可读。因此 Android 端直接提交原始 PNG 交由宿主归一化，并在 `ux_open`/`ux_screenshot` 的 `note` 写明「Android 端不支持 `targetLongEdge` 客户端缩放，已按设备原分辨率采集（超宿主像素预算时由附件存储自动归一化）」。
   - **坐标契约（P0，防宿主归一化与横屏旋转双偏移）**：
     1. 截图经工具层 `attachments.saveImage` 完成后，**必须把最终返回给主模型的 `ref.width` / `ref.height` 通过 `driver.syncShotFrame(ref.width, ref.height)` 回传给驱动**，作为 `ElementRef.rect` 与后续坐标反算的唯一 `(shotWidth, shotHeight)`——避免 1440p 机型下模型看的是 `1373×3051` 而驱动仍按原始 `1440×3200` 反算导致的 4.7% 右下角漂移；
     1. 坐标反算基准使用**当前旋转方向的有效显示尺寸** `(effWidth, effHeight)`（`ROTATION_0`/`180` 为 `wmWidth×wmHeight`，`ROTATION_90`/`270` 为 `wmHeight×wmWidth`——实测 `wm size` 在横屏下仍恒返竖屏 `1080x2340`，不能直用），按 `deviceX = round(x * effWidth / shotWidth)`、`deviceY = round(y * effHeight / shotHeight)` 反算给 `adb shell input tap` / `swipe`，并在 `ux_act` 参数描述里写明「坐标一律在最近一次返回截图的像素空间内」。
1. **控件树与元素索引**：`adb -s <serial> exec-out uiautomator dump /dev/tty` 获取当前窗口 XML 层级树（兼容旧机 `/dev/tty` 失败时自动回退到固定路径 `/data/local/tmp/ux-audit-ui.xml` + `cat` + 清理）。
   - **解析前先截断**：`/dev/tty` 输出尾部会附带一行 `UI hierchary dumped to: /dev/tty`（实测，含原样拼写错误），解析器必须截到 `</hierarchy>` 为止，否则 XML 解析必然失败。
   - **显式超时、降级与按需刷新（不借用 `probe: []`）**：实测单次 dump 耗时 **2.678s**（13,674 字节 / 37 node）。加 `input tap` 与截图后单步动作逼近 5s，30 步剧本若每步强制刷树将超 120s。约定：dump 超时 `8s`；超时或空树时沿用上一次控件树并标 `stale: true` + `dumpMs` 实际耗时。在 `ux_run_flow` 中，**不复用 `probe: []` 控制刷树**（[tools.ts](../../packages/dsh-ux-audit/src/tools.ts) 第 672/688/721 行中 `probe: []` 与未传 `probe` 等价且与刷树无关），而是新增独立可选字段 `refreshTree?: boolean`（默认 `true`）；当步骤声明 `refreshTree: false` 时跳过本步末尾 `readElements()` 并置树为脏（`stale: true`），若后续步骤需要按索引/文本定位控件或执行几何探针且树为脏，驱动在执行该步前**自动按需刷新一次**，绝不拿旧树错点。
   - 用极简零依赖 XML 解析器提取节点属性：`text`、`content-desc`、`resource-id`、`class`、`bounds="[x1,y1][x2,y2]"`、`clickable`、`focusable`、`enabled`、`focused`、`password` 及真实父子索引 `parentIndex`；同步把每个节点 `bounds` 映射到最新 `syncShotFrame` 像素空间写入 `ElementRef.rect`。
   - **Flutter / Compose 兼容提示**：若节点树仅返回极少根节点（典型如未开启语义树的自绘页面），在 `ElementSnapshot` 与工具返回中显式标注 `treeSparse: true`，主模型可退化为基于截图坐标操作。
1. **原生移动专属探针**：
   - `touch-target`：结合 `wm density` 将可点击控件 `bounds` 换算为 `dp`（`dp = px * 160 / density`；本机 `density 440` 时 `48dp = 132px`），小于 `48×48 dp` 报 P1（Material Design 标准）。
   - `safe-area`：从 `dumpsys window displays` **先读取 `mCurrentRotation=ROTATION_X`，再匹配对应旋转行**的 `nonDecorInsets=Rect(left, top - right, bottom)`（实测四方向同时输出：`ROTATION_0` 为 `Rect(0, 136 - 0, 66)`、`ROTATION_90` 为 `Rect(136, 0 - 0, 66)`，不匹配当前方向旋转后必取错），由此构造顶/底/左/右四条非零不安全带。
     - **判定对象不限于叶子节点**：实测 `/tmp/ux-ui.xml` 中 3 个 `clickable="true"` 节点包含非叶子 `android.view.ViewGroup`（Android Material 按钮/卡片常把 `clickable` 标在容器上），故判定对象为「`clickable="true" && enabled="true"` 且未铺满整屏（`height < effHeight * 0.9 || width < effWidth * 0.9`）的控件」；
     - **几何包含方向**：只要控件矩形与任一不安全带相交（两轴交集均 > 2px——**含控件完全落在 inset 内被刘海/状态栏盖死的情形**），且**该控件并未反向完整包住整个不安全带**（仅排除整屏背景/全幅遮罩容器），判 P1 `可点击控件落入系统安全区外`。
   - `focus`（**Android 完整设计**）：
     - **静态聚焦可达性（0 额外 dump，复用当前树）**：扫描 `clickable="true" && enabled="true"` 的非全幅交互节点，若其自身 `focusable="false"` 且所有后代均无 `focusable="true"`（外接键盘/无障碍开关无法到达），报 **P1 `可点击控件不可聚焦（focusable=false）`**；
     - **有界按键焦点走查**：通过封闭 `keyevent` 表发送 `KEYCODE_TAB`（若连续 2 次 `TAB` 后树中无任何 `focused="true"` 节点，则补试 1 次 `KEYCODE_DPAD_DOWN` 兼容仅响应方向键的视图），每次按键后读取 `uiautomator dump` 中 `focused="true"` 节点的签名 `${resourceId}|${class}|${text}|${bounds}`：
       - 步数上限 `Math.min(focusableInteractiveCount + 1, 6)`、总墙钟上限 `20s`，全程传播 `call.signal`；多节点闭合正常循环后提前结束；
       - **焦点陷阱（P0）**：复用 Web 端无误报判据——仅当连续 3 次 `TAB` 死锁在同一节点且屏内仍存在其他 `enabled="true" && focusable="true"` 交互控件时判 P0；
       - **屏外焦点（P1）**：若 `focused="true"` 节点的 `bounds` 完全落在当前有效显示框之外，报 P1 `焦点落到屏外不可见控件`；
       - **诚实未决**：① 若屏内有 `>= 2` 个 `focusable="true"` 控件但发送 `TAB`×2 + `DPAD_DOWN`×1 后始终无 `focused="true"`（部分 OEM/触控模式 Activity 在 `uiautomator` 下不暴露 `focused`），记 `inconclusive` 而非 P0；② 触发 `20s` 预算截断时记 `inconclusive` 标明已覆盖步数；③ `uiautomator` XML 不暴露焦点框视觉样式，焦点态视觉可见性固定记 `inconclusive: [{ probe: 'focus', reason: 'Android uiautomator 不暴露焦点视觉样式，需主模型结合截图复核', count: 1 }]`。
   - `overflow` & `overlap`：复用 `src/probes/geometry.ts`（含真实 `parentIndex` 父子排除，越界参照当前旋转有效显示尺寸）。
   - `console`（端侧日志）：会话启动时 `adb logcat -T 1` 挂后台流式采集。**过滤不能只按初始 `appPackage` 的 PID**——`ANR in` 由 `system_server` 打印，应用崩溃重启后 PID 也会变，只按初始 PID 过滤会**漏掉全部 ANR 与重启后的崩溃**。约定：按 tag 白名单（`AndroidRuntime:E`、`AndroidRuntime:F`、`ActivityManager` 中的 `ANR in`、`chromium:E`、`flutter:E`）+ 包名子串双重匹配，而非单一 PID。子进程必须挂常驻 `on('error')`（否则 `ChildProcess` 的 `error` 事件会击崩宿主），并有事件条数上限与环形截断。`ux_probe(['console'])` 检出 Crash/ANR 直接判 P0。
   - `contrast` / `truncation`：标 `inconclusive`，由主模型看图复核。
1. **软键盘遮挡（`ux_act` 的副产物，不是独立探针）**：在 `fill` 动作聚焦输入框后，① 读 `dumpsys input_method` 的 `mInputShown` 判断软键盘是否弹出（实测该输出不含键盘像素矩形）；② 从 `dumpsys window displays` 解析 `InsetsSource type=ITYPE_IME frame=[l,t][r,b] visible=true`（本机 Pixel 4a 实测确认存在该行）得到真实 IME 物理像素区域，与聚焦后重采树中目标输入框 `bounds` 求交——交集高度占输入框高度 > 20% 时在 `ActionResult.observation.keyboardOcclusion` 报遮挡并记 P0 证据（若 `mInputShown=true` 但旧版 Android < API 30 无 `ITYPE_IME` 行，则返回 `{ shown: true, occluded: null, inconclusiveReason: '设备未暴露 ITYPE_IME 矩形，需主模型看图复核' }`）。**独立调用 `ux_probe` 无法测它**——实测无焦点时 `mInputShown=false`，此刻只能返回 `inconclusive`。
1. **动作与压测**：
   - `click` → 计算控件中心点（或显式坐标，按上文契约反算）执行 `adb shell input tap x y`；
   - `fill` → 先 tap 聚焦，再输入文本。**中文输入限制如实处理**：`adb shell input text` 仅原生支持 ASCII；遇到非 ASCII（如中文）时，必须通过 `adb -s <serial> shell ime list -s` 检查 ADBKeyboard 是否**已安装且已启用**（仅安装未启用发广播无响应，本机实测该命令返回已启用 IME ID 列表）；未启用则明确报错并提示改用英文测试串或启用 ADBKeyboard，**绝不静默丢弃中文字符**；
   - `press` → 映射 `Back`/`Home`/`Enter`/`Tab`/`Escape`/`Delete`/`MoveEnd`/`Dpad*` 到 `adb shell input keyevent`（走封闭映射表）；
   - `scroll` / `swipe` → `adb shell input swipe x1 y1 x2 y2 durationMs`（坐标同样先按最新截图空间与当前旋转反算）；
   - `ux_stress` 四种模式在 Android 的观测与清空契约：
     - `rapid-click`：连点 N 次，观测 UI 变化与 `logcat` 崩溃，并在 `StressOutcome.inconclusive` 写入 `{ probe: 'networkCounting', reason: 'Android 原生驱动无 HTTP 拦截能力', count: 1 }`；
     - `long-input`：按上文 ADBKeyboard 单次广播或 200 字符分片注入（尊重 `call.signal`），重采 `uiautomator` 对比控件 `text.length`；若目标为密码框（`password="true"`）或自绘视图导致 `text` 不可读，记结构化 `inconclusive`；
     - `empty-submit`：聚焦目标输入框后执行 `KEYCODE_MOVE_END` + 全选删除（API 31+ 用 `input keycombination 113 29` + `KEYCODE_DEL`，旧版按当前 `text.length` 批量 `KEYCODE_DEL`），重采 `uiautomator` 校验已清空后再点击提交；若密码框或自定义控件无法确认清空，记结构化 `inconclusive` 而不假装已清空；
     - `rotate`（新增）：**先读并保存** `settings get system accelerometer_rotation` 与 `user_rotation` 的原值（含 `null`），再 `settings put system accelerometer_rotation 0` + `user_rotation 1/0` 切换横竖屏，刷新当前旋转有效尺寸并检查旋转后是否崩溃或触发 `overflow`/`overlap`/`safe-area`；`finally` 与 `close()` 双重兜底恢复原值（原值为 `null` 时用 `settings delete`）。

### iOS 驱动（`src/drivers/ios.ts`，L3 第二阶段）

本机核查 `xcrun simctl` 当前未安装完整 Xcode（`xcode-select -p` → `/Library/Developer/CommandLineTools`，`xcrun: error: unable to find utility "simctl"`），且未安装 `idb`，因此 iOS 驱动设计为**环境准入门禁 + 分阶段能力**：

1. **准入门禁**：`process.platform === 'darwin'` 且 `xcrun --find simctl` 成功才注册 `ios` 驱动；否则 `targetType: 'ios'` 直接返回清晰前置引导（需安装完整 Xcode）。**没有可用 `simctl` 时不交付 Mock 驱动的实施分支**——未验证的驱动不进代码库。
1. **设备歧义**：所有 `simctl` 子命令**不得硬编码 `booted`**，须先 `xcrun simctl list devices booted --json` 取 UDID 列表；仅 1 台时自动选中，多台时报错列出全部 UDID 与设备名，与 Android 侧同一原则。
1. **基础层（仅需 `xcrun simctl`，零第三方依赖）**：
   - 设备发现、应用拉起（`simctl launch <udid> <bundleId>`）、状态栏/外观切换（`simctl ui <udid> appearance dark|light`）、截屏（`simctl io <udid> screenshot`）、系统日志采集（`simctl spawn <udid> log show`）。
   - `log show` **必须带时间窗**（`--start` 取会话开始时间，`--end` 取当前），否则会扫出全量历史日志；这一点与 Android 的流式 `logcat` 机制不同，采集实现不能共用同一套假设。
   - 截图为 2×/3× 物理像素，`idb ui tap` 吃逻辑 `pt`；坐标按 `pt = x * logicalWidth / shotWidth` 反算，与 Android 同一契约。
1. **交互与控件树层（按优先级探测）**：
   - 首选 `idb`（Facebook iOS Development Bridge）：`idb ui describe-all --json` 取无障碍控件树（坐标为 pt，直接与 `44×44 pt` HIG 热区标准比对），`idb ui tap` / `idb ui text` / `idb ui swipe` / `idb ui key` 执行交互；
   - 未装 `idb` 时仍允许「只读截屏 + 日志审查模式」，并在 `capabilities.actions` 中声明空集，不静默失败；
   - 真机 iOS 需 WebDriverAgent（WDA）签名与开发者证书，复杂度显著高于模拟器，明确留作 L3 后续可选适配，**不在本方案预留空钩子**。

## 工具面、配置项与技能增量

### 工具面变更（保持 8 个工具名不变）

所有增量参数均为**可选字段**；不传 `targetType` 时默认 `'web'`，保证 v1 全部调用与既有剧本 100% 向后兼容：

| 工具 | 增量入参 | 增量返回 / 行为变化 |
| --- | --- | --- |
| `ux_open` | `targetType?: 'web'\|'cdp'\|'desktop'\|'android'\|'ios'`（默认 `'web'`）；**`url` 改为可选**（`web` 必填 `url`；`cdp` 必填 `cdpUrl` 或 `androidWebView`，`url` 可选——传入时导航，省略则审计当前页；其余端由驱动校验并在运行时报错，因为参数 schema 表达不了条件必填）；`viewport` 增加 `'tablet'`；`cdpUrl?`、`pageMatch?`、`androidWebView?`（仅 socket 名或 `auto`）；`app?`、`windowId?`（桌面）；`deviceId?`、`appPackage?`/`bundleId?`（移动） | 返回增加 `targetType`、`capabilities`、`targetLabel`（桌面为应用/窗口名，移动为设备/包名）。**输出 schema 同步调整**：`url` 与 `title` 改为可空（`oneOf: [{type:'string'},{type:'null'}]`，非 Web 端填 `null`），`docWidth`/`docHeight` 填窗口/屏幕尺寸，`overflowX` 改为 `oneOf: [{type:'integer'},{type:'null'}]`（非 Web 端填 `null`，**不填 `0`**——`0` 在 Web 语义里是「断言无水平溢出」，属伪绿）。`render` 的截图块标题改用 `targetLabel`，不再直接用 `args.url`（`url` 可选后会是 `undefined`，且 `exactOptionalPropertyTypes: true` 下过不了 typecheck）。 |
| `ux_screenshot` | 无破坏变更；桌面/移动不支持 `fullPage` 时降级为当前窗口/屏幕并在 `note` 写明；不支持的 `clip`/`format`/`scale` 同样在 `note` 写明降级结果 | 按驱动策略返回降采样图 + 磁盘路径 |
| `ux_probe` | `checks` 枚举新增 `'touch-target'`、`'safe-area'`；**省略 `checks` 时只跑 `driver.capabilities.probes`**，不再跑全量 `PROBE_NAMES` | 不支持的检查项统一进 `inconclusive`，绝不伪装 0 findings |
| `ux_act` | `action` 枚举新增 `'hotkey'`、`'swipe'`；新增可选 `x?: number`、`y?: number`（**截图像素空间**）、`direction?`、`amount?`、`keys?: string[]` | 支持控件索引/文本/坐标三选一；移动与桌面支持坐标兜底（如自绘页面）；`fill` 的返回值新增 `observation.keyboardOcclusion`（移动端）。**输出 schema 需同步补三处**（现为 `additionalProperties: false`，漏加会被运行时校验拒绝或静默丢弃）：① `observation?: json`（`fill` 的键盘遮挡观测）；② `stale?: boolean`、`dumpMs?: integer`、`treeSparse?: boolean`（树刷新降级状态，移动端用）；③ `url` 改为可空 `oneOf`。 |
| `ux_stress` | `mode` 枚举新增 `'rotate'`（仅移动驱动支持）；`selector` **改为可选**（`rotate` 不需要目标控件，现为 `required: true` 会被参数校验直接拒绝） | **输出 schema 新增 `inconclusive`**：现为 `additionalProperties: false` 且无该字段，非 Web 端「无法计 HTTP 请求」等未决项会被静默丢弃；统一采用结构化 `[{ probe, reason, count }]`（与 `ux_probe` 同构），**不写自由字符串** |
| `ux_run_flow` | 剧本步骤 `action` 同步支持 `'hotkey'`、`'swipe'`、`'rotate'`；`FlowStep` 补 `x`/`y`/`direction`/`amount`/`keys`/`durationMs` 与 `refreshTree?: boolean`；`viewport` 支持 `'tablet'`；**剧本顶层**新增可选 `targetType`（与 `steps` 平级的独立字段，不是 `steps` 的包裹层） | 校验剧本声明的 `targetType` 与当前 run 一致，不匹配直接报错防误跑。**`StepOutcome` 新增 `inconclusive` 字段并透传到输出 schema**（现 `additionalProperties: false` 且无该字段，会把 `report.inconclusive` 静默丢弃、返回 `ok: true` 的伪绿）；**顶层与 `steps[]` 各步对称聚合 `inconclusive`**，两处 schema 都要声明。`'rotate'` 作为剧本 `action` 时分派到 `ux_stress` 的 `rotate` 模式，而不是 `ux_act`。 |
| `ux_report` | 无入参破坏变更；**`ReportInput.url` 改为 `string \| null`**（非 Web 端 `describeTarget().url` 就是 `null`，`strict: true` 下不能赋给 `string`；传空串会渲染出空的 `·  ·` 分隔符），**另加** `targetType` 与 `targetLabel` | `report.html` 页眉展示平台类型、目标应用/URL、视口/分辨率；**页头模板改为按 `url === null` 分支渲染**（非 Web 端不渲染 `· url ·` 段，直接展示 `targetLabel`），安全头与转义逻辑不变。同步更新 `test/routes.spec.mjs:196` 的 `ReportInput` 夹具。 |
| `ux_close` | 无变更 | 按驱动执行安全清理（`close(reason)`：释放 profile 锁 / 断开 CDP 并成对复原 `Emulation` 覆写 + 清 `adb forward` / 停 `logcat` 进程 / 恢复 `rotate` 设置），绝不强杀用户应用 |

> **新增输出字段的落点清单（防漏改）**：`stale`/`dumpMs`/`treeSparse` 需同时出现在 ① `ElementSnapshot`（`driver.ts`）② `ux_open` 输出 schema ③ `ux_act` 输出 schema 三处；`inconclusive` 需同时出现在 ① `ProbeReport` ② `StressOutcome` ③ `StepOutcome` ④ `ux_probe` ⑤ `ux_stress` ⑥ `ux_run_flow`（顶层 + `steps[]`）六处。任一遗漏都会因 `additionalProperties: false` 报错或被静默丢弃。

> `ux_probe` 与 `README.md` 里各有一份探针散文清单（[tools.ts](../../packages/dsh-ux-audit/src/tools.ts) 第 440–444 行的 `description` 拼接串与第 450 行的 `checks.description`「omit for all of them」、`README.md` 第 19 行），`checks` 的 enum 却来自 `[...PROBE_NAMES]`。新增探针后 enum 会自动带上，但模型看到的描述仍是旧清单——**这三处散文必须同步更新**（漏掉第 450 行那句会让「省略即全量」的错误语义留在提示词里），否则模型不知道新探针存在、也不知道省略 `checks` 已改为只跑驱动能力集。

### 配置项增量（[config.ts](../../packages/dsh-ux-audit/src/config.ts)）

保持设置卡克制，仅在现有 7 项基础上调整 1 项、新增 3 项（共 10 项，全部 `.volatile()`，[client.js](../../packages/dsh-ux-audit/src/client.js) 由 `UI.ConfigForm` 自动渲染无需手改控件）：

| 字段 | 变更 | 默认值 | 说明 |
| --- | --- | --- | --- |
| `defaultViewport` | 扩展枚举 | `'desktop'` | `'desktop' \| 'tablet' \| 'mobile'`；`description` 补 `tablet = 768×1024` |
| `desktopDeliveryMode` | 新增 | `'background'` | `'background' \| 'foreground'`，传给 L2 `cua-driver`；自绘桌面应用需 `'foreground'` |
| `desktopAllowBringToFront` | 新增 | `false` | 是否允许 L2 审计将目标窗口提至前台（默认关闭，防抢用户焦点） |
| `adbPath` | 新增 | `''` | Android `adb` 可执行文件路径；留空自动从 `PATH` 查找 |

### `ux-critic` 技能分端清单（[skill.ts](../../packages/dsh-ux-audit/src/skill.ts)）

技能正文保留原有「挑刺三角色 + 确定性探针 + 主模型美学复核 + P0/P1 报告」主干，改为按目标类型分流：

- **Web / H5 / 混合套壳（`web` / `cdp`）**：桌面（1440×900）+ 平板（768×1024）+ 手机（390×844）三端巡检；`web` 端 7 类探针（`overflow`/`truncation`/`overlap`/`contrast`/`focus`/`console`/`touch-target`，无 `safe-area`），`cdp` 在 Android WebView 模式下多 1 类 `safe-area` 共 8 类；3 类表单压测；纯键盘 Tab/Enter/Esc 走查。
- **原生桌面（`desktop`）**：先查窗口尺寸/DPI 清晰度与层级，跑 `overflow` + `overlap` 几何探针（其余 6 类记 `inconclusive`），走查快捷键（`Esc` / `Cmd+W` / `Enter`）、空状态与表单压测；**强制对 `focus`、`contrast`、`truncation` 等 `inconclusive` 项做截图目测复核**。
- **原生移动（`android` / `ios`）**：必查安全区（顶部状态栏/刘海 + 底部手势条）、`48dp`/`44pt` 触控热区、软键盘弹出遮挡输入框（随 `fill` 观测）、系统返回键/右滑返回、横竖屏旋转（`rotate`）、端侧崩溃/ANR 日志（`console`）、Android 静态聚焦缺口与有界按键焦点走查；同样强制对视觉对比度与文本截断做截图复核。

## 分期实施路线与验收判据

每期均须独立通过**全仓**四门禁（`node scripts/aggregate.mjs --check`、`pnpm run check:host`、`pnpm typecheck`、`pnpm test`），且测试必须能被对应缺陷击穿（反向验证）。

### Phase 1：底座抽象 + L1 落地（合并执行）

原「Phase 0 零行为变更」不再单列：抽象缝隙需要**第二套真实适配器**才成立（`web` 与 `cdp` 同时接入 `AuditDriver` 才是真缝隙），为单一实现先造接口层属过度设计。因此底座抽象与 `cdp` 驱动在同一期落地。

- **改动**：
  1. 抽出 `src/driver.ts`（含 `DriverCallContext`）与 `src/session.ts`；`web`/`cdp` 合并进 `src/drivers/playwright.ts`；**同步迁移 4 个测试的 import**（`test/e2e.spec.mjs:23`、`test/shots.spec.mjs:13` 取自 `../lib/browser.js`，`test/probes.spec.mjs:14` 取自 `../lib/probes.js`，`test/stress.spec.mjs:17-18` 取自 `../lib/stress.js` 与 `../lib/flow.js`）——不再保留纯转发壳层。若 `ReportInput` 增字段，`test/routes.spec.mjs:196` 的夹具同步调整。
  1. `tablet` 视口、`hasTouch` 与 `sameShape` 重建逻辑（不含 `isMobile`、不含 `deviceScaleFactor`）；流内 `action:'viewport'` 走持久 `CDPSession` 的 `Emulation.setTouchEmulationEnabled` 原地切换。
  1. `touch-target` 探针（含**元素自身 `display: inline`** 行内链接豁免单测 + 反向验证），并与既有 `INTERACTIVE` 选择器对齐。
  1. `src/drivers/playwright.ts` 的 cdp 连接器（协议 + loopback 双校验、多页歧义报错、`androidWebView` `adb forward tcp:0` 桥接与清理、非破坏性断开、`Emulation.clearDeviceMetricsOverride` + `setTouchEmulationEnabled(false)` + `detach()` 成对复原）。
  1. **CDP Android WebView `safe-area` 探针**（`env(safe-area-inset-*)` 探针节点注入 + 不安全带相交判定 + 四边全 0 时 `inconclusive` 兜底），仅在 `androidWebView` 模式下进 `capabilities.probes`。
  1. `ux_probe` 的默认集改为 `driver.capabilities.probes`；`ux_open` 输出 schema 的 `url`/`title`/`overflowX` 可空化（`oneOf` 而非 `nullable`）；`ux_probe` 的 description 与 README 探针清单同步。
- **验收**：
  1. 单元与集成测试覆盖 `tablet`、`touch-target`（含 `<p><a>` 正文链接不报、按钮化 `<a>` 仍报）、CDP 协议/loopback 拒绝、多页歧义报错、`adb forward` 参数安全与清理、`overflowX: null` 不被当作 0、`safe-area` 四边全 0 时进 `inconclusive`；
  1. 真实端到端：用独立带 `--remote-debugging-port` 的系统 Chrome 实测 `targetType: 'cdp'` 完成开页、探针、压测、报告与断开，验证 `ux_close` 后目标 Chrome 进程与标签页仍存活未被关闭，且 `pointer: coarse` 已复原为 `false`；
  1. 反向验证：把 `hasTouch` 换成 `isMobile` 后，`innerWidth` 断言必须变红；把行内豁免判据改回检查父元素 `display` 后，正文链接误报测试必须变红。

### Phase 2：L2 落地（原生桌面驱动）

- **改动**：
  1. `src/drivers/desktop.ts`（`ctx.tools.execute` 携带当次 `exec.token` 作为 `parent` 与 `ToolCallId('<callId>:ux:<n>')` 调度 `cua_driver_native__*`、未装 `dsh-desktop-agent` 清晰报错、`deliveryMode`/`allowBringToFront` 配置读取、`close()` 清理）；
  1. `src/probes/geometry.ts`（`rectFromFrame()` 扣 `window_bounds` 原点后按宽高线性换算、越界排除全局菜单栏角色与可滚列表容器子项、`interactive` 用交互角色白名单 + 主触发动作判定、按真实 `parent_index` 排除父子重叠）；
  1. `ux_act` 新增 `hotkey` 与坐标兜底；`ux_probe` 对原生不支持项输出 `inconclusive`；桌面 `focus` 直接标 `inconclusive`。
- **验收**：
  1. Mock `cua_driver_native__*` 注册表测试：正常开窗、被遮挡/无窗报错、**同一窗口分别按「扣原点」与「不扣原点」换算，前者 0 越界而后者报多条越界**（证明原点修正确实生效）、`AXStaticText`/`AXRow`/`AXMenuBar` 不产生 `overflow` 与 `overlap` 假阳、坐标不二次乘 `screenshot_scale`、token 刷新、父子重叠排除、未安装 `dsh-desktop-agent` 降级提示、缺省不调用 `bring_to_front`；
  1. PTC 部署下的嵌套调度测试：携带 `parent` 时不被判 `UNKNOWN_TOOL`，`signal` 取消能传播到原生调用；
  1. 本机 macOS 真窗验证（选一个系统自带非破坏窗口如计算器/访达，经用户确认权限已就绪）：完成 `ux_open` → `ux_probe` → `ux_report` → `ux_close`，确认 `report.html` 带桌面目标信息且同源 CSP 正常；
  1. 停用插件后无残留原生调用与窗口状态改动。

### Phase 3：L3 落地（原生移动驱动）

- **改动**：
  1. 先交付 `src/drivers/android.ts` + `src/probes/logcat.ts`（**字段级**设备 shell 白名单与转义含控制字符/前导 `-` 约束、多设备歧义报错、`resolve-activity` 两级兜底并解析末行组件名、XML 树解析含尾部截断与超时降级、`refreshTree` 按需刷新、`dp` 热区、`safe-area` 按当前旋转取 inset 且不限定叶子、Android `focus`（静态 `focusable` 缺口 + 有界按键走查）、`keyboard-occlusion` 随 `fill` 观测并以 `ITYPE_IME` 求交、`logcat` 按 tag+包名过滤并挂常驻 `on('error')`、`rotate` 压测与双重恢复、中文输入显式报错、`syncShotFrame` 回传 + 当前旋转有效尺寸反算）；
  1. 再交付 `src/drivers/ios.ts`（`simctl` 基础截屏/日志 + `idb` 可选控件树与交互层 + 缺 Xcode/`idb` 清晰前置提示 + `booted` 歧义消除 + `log show` 时间窗）；**无可用 `simctl` 的环境下不实施该驱动**。
- **验收**：
  1. 离线 Mock `execFile` 测试（用真实 Android `uiautomator` XML、`dumpsys window displays`、`logcat` 与 `simctl`/`idb` 样本夹具）：覆盖所有探针、边界与恢复逻辑（`rotate` 异常时 `finally` 恢复原值）；
  1. 注入回归：`input text` 传入 `'; rm -rf /; echo '` 时只产生一次文本输入，设备端不执行第二条命令；`appPackage` 传入 `-e` 或 `pkg/OtherActivity` 被白名单拒绝（去掉校验该测试必须变红）；
  1. `safe-area` 双向回归：控件完全落在顶部 inset 内（被状态栏盖死）必须报 P1；整屏背景容器不得报；横屏下按 `ROTATION_90` 的 `Rect(136, 0 - 0, 66)` 判定而非 `ROTATION_0`；
  1. `focus` 回归：静态 `focusable=false` 的可点击控件报 P1；连续 3 次 `TAB` 死锁同一节点且屏内仍有其他可聚焦控件时报 P0；无任何 `focused` 暴露时记 `inconclusive` 而非 P0；
  1. 真机端到端：本机已连 Pixel 4a（`1080×2340`、`density 440`），跑通完整审计流；若某环境无活跃 Android 设备或完整 Xcode，如实标记为环境前置缺口，不得用 Mock 冒充真机通过；
  1. `ChildProcess` 的 `on('error')` 测试：模拟 `adb` 二进制消失，宿主不崩且工具返回明确错误。

### Phase 4：技能、文档与收口

- **改动**：更新 [skill.ts](../../packages/dsh-ux-audit/src/skill.ts) 分端走查清单、更新 `packages/dsh-ux-audit/README.md`（新增三层能力边界表，并把剧本路径统一为 v1 已定案的 `<项目>/.ux-audit/<flow-name>.json`——现 README 第 44 行写的是 `<项目>/docs/ux-audit/`，与 v1 方案第 204 行的 `.ux-audit/` 不一致，以 `.ux-audit/` 为准，理由是不与项目文档目录治理冲突）、核对 `packages/all/aggregate.yml` 与全仓门禁。
- **验收**：全仓四门禁全绿；真实宿主隔离 profile 验收新配置卡（10 项字段完整渲染且默认值正确）。

## 风险与前置未验证项

### 实施前需用轻量探针核实的未验证项

1. **L2（Windows 坐标系实测）**：`frame → screenshot` 换算（扣 `window_bounds` 原点后按宽高线性缩放）与「动作坐标不乘 `screenshot_scale`」两条契约目前只在 macOS 实测过。macOS 上 `AXWindow.frame` 与 `window_bounds` 完全重合、处于整屏逻辑坐标，10 个窗口的缩放比各不相同（如 `系统设置` 为 `1280/740 = 1.730`，VS Code 为 `1279/1835 = 0.697`），**不存在固定比值**。Windows 高 DPI（125%/150%/200%）下 UIA `frame` 与 `click` 像素空间需在 Windows 机器实测确认。
1. **L3（Flutter/Compose 语义树完整度）**：真实 Flutter / Jetpack Compose 页面的 `uiautomator dump` 节点完整度未压测，`treeSparse` 降级路径的触发阈值需按实测数据校准。
1. **L3（`uiautomator dump` 在复杂页面的耗时分布）**：本机单次 2.678s 是在系统桌面测得的基线；含 WebView/动画/长列表的页面可能显著更慢，8s 超时值需按实测校准。
1. **L3（Android `focus` 走查在真机应用上的有效性）**：本机 Pixel 4a 实测 `uiautomator` XML 确实暴露 `focusable`/`focused`（37 节点中 `focusable=5`、`focused=1`），但按键焦点走查在触控模式 Activity 与不同 OEM 上的稳定性未压测；方案已内置「连续无焦点即记 `inconclusive`」与 20s 墙钟预算兜底，不阻塞交付。
1. **L1b（CDP Android WebView `safe-area` 的真实值）**：`env(safe-area-inset-*)` 的读取方式已在本机 Chrome 实测可用（含 CDP `Emulation.setSafeAreaInsetsOverride` 驱动集成测试的路径），但真机 WebView 在 edge-to-edge 与普通模式下的实际取值未采集；方案已内置「四边均为 0px 时记 `inconclusive` 而非伪绿」的兜底。

### 已在本轮定案、不再列为待验

- **`isMobile` 行为**：已实测 980px 布局，方案改为只用 `hasTouch`。
- **`deviceScaleFactor` 对截图的影响**：已实测 raw CDP 输出与 dpr 无关，方案不设 dpr。
- **桌面焦点字段**：已实测 `elements[]` 无 `focused`，桌面 `focus` 定案为 `inconclusive`。
- **`connectOverCDP` 的 `browser.close()`**：已确认为仅断 WS。
- **Android 截图像素预算**：已实测 `1080×2340` 零缩放通过；1440p 级 `1440×3200` 经 `saveImage` 归一化为 `1373×3051`，方案改为「不做客户端缩放 + `syncShotFrame` 回传最终尺寸」。
- **`parent_index` 可用性**：已实测元素表含该字段，`overlap` 直接用真实父子索引。
- **iOS 环境**：本机确无 `simctl`/`idb`，已转为环境准入门禁。
- **CDP 原地切换触摸语义**：已实测 `Emulation.setTouchEmulationEnabled({enabled:true, maxTouchPoints:5})` 在持久 `CDPSession` 上可原地把 `(pointer: coarse)` 与 `(hover: none)` 翻为 `true`，`detach()` 后立即还原；且 `clearDeviceMetricsOverride` **不会**清除触摸仿真，必须显式 `setTouchEmulationEnabled({enabled:false})`。方案据此定案：`open()` 跨 `desktop ↔ mobile/tablet` 仍重建 `BrowserContext`（保 `hasTouch` 语义一致），流内 `action:'viewport'` 走持久 CDP 覆写并在 `close()` 成对复原。
- **Android `clickable` 是否只落在叶子节点**：已实测 3 个 `clickable="true"` 节点中有非叶子 `android.view.ViewGroup`，故 `safe-area` 与 `focus` 判定对象改为「非全幅的 `clickable && enabled` 控件」，不再限定叶子。
- **`dumpsys input_method` 能否给出键盘像素矩形**：已实测不能（只有 `mInputShown` 布尔态），键盘区域改从 `dumpsys window displays` 的 `InsetsSource type=ITYPE_IME frame=[l,t][r,b]` 取。
- **`adb shell` 单引号转义是否足够**：已实测可防设备端命令逃逸，但仍需补控制字符与前导 `-` 约束（防选项注入），已写入 L3 字段级白名单。
- **`cmd package resolve-activity --brief` 输出格式**：已实测为两行（首行 `priority=0 ...`，末行 `com.android.settings/.Settings`），解析规则明确取末行。

### 已知边界（本方案明确不做）

1. **不做 iOS 真机 WDA 自动签名与部署**：涉及 Apple 开发者证书与 Provisioning Profile，不在插件职责内；iOS 首期面向模拟器（`simctl` + `idb`），**不预留 WDA 空钩子**。
1. **不做 Android 无根中文输入法自动安装**：插件不擅自向用户手机安装第三方 APK（如 ADBKeyboard），遇到非 ASCII 输入且未装输入法时显式报错引导。
1. **不绕过系统权限与反作弊**：macOS 录屏/辅助功能 TCC 权限、Android USB 调试授权均由用户手动授予；桌面端不规避游戏反作弊保护。
1. **不替代业务功能测试框架**：本插件专注 UI/UX 视觉、布局、交互健壮性与可回归走查，不做单元测试或后端接口契约测试。

## 附录：盲审记录

### 第一轮（双席盲审，42 条）

- 审查对象：本文件冻结版（`sha256 641f6268543a1c32d977b7195a9631e852419afd79b12e0a8a60b1d902581dbb`，`HEAD 0d81b4d41`，336 行）
- 第一席（Root）自审 35 条；第二席（独立只读子代理，路由 `magpie/group/auto`）独立盲审 17 条；去重合并 **42 条**（P0×6、P1×19、P2×17）
- 审查期间文档保持冻结，未做任何修改；本附录之外的修订均为审查结论落地
- 两席分歧的裁定（以实测为准）：
  1. 第二席将 `deviceScaleFactor: 2` 判为 P0（称截图像素按 `clip × scale × dpr` 放大）。实测 raw CDP `Page.captureScreenshot({clip:{…,scale}})` 在 dpr=1/2/3 下输出完全相同，`shots.ts` 全程走 raw CDP、无一处 `page.screenshot`，故该条不成立，降为 P2（副作用是改变页面 DPR）。
  1. 第二席称文档写入本机用户家目录绝对路径「直接命中 public 隐私守卫」。实测 `scripts/check-global-rules.mjs` 的 `DEFAULT_RULES_DIR` 只指向 `global-rules/`，不扫 `docs/`，故未击穿门禁，但仍违反仓库惯例，维持 P1（该路径已从正文移除）。
  1. 第二席称 `am start <pkg>` 无法拉起应用。实测带 LAUNCHER activity 的包可以（`com.android.settings` 成功），无 launcher 的包返回 `No activity found`，故改为 P1「需两级兜底」（`resolve-activity` → `am start -n`，再退 `monkey`）。
- 本轮新增实测证据（供后续复核）：`isMobile` × `hasTouch` × dpr 的 `innerWidth`/`pointer:coarse` 矩阵；raw CDP 与 `page.screenshot` 在 dpr 下的像素差异；`cua-driver` 10 个窗口的 `frame` 与截图尺寸比值；真机 `1080×2340`/`density 440` 的 dp 换算与截图像素预算；`uiautomator dump` 耗时 2.678s 与尾部提示行；`dumpsys window displays` 的 `nonDecorInsets` 与 clickable 节点分布；`adb shell` 参数重拼与 `adb forward tcp:0` 的原子端口分配。

### 第二轮（单席盲审，23 条）

- 审查对象：第一轮修订后的本文件冻结版（`sha256 c1125b0ce30c21bd9d00d9fb8804ae13f3de318912e973c0ebf7162564d6e298`，`HEAD 0d81b4d41`，435 行，57,233 字节）
- **席位状态如实披露**：本次**仅单席**。`list_subagent_models` 只返回 `magpie/group/auto` 一条路由，探测 `magpie/claude-opus-4-6` 与 `magpie/deepseek-reasoner` 均被拒（`is not allowed for this Session`），按 `blind-review` 规则不以同路由凑数，由 Root 独立完成全量源码核验与真机/真窗/真浏览器实测，审查期间工作区冻结未改。
- 发现 **23 条**：规格轴 15 条（P0×6、P1×9）、规范轴 8 条（P2×8）。逐条修正落点：

  | 编号 | 缺陷要点 | 修正落点 |
  | --- | --- | --- |
  | S-1 [P0] | 桌面 `frame → 截图` 换算漏减 `window_bounds` 原点，非贴左上的窗口 `overflow` 全量误报（VS Code 9/114、系统设置 43/48） | 「桌面端探针与动作设计」换算公式 + 实测对照表 |
  | S-2 [P0] | `AXScrollArea` 排除规则实测命中 0 次，且未排除全局 `AXMenuBar` | 改为排除全局菜单角色 / 可滚容器子项 / 全幅容器三类 |
  | S-3 [P0] | 桌面 `interactive` 用 `actions.length > 0`，Electron 窗报 47 条 P0 重叠假阳 | 改为交互角色白名单 + 主触发动作，显式排除纯展示与容器角色 |
  | S-4 [P0] | `touch-target` 行内链接豁免检查父元素 `display`，导致 `<p><a>` 全部误报 | 改为检查 `<a>` 自身 `display === 'inline'` |
  | S-5 [P0] | Android `safe-area` 几何包含方向写反、未按当前旋转选 inset、叶子限定漏检容器按钮 | L3 `safe-area` 判据重写 |
  | S-6 [P0] | Android 截图缩放自相矛盾；宿主 `sharp` 归一化与横屏旋转双重击穿坐标反算 | 明确不做客户端缩放 + `syncShotFrame` 回传最终尺寸 + 按当前旋转有效尺寸反算 |
  | S-7 [P1] | `cdp` 的 `url` 被列为必填，与附着既有页面冲突 | `ux_open` 参数行改为 `web` 必填 `url`、`cdp` 必填 `cdpUrl`/`androidWebView` |
  | S-8 [P1] | 多处新增输出字段未同步到 `additionalProperties: false` 的 schema 与 `AuditDriver` 接口 | 新增「落点清单」，逐工具写明 schema 与接口改动 |
  | S-9 [P1] | 复用 `probe: []` 作「跳过刷树」开关，语义冲突且污染后续定位 | 改为独立 `refreshTree?: boolean` + 树脏时按需刷新 |
  | S-10 [P1] | L1 触摸仿真与 CDP 视口覆写未闭合（流内 `viewport` 步、`clearDeviceMetricsOverride` 清不掉触摸） | 流内走持久 `CDPSession` 原地切换；`close()` 成对复原四步 |
  | S-11 [P1] | `ReportInput.url` 为必填 `string`，非 Web 端 `null` 无法赋值 | 改为 `string \| null` + 页头按 `null` 分支渲染 |
  | S-12 [P1] | 矩阵承诺 Android `focus` 与 CDP `safe-area`，正文与分期验收完全空白 | **按用户裁定补齐两项探针的完整设计与验收用例**（见 L3 与 L1b 章节） |
  | S-13 [P1] | Android 命令白名单允许前导 `-` 与 `/`；`input text` 未约束控制字符与长度 | 改为字段级白名单 + 控制字符拒绝 + 分片注入与超时 |
  | S-14 [P1] | `idleTimer` 未在 `exclusive()` 期间暂停，长流程结束瞬间被关停 | 状态约定新增「长流程防空闲误杀」 |
  | S-15 [P1] | 软键盘遮挡未指明 IME 像素来源；`fill`/`empty-submit` 缺输入法检测与清空策略 | 改用 `ITYPE_IME.frame` 求交 + `ime list -s` 检测 + 清空回读契约 |
  | N-1 [P2] | `inject = []` 行号引用错误（实为第 63 行） | 已改为第 63 行 / 第 76 行分别标注 |
  | N-2 [P2] | Phase 1 测试迁移清单漏 `test/stress.spec.mjs` | 已改为 4 个测试文件并注明 `routes.spec.mjs` 夹具 |
  | N-3 [P2] | `dispose()` 与 `close()` 并列形成浅双方法 | 驱动只保留单一幂等 `close(reason?)`，停用职责归 `AuditSession.dispose()` |
  | N-4 [P2] | 多处数字与措辞不一致（探针数、iOS 真机、兜底级数、归一化尺寸、探针描述行号） | 逐处改为 7/8 类分端口径、两级兜底、`1373×3051`、第 440–444 + 450 行 |
  | N-5 [P2] | 附录称第二席为「异族模型子代理」，日志无法证实 | 已改为「独立只读子代理，路由 `magpie/group/auto`」 |
  | N-6 [P2] | 称与 `dsh-desktop-agent` 调用机制「完全相同」，实际改了子调用后缀 | 已如实注明 `:ux:` 后缀与 `ToolCallId()` 品牌构造差异 |
  | N-7 [P2] | `AuditDriver` 辅助类型未给出字段边界 | 已展开 `TargetDescriptor`/`ElementSnapshot`/`ActionRequest`/`ActionResult`/`StressRequest`/`StressOutcome`/`InconclusiveItem` |
  | N-8 [P2] | 未验证项 #4 已被实测结案；`L404` 遗漏 macOS 比例说明 | 移入「已在本轮定案」，换算说明改为线性缩放 + 实测对照表 |

- 本轮经实测/读码复验成立、免于误改的主张：`dsh-tools` 支持 `oneOf` 表达可空字段（`schema.d.ts:68-72`）；`ToolRuntime` 公开 `get`/`execute`，L2 懒探测可行；`@deepseek-ai/dsh-llm` 已是 optional peerDependency；`adb shell` 单引号 + `'\''` 转义经真机验证可防命令逃逸；`cua-driver` 的 `press_key`/`scroll`/`hotkey` 参数契约；`test/` 各文件 import 行号准确。
- 本轮新增实测证据：`cua-driver` 10 窗的 `window_bounds` 与截图尺寸（`系统设置` 缩放比 `1.730`，非固定 1.5）与扣原点前后越界数对照；10 窗 `AXScrollArea` 计数为 0；10 窗 `actions` 非空率 100% 及 Electron 窗 `overlap` 假阳数（Chrome/Edge 各 47 条）；`<p><a>` 自身 `display: inline` 而父元素 `block`；真机 `dumpsys window displays` 四方向 `nonDecorInsets` 与 `ITYPE_IME` 行；`/tmp/ux-ui.xml` 37 节点中 `focusable=5`/`focused=1`/`clickable=3`（含非叶子 `ViewGroup`）；`cmd package resolve-activity --brief` 两行输出；`Emulation.setSafeAreaInsetsOverride` 可驱动 `env(safe-area-inset-*)`（Chrome 实测 `top=44 bottom=34`，与 `viewport-fit` 无关）；`setTouchEmulationEnabled` 原地翻转 `pointer: coarse` 且 `clearDeviceMetricsOverride` 不清触摸；`dsh-attachment-local` 把 `1440×3200` 归一化为 `1373×3051`。
