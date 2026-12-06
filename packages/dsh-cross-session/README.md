# @logictan/dsh-cross-session

让模型新建一个**平级顶层会话**并向另一个会话投递消息的子插件。

## 为什么需要它

DSH 自带两条跨会话路径，都不覆盖本插件这一格：

- **Agent Teams**（`@deepseek-ai/dsh-agent-team`，0.2.2-rc.2 起转正并默认挂载）的成员是**子会话**：侧栏以子代理地址（`openSession({parentSessionId, childSessionId})`）打开，`send_message` 只能联系同一棵 subagent 树内的成员。
- **`session_send_message`**（上游 `@deepseek-ai/dsh-tool-session-control`）能向任意普通顶层会话投递，但**不创建**会话，且默认关闭、只在 Web composition 里出现。

模型要「自己开一个新会话，再和它一来一回」，缺的就是本插件提供的两个工具。

## 获取方式：按需加载

两个工具**不占常驻工具位**——它们装在一个名为 `cross_session` 的 toolset 里，模型先看到一行目录，需要时再点名加载：

```
get_tools({"toolset": "cross_session"})
→ Loaded toolset "cross_session". Tools now in your list (2): session_create, session_send_message
```

这样在模型用不到的时候，两个工具的 schema 一分 token 都不花。

## 两个工具

| 工具 | 作用 |
|---|---|
| `session_create({task, cwd?})` | 新建一个普通顶层会话（出现在侧栏、有自己的历史与目录），并把 `task` 作为它的第一条消息投递进去。返回 `session_id`。 |
| `session_send_message({session_id, message})` | 向指定会话投递一条消息。接收方在下个步骤边界读到它；空闲会话被唤醒，冷会话会先恢复。 |

两者都走宿主自己的普通会话路径（`ctx.sessionController.create` / `.prompt`），所以插件造出来的会话与用户从 GUI 新建的会话没有区别：侧栏可见、可继续、可归档。

## 行为边界

- **投递即返回**：`session_send_message` 只确认接收方**已接收**（返回 `{accepted: true}`），不等待回复，也不报告对方做了什么。要让对方回话，需要它自己调用同样的工具。
- **不跨工作区乱建**：`cwd` 落在某个已登记工作区的目录上时，新会话挂进该工作区（侧栏可见）；目录不属于任何工作区时退化为裸 `cwd`，会话照常工作，但不会出现在任何侧栏分组里——这是宿主 `attachSession` 要求 `cwd` 与工作区路径严格相等导致的。
- **归档会话拒绝投递**：与 GUI 行为一致，向已归档会话发消息会被拒绝，需先取消归档。
- **不绕过宿主检查**：`session/not-found`、`session/writer-held`、`session/agent-busy`（目标是子代理会话）等错误原样透出。

## 安装

随聚合包 `@logictan/dsh-plugins-all` 一起安装，或单独：

```bash
dsh plugin --profile <profile> add @logictan/dsh-cross-session
```

安装后需重启该 profile 的宿主进程，工具才会出现在模型工具列表里。

## 已知限制

- 投递消息在接收方会话里仍是 `source.kind = "user"`（宿主 `sessionController.prompt` 的既有行为，界面上也显示为用户消息），**但正文带 sender 信封**：开头是 `<system-reminder>\nSession <发送方 id> sent a message: …\n</system-reminder>`，与宿主自己子代理转发的呈现方式一致，接收方模型能据此知道是谁在说话并回信到该 id。上游 `session_send_message` 则改 `source.kind` 为 `agent-message`，那需要自建消息通道，本插件不做。
- 每次投递都新铸 `requestId`，因此重复发送同一句话不会被宿主的去重逻辑吞掉；反过来，**重试同一次投递会产生两条消息**。
- 没有内建邮箱或队列：同一目标被并发投递时，行为由宿主的 `writer-held` / 会话队列决定。

## 验证

单测覆盖工具契约（含「不带 workspaceId 就不进侧栏」与「`prompt` 必须有 signal」两条真机发现的缺陷）：

```bash
node --test
```

端到端验证记录见仓库 `docs/research/2026-12-06-cross-session-autonomy.md` 的后续更新。