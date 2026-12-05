# @logictan/dsh-ux-audit

UI/UX 审计工具组：把「多端巡检 + 探针 + 走查 + 分级报告」做成主 Agent 可调用的薄工具，浏览器由插件自己拉起，截图直接回主模型，不引入 VLM 运行时。

## 为什么不是「截图给模型看」了事

截图能看出留白与层级，看不出三件事：某个元素的 `scrollWidth` 比 `clientWidth` 大多少、12px 正文的实际对比度是 3.1 还是 4.6、连点五次提交到底发出了几个请求。这三件事都是确定的算术，所以由 Playwright 在页面内测量，把数字交给模型；模型的职责只剩「这个数字是不是问题、有多严重」这种需要判断的部分。

同样地，走查不用第二把 VLM key：主模型自己就是多模态的，`ux_open` 返回的元素索引表让它能说「点第 7 个」而不是「点那个蓝色的按钮」。

## 八个工具

懒加载工具组 `ux_audit`，第一次调用时由主模型自己装载。

| 工具 | 作用 |
| --- | --- |
| `ux_open` | 按 `targetType` 打开目标（web/cdp/desktop/android/ios），返回元素索引表与首屏截图 |
| `ux_screenshot` | 视口 / 整页 / 指定元素截图；整页超预算自动分段 |
| `ux_probe` | 确定性探针：overflow / truncation / overlap / contrast / focus / console / touch-target / safe-area（按端能力集，测不了的进 `inconclusive`） |
| `ux_act` | 按选择器 / 元素索引 / 截图坐标点击、填值、按键、滚动、热键、滑动 |
| `ux_stress` | 破坏性输入：狂点提交、超长输入、空值提交、旋转（移动端） |
| `ux_run_flow` | 执行一份可复跑剧本（多步流程），步骤支持 rotate / hotkey / swipe |
| `ux_report` | 汇总本次运行的分级报告（带平台类型与目标），生成 HTML 并返回预览地址 |
| `ux_close` | 关闭本次运行的目标，释放 profile 锁 / CDP 附着 / adb forward / logcat |

`ux_open` 的 `targetType` 决定驱动：`web`（自启 Chrome）、`cdp`（附着 Electron/Tauri/WebView2 或 Android 调试 WebView）、`desktop`（原生桌面，复用 `@logictan/dsh-desktop-agent` 的 Cua Driver）、`android`（adb）、`ios`（simctl + 可选 idb）。默认 `web`，v1 调用完全向后兼容。

## 三层能力矩阵

视觉美学与交互合理性始终由主模型看截图判断；跨端差异只收口在底层驱动（采集截图、控件树、执行动作、收集确定性探针），对外不裂变工具组、报告链路与评审方法论。每个驱动显式声明它**真正能测**的探针（`capabilities.probes`），平台测不了的数据一律记入 `inconclusive` 并提示主模型结合截图复核，**绝不返回 0 findings 伪装通过**。

| 维度 | `web` / `cdp` | `desktop`（原生桌面） | `android` / `ios`（原生移动） |
| --- | --- | --- | --- |
| 覆盖对象 | 网页、混合 H5；Electron/Tauri/WebView2、Android 调试 WebView | Windows/macOS 原生应用、Qt、Flutter Desktop、自绘应用 | Android 真机/模拟器、iOS 模拟器 |
| 通道 | Playwright `launchPersistentContext` / `connectOverCDP` | `ctx.tools.execute` 调度 `cua_driver_native__*` | Android：adb + uiautomator + logcat；iOS：simctl + idb |
| overflow / overlap | DOM 精确 | 控件 frame 扣窗口原点换算后越界/重叠（排除菜单栏、滚动容器子项、全幅容器） | 控件 bounds 越界 / 可交互 bounds 重叠 |
| contrast / truncation / focus | 精确 / 精确 / Tab 走查 | `inconclusive`（看图） | Android：静态 focusable + 有界 TAB 走查，contrast/truncation `inconclusive`；iOS：`inconclusive` |
| console | console.error + pageerror + requestfailed | `inconclusive` | Android logcat Crash/ANR；iOS 模拟器日志 |
| touch-target（新增） | 移动/平板视口 < 44×44 CSS px（行内正文链接豁免） | 不适用 | Android < 48dp / iOS < 44pt |
| safe-area（新增） | 仅 `cdp` Android WebView 模式测 `env(safe-area-inset-*)` 相交 | 不适用 | 按当前旋转取 `nonDecorInsets`，非全幅控件相交判 P1 |

