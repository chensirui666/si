# `session_mcp_tool_loads` 会话加载的 MCP 工具

一行记录某个会话通过 `tool_search` 加载的一项远程工具，以及对应的工具结果消息。

## 运行案例

用户已经接入了提供资料查询工具的 MCP 服务，在会话中请助手查一下公司的照片归档规范。

| 写入时机 | 这张表写入什么 |
| --- | --- |
| 保存首条成功的 `tool_search` 结果时 | 同一事务写入加载记录与隐藏系统启用记录，`result_message_id` 指向搜索结果。同批后续结果保存时将隐藏记录顺移到批次末尾，整批结束后才发往模型。 |

## 字段

| 字段 | SQLite 类型 | 可空 | 数据库规则 | 含义与应用规则 |
| --- | --- | --- | --- | --- |
| `session_id` | `TEXT` | 否 | 四列 PK 之一。与 `result_message_id` 组成 FK → `messages(session_id, id)` | 加载工具的会话。 |
| `server_id` | `TEXT` | 否 | 四列 PK 之一 | 远程工具所属的 MCP 服务 ID。 |
| `credential_ref` | `TEXT` | 否 | 四列 PK 之一 | MCP 服务使用的凭据引用标识，用于识别这次加载对应的配置。 |
| `remote_tool_name` | `TEXT` | 否 | 四列 PK 之一 | MCP 服务提供的原始工具名。 |
| `result_message_id` | `TEXT` | 否 | 与 `session_id` 组成上述 FK | 成功执行 `tool_search` 的工具结果消息 ID。一条结果可以对应多项工具。 |

## 写入规则

- 四列主键为 `(session_id, server_id, credential_ref, remote_tool_name)`。重复加载同一项时保留已有行。
- 搜索结果保存时重新检查目录和授权，并在同一事务写入加载记录。空结果与保存前取消不会创建记录。批次中断后可从原来的工具批次恢复启用。应用对照当前 MCP 工具目录清理已失效的加载记录。

[表定义与写入](../../packages/coding-agent/src/session-store.ts#L119) · [目录更新后的清理](../../packages/coding-agent/src/session-store.ts#L529) · [MCP 工具标识](../../packages/coding-agent/src/mcp/manager.ts#L59)
