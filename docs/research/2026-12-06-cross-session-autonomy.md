# 会话互建互通：宿主已给什么、还差什么、插件该做什么

> 状态：一手信源调研 + 本机读码。核验日期 2026-12-06。
> 本机宿主 `@deepseek-ai/dsh` 0.2.1-rc.2；npm `latest` 0.2.2-rc.5、`alpha` 0.2.3-alpha.4（均为 RC/alpha，无 GA）。
>
> 事实分档：**实测**（本机命令输出）、**读码**（官方包源码/文档，附包名与符号）、**推演**（未验证的设计判断）。

## 问题

用户问的是「一个会话自动新建另一个会话，并与其他会话沟通」。这句话包含两件独立的事，宿主对它们的态度完全不同：

1. **新建**：会话 A 造出会话 B（B 出现在侧栏、有自己的历史与 cwd）。
2. **互通**：A 与 B 互相发消息。

含混之处在于「另一个会话」指哪种会话——是**平级顶层会话**，还是挂在 A 下面的**子会话**。宿主只把后者做成了模型工具。

## 宿主当前给出的三种形态

| 形态 | 谁创建 | 互通范围 | 成熟度 | 模型可调用 |
|---|---|---|---|---|
| 子代理 / Agent Teams | 父会话 | 同一 subagent 树内，任意成员互发 | 0.2.2-rc.2 起转正并默认挂载 | 是 |
| `session_send_message` | 不创建 | 任意普通顶层会话，可跨 Workspace | 0.2.3-alpha.1 新增，默认关闭，仅 Web | 是 |
| `ctx.sessionController` / `ctx.agents` | 插件或 GUI 客户端 | 无内建互通，需自行投递 | Host 服务，非模型工具 | 否（仅代码） |

### 子代理树与 Agent Teams

`@deepseek-ai/dsh-agent-team` 在 0.2.2-rc.2 由 `dsh-experimental-agent-team` 转正，并由 `@deepseek-ai/dsh-base` 的 `cordis.patch.yml` 默认挂载两行（`agent-team`、`tool-agent-team`，实测取自 0.2.2-rc.5 的 `package/cordis.patch.yml` 第 366–372 行）。

成员是**子会话**，不是顶层会话：面板以 `openSession({ parentSessionId, childSessionId, mode: 'continuable' })` 的子代理地址打开成员（`dsh-experimental-client-ui-agent-team/lib/client.js` 第 485–489 行；稳定版 `dsh-client-ui-agent-team` 同构）。

互通由 subagent 运行时拥有：`sendMessage()` 允许活着的根与常驻可续成员，按 Session id 联系**同一棵树**内任意根或可续成员；目标在下一个步骤边界收到 Steer，空闲目标被唤醒，冷目标先恢复（`dsh-subagent` README 第 78 行）。官方限制写得很直白：「Communication stays within one tree — members cannot message unrelated Teams」（`dsh-agent-team` README 的 Known Limitations）。

Team 模式每个根会话默认关闭，需在会话菜单勾选，或给 `agent-team` 行配 `defaultEnabled: true`（默认 `false`）。

### `session_send_message`

`@deepseek-ai/dsh-tool-session-control` 提供唯一的模型工具 `session_send_message({ session_id, message })`，返回 `{ message_id }`。它经 `ctx.sessionController.resolveAgent(id)` 解析目标后 `steer()`，消息源是 `agent-message`/`form: 'relay'`，正文前缀 `Session <caller id> sent a message: `（`package/src/index.ts` 第 60–160 行）。

它**不创建会话**，也**不等回复**；默认关闭，只在 Web composition 出现（`dsh-web-app` 的 `cordis.patch.yml` 第 134–136 行 `disabled: true`），headless/sdk/acp 没有。

### Host 服务

`ctx.agents.create({ sessionId, meta: { cwd, ... }, agentOptions, setup })` 与 `resume({ resumeSessionId, ... })` 可造/重开会话，`AgentHandle` 只有 `{ agent, dispose }`，驱动方法在 Agent 本体（`followup` / `steer` / `inject` / `cancel` / `whenIdle`）。

