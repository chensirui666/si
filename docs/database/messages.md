# `messages` 消息

一行代表一条已持久化的消息。用户消息、助手回复、工具结果和内部 `system` 记录沿同一会话的顺序保存，用于重建模型请求。网页聊天和会话导出只展示对用户可见的消息。

## 运行案例

用户发送「请建议怎么按拍摄日期归档照片」，助手直接回复「可以按年和月建文件夹」。

| 写入时机 | 这张表写入什么 |
| --- | --- |
| 服务端接收用户提交时 | 新增一条 `data.message.role = 'user'` 的消息，正文是用户的原话。这条消息和 [`runs`](runs.md) 的运行记录一起保存。 |
| 服务端保存助手的完整回复时 | 新增一条 `data.message.role = 'assistant'` 的消息，内容块存放回答的文字。两条消息使用相同的 `run_id`，各自有独立的 `id`。 |

## 字段

| 字段 | SQLite 类型 | 可空 | 数据库规则 | 含义与应用规则 |
| --- | --- | --- | --- | --- |
| `seq` | `INTEGER` | 否 | PK，插入时由 SQLite 分配 | 会话的恢复顺序。同批还有结果写入时，尚未发送的 MCP 启用记录移到这些结果之后。 |
| `session_id` | `TEXT` | 否 | 与 `run_id` 组成 FK → `runs(session_id, id)` | 消息所属会话。 |
| `run_id` | `TEXT` | 否 | 与 `session_id` 组成上述 FK | 产生该消息的运行 ID。应用只接受聊天任务（`task`）的消息。 |
| `id` | `TEXT` | 否 | 与 `session_id` 组成 UNIQUE | 会话内的消息 ID，与 `data.id` 一致。每次聊天任务首条用户消息的 ID 等于运行 ID。 |
| `data` | `TEXT` | 否 | 合法 JSON | 完整消息记录，结构为 `ConversationMessage`。 |

## `data` 的内容

| JSON 字段 | 含义与应用规则 |
| --- | --- |
| `id`、`clientMessageId` | 消息 ID。用户提交产生的首条消息还保存本次提交 ID。 |
| `message` | 正文及角色。用户消息保存输入，助手消息保存文本、思考和工具调用等内容块，工具结果保存工具名、调用 ID、结果及错误标记。成功归档的长文本在结果内容中保存预览和全文路径。时间 `timestamp` 使用 Unix 毫秒。 |
| `message.snapshot`、`message.sections`、`message.toolsAdded`、`message.toolsRemoved` | 内部 `system` 记录。快照保存开场正文、命名提示分段及有序工具定义，增量在变化处追加。分段值为 JSON `null` 表示删除该分段。工具定义和撤下均以工具名定位。 |
| `toolCall`、`toolErrorCode` | 工具结果通过 `assistantMessageId` 和 `contentIndex` 指向同一次运行中之前保存的工具调用。还可保存实际参数与工具错误码。 |
| `mcpActivationFor` | 可选。隐藏工具启用记录关联的助手消息 ID。 |
| `memoryExcluded` | 可选。值为 `true` 表示模型输出或目标续跑指引由关闭长期记忆后的视图生成。关闭长期记忆时，缺少此标记的旧判定理由不会发给模型。 |
| `imageOmitted` | 工具结果含图片时，写入库前保留文本块，并设此值为 `true`。 |
| `skillInvocation`、`extension` | 可选。分别保存用户调用 Skill 的信息和扩展插入消息的来源信息。 |
| `attachments`、`references` | 可选。分别保存附件元数据和其他会话的引用摘录及快照信息。 |
| `fileOperation` | 可选。记录本条消息涉及的文件路径，以及读取（`read`）或修改（`modified`）类型。 |
| `fileChange` | 可选。成功的内置 `edit` 或 `write` 可以保存文件路径、操作类型、增删行数和预览片段。超出预算或无法作为文本比较时记录省略原因。网页据此恢复差异卡片和最近一轮的文件汇总。模型请求继续使用 `message` 中的工具结果。 |
| `presentedFiles` | 可选。主会话成功调用 `present` 后保存各文件的绝对路径和可选说明，刷新后据此恢复交付物卡片。点击时服务重新检查文件是否位于当前工作区，再按对应操作读取或打开。见[文件访问范围](../development.md#查看交付物)。 |
| `todoList` | 可选。保存成功的 `todo_write` 工具结果所携带的完整待办清单，用于恢复聊天里的任务进度。 |
| `toolDisplay` | 可选。保存工具结果的界面展示文本。模型历史使用 `message` 中的结果。 |

[表定义与恢复校验](../../packages/coding-agent/src/session-store.ts#L114) · [消息结构](../../packages/coding-agent/src/types.ts#L20) · [各角色的消息结构](../../packages/model/src/types.ts#L5)

成功的搜索结果和对应的 [`session_mcp_tool_loads`](session_mcp_tool_loads.md) 在同一事务保存。隐藏启用增量用 `mcpActivationFor` 关联所在批次的助手消息。每次保存同批结果时，事务也把启用增量放在已保存结果之后。批次中断时，模型历史先补齐结果未知的调用，再应用已保存的启用增量。

## 长工具结果归档

主模型收到结果前，会话会为超出文本限额的结果写入独立 UTF-8 文件。文件按会话 ID 的哈希存放在 `<数据库路径>.files/tool-results/` 下，每条归档使用单独文件名。消息表保存结果的预览、路径和执行状态，重启后可按原路径回读。 [目录与预览生成](../../packages/coding-agent/src/tool-result-retention.ts#L65) · [正式入口验收](../../packages/server/test/tool-result-retention-webserver.test.ts)