运行产物落在 `$DSH_HOME/ux-audit/<run-id>/`：`shots/` 截图、`report.html` 报告、`findings.json` 结构化结论。报告通过宿主 webServer 托管，带 `default-src 'none'` 的 CSP，页面上的任何文本都经过转义——报告与被测页面同源，被测页面能打印到 console 的任何字符串都会进入报告。

## 浏览器

用系统 Chrome，不下载浏览器二进制：

```ts
chromium.launchPersistentContext(`${DSH_HOME}/ux-audit-profile`, { channel: 'chrome' })
```

`playwright-core` 是普通 dependency（实测安装后 13 MB，不含浏览器二进制——用的是系统 Chrome）。持久化 profile 的意义是登录态：审计后台页面不需要每次重新登录。默认无头，可在插件设置里改为可见。

## 截图预算

宿主的附件归一化会把超过 2048² 的图降采样，降完的图看 12px 正文的对比度就不可靠了。所以截图默认把长边压到 1280（CDP `clip.scale`，不引图像库），整页截图同时受「长边 2048」和「总像素 2048²」两个约束分段，宁可多回几张清晰的图，也不回一张被宿主压糊的。

## 可复跑剧本

剧本是 `<项目>/.ux-audit/<flow-name>.json`，由主模型第一次走通流程后写出，之后 `ux_run_flow` 直接重放（与 `skill.ts` 的指引、`.gitignore` 口径一致，不用 `docs/` 下的路径）。文本定位在动态列表和虚拟滚动下会漂移，所以定位到多个候选时直接报错，不静默取第一个——静默取第一个意味着测试悄悄测了别的东西，而报告是绿的。

## 设置

`Settings → Plugins → ux-audit → configuration`：

| 字段 | 默认 | 含义 |
| --- | --- | --- |
| `profileDir` | 空 | Chrome profile 目录；留空用 `$DSH_HOME/ux-audit-profile`，登录态在此持久化 |
| `headed` | `false` | 显示浏览器窗口；关闭时无头运行，不抢焦点 |
| `defaultViewport` | `desktop` | `ux_open` 未指定视口时用哪个：`desktop` 1440×900 / `tablet` 768×1024 / `mobile` 390×844 |
| `targetLongEdge` | `1280` | 截图长边上限，超过等比缩小，小于不放大；要原尺寸在调用里传 `scale: 1` |
| `idleTimeoutSec` | `300` | 空闲多少秒后关闭目标；`0` 表示不自动关闭。所有操作执行期间暂停倒计时 |
| `maxFindings` | `200` | 单次报告最多条目，超限时报告显式标注截断条数 |
| `runRetentionDays` | `7` | 产物保留天数；`0` 表示不清理 |
| `desktopDeliveryMode` | `background` | 原生桌面审计的窗口投递方式；`background` 不抢焦点，自绘应用需 `foreground` |
| `desktopAllowBringToFront` | `false` | 是否允许原生桌面审计把目标窗口提到前台；默认关闭以免抢焦点 |
| `adbPath` | 空 | Android adb 可执行路径；留空从 `PATH` 查找 |

`idleTimeoutSec` 与 `runRetentionDays` 都把 `0` 当作「关闭该功能」，读取时用 `??` 而不是 `||`——后者会把显式的 0 吞掉，把用户关掉的功能又悄悄打开。

## 已知边界

1. 焦点探针只判定「有焦点样式 / 没有焦点样式」，不判定样式好不好看。
2. 渐变或图片背景上的文字对比度无法计算，记为 inconclusive 而不是猜一个值。
3. 无障碍（a11y）树、ARIA 语义完整性不在 v1 范围。
4. 修复本身不归插件：插件产出分级报告与复验，改代码由主 Agent 做。