`ctx.sessionController` 的 `create` / `fork` / `prompt` 是 Host 类方法，`@Remote` 装饰器只控 Gateway 导出，插件可绕过 Gateway 直接调（0.2.1-rc.2 的 `dsh-api-session-controller/lib/index.js`：`create` @755、`prompt` @925、Remote 直通 @3206/3218）。`prompt` 的来源固定为 `{ kind: 'user', rpcId, ...principal }`，`principal` 取自可选的 `ctx.invocation`，插件直调时为 `undefined`——**即消息在接收方看来是真人发的**。

## 跨顶层会话投递的已知拦截条件

读码可见四类拒绝，插件必须自己兜：

1. **`session/agent-busy`**：目标 Session 由 subagent 路由持有——`resolve()` 经 `hasApiSessionSubagentOwner` 返回该错误（@225 调用、@141 抛出），`prompt` 内部兜底也抛它（@961）；另有 `header.origin === 'subagent'` 直接拒（@1693）。
2. **`session/writer-held`**：目标正被另一个写者持有（@243）。
3. **归档**：`workspaceRegistry.archivedSessionIds` 命中即拒——`session_send_message` 显式检查了两遍，说明这条检查必须由调用方自己做。
4. **无越权模型**：`remoteAccess.allows()` 只拦 `list` / `search`，不拦 `prompt`。插件若不加自己的策略，就等于任意会话可向任意会话投递。

## 插件化需要哪些宿主契约

按可行性排序：

1. **造会话**：`ctx.agents.create({ sessionId, meta: { cwd } })`。宿主不代发 sessionId，需自己生成唯一 id（`session-<uuid>` 形态）；`meta.cwd` 决定目录。
2. **投递**：优先 `agent.followup(m)` / `agent.steer(m)`；跨进程语义或需冷恢复时用 `ctx.sessionController.prompt`，但要接受「来源记为 user」。
3. **互通回执**：宿主没有内建邮箱。要么照抄 `send_message` 的 `agent-message` 源与 sender 前缀，要么维护自己的消息表；回执语义只能做到「投递箱已接受」，做不到「对方已处理」。
4. **侧栏可见**：`session/created` 事件会触发 `api-session/added`（`lib/index.js` @2981），所以 `ctx.agents.create` 造出的会话会自动进列表——**这块不用自己做**，是本次调研里最省事的一条。

## 与既有第三方实现的关系

`@nanmicoder/dsh-agent-teams`（0.1.32，2026-12-01）自称解决「多代理团队协作」，但其成员是 `continuable DSH sub-agents`，仍是**子会话**形态，没有跨出同一棵树。它与宿主 Agent Teams 属同一档，不构成本问题的现成答案。

本仓既有包也没有现成落点：`dsh-worktree-session` 只在 `agent/pre-step` 把现有会话的 cwd 移进工作树，不建会话；`dsh-goal-resume` 是唯一「驱动别的会话」的样板（`sessionController.resolveAgent(sessionId)` 重开并 arm goal，`src/index.js` @87/@142）。

## 结论

- **「子会话互建互通」已由宿主提供**（0.2.2-rc.2 起，Agent Teams，默认挂载、按会话开启）。若需求本质是「主会话分派子任务并回收」，升级宿主 + 开会话菜单开关即可，不必写插件。
- **「模型自动创建平级顶层会话并互相对话」宿主仍未开放**：`session_send_message` 只发不建，`sessionController` 能建但不是模型工具。要模型驱动，只能自研插件把三步拼起来。
- 自研的代价集中在三处：sessionId 自造、投递来源伪装成 user（影响审计与 UI 呈现）、越权与归档检查要自己写。侧栏可见性不是问题。

## 落地：`@logictan/dsh-cross-session`

结论之上补了实现，并在隔离 profile（独立 `DSH_HOME`，端口 10099）里真机跑通。

两个工具都走宿主普通会话路径：`session_create` 调 `ctx.sessionController.create` 再 `.prompt({mode:'queue'})`，`session_send_message` 只做 `.prompt`。

真机实测又翻出三个读码时没看出来的缺陷，均已修复并补了对应单测（都做过变异验红）：

1. **`prompt(request, signal)` 的第二个参数必填**。只传 request 时宿主内部首行 `signal.throwIfAborted()` 直接抛 `Cannot read properties of undefined`，工具返回错误文本。首版就栽在这里。
2. **只传 `cwd` 造出的会话不进侧栏**。`create` 仅在给了 `workspaceId` 时才调 `workspace.attachSession()`；而不给 workspaceId 的会话虽然能完整运行（实测跑完一轮并回复了 `PEER-OK`），却不出现在 `workspace.json` 的任何分组里。修正为按目录反查工作区并传 `workspaceId`。
3. **`attachSession` 要求会话 `cwd` 与工作区 `path` 严格相等**，所以「任意目录 + 侧栏可见」不成立；目录不属于任何工作区时只能退化为裸 `cwd`（会话可用、不进分组）。

端到端证据（同一隔离实例）：

- `session_create({task:'Reply with exactly: PEER2-OK', cwd: <默认工作区>})` → 返回 `session-14dea318-…`，该会话日志出现 `assistant/message: PEER2-OK`。
- `session_send_message({session_id: 'session-14dea318-…', message:'Reply with exactly: BACK-OK'})` → 返回 `Delivered to session …`，该会话日志出现 `assistant/message: BACK-OK`。
- `workspace.json` 的 `sessionIds` 含 `session-14dea318-…`，即侧栏可见。

### 后续：与 envelope 对齐 + 渐进披露

拉 `origin/main`（`7a28e624a`，本分支与其零差异）核对 `dsh-context-envelope` 后确认：**envelope 本身不生产子代理消息，也不识别 subagent 出身**。它只在 `llm.forAdapter` 边界按 `source.kind`（`NOTE_KINDS`：`runtime-context` / `time-context` / `force-rules` / `plugin:openviking-memory`）给已有消息套 `<system-reminder>`，逐消息逐文本块、幂等。真正加 sender 身份并设定 `source = {kind:'agent-message', form:'relay', senderSessionId}` 的是 `@deepseek-ai/dsh-subagent`（`createAgentMessage`，正文首块 `Agent <id> sent a message: `），投递走 `sendToParent → sendWaking`，空闲 `followup`、运行 `steer`。该包只导出 `name`/`inject`/`apply`，包装逻辑私有，只能照抄写法。

平级顶层会话**不能**复用 `subagents.sendMessage`——它强制父子血缘（`authorizeLineage` 要求 `parentSession === parent.id`，否则 UNAUTHORIZED）。因此本插件照抄 envelope 的呈现方式而不改 source：

- 正文改为 `<system-reminder>\nSession <senderId> sent a message: <body>\n</system-reminder>`，正文字面量 `</system-reminder>` 先转义，防止载荷提前闭合标签；`session_create` 的首个任务同样带信封，让新会话知道发起者 id 并能回信。
- `source` 保持 `user`（`sessionController.prompt` 只接受 `SessionPromptRequest`，`commands.prompt(request, source)` 是私有成员，插件无法自定 source）。
- 两个工具改由 `@logictan/dsh-tool-toolsets` 的 `cross_session` toolset 承载，模型经 `get_tools` 点名后 schema 才进上下文。
- 该 toolset 依赖 `@logictan/dsh-tool-toolsets` 提供 `toolsets` 服务；隔离 profile 只装本插件时启动会报 `pending (waiting for service: toolsets)`，需同装 provider（聚合包已含）。

隔离 profile 复验（端口 10099）：`get_tools({"toolset":"cross_session"})` 返回 `Loaded toolset "cross_session". Tools now in your list (2): session_create, session_send_message`；`session_create` 建出 `session-4ce7bd52-…`，其日志首条 user 消息正文正是上述信封（`Session session-1969380e-… sent a message: Say PEER3-OK`），该会话回复 `PEER3-OK`，且已在 `workspace.json` 的 `sessionIds` 中。

插件实现见 `packages/dsh-cross-session`，行为边界与限制写在该包 README。

## 未验证项

1. **插件直调 `sessionController.prompt` 的实跑行为**——本报告依据的是「`ctx.invocation` 可选，插件直调时为 undefined」的读码推论，未在真机跑通一次跨会话投递。
2. **同一 Session 被两方并发投递**的排队与丢弃语义（宿主只给了 `writer-held` 与 `agent-busy` 两个错误码，未说明竞态窗口）。
3. **`ctx.agents.create` 造出的会话在 GUI 列表的刷新时序**：`api-session/added` 会发，但客户端是否需主动拉一次 `session/list` 才能看见，未实测。
4. **0.2.3-alpha 的 `session_send_message` 是否会在后续 RC 进入非 Web composition**——目前只在 `dsh-web-app` 声明，headless 无此工具。