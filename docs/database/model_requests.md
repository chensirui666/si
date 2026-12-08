# `model_requests` 模型请求

一行代表一次实际发往模型服务商的请求。同一模型步的重试共用 `step_id`，每次发送都有独立的请求 ID。主对话电表从这些记录汇总，经会话快照和 WebSocket 更新同步给网页。

| 字段 | SQLite 类型 | 可空 | 含义与应用规则 |
| --- | --- | --- | --- |
| `id` | `TEXT` | 否 | PK，发送时分配的请求 ID，也是后续更新的幂等键。 |
| `session_id` | `TEXT` | 否 | FK → `sessions(id)`，计费归属的会话。 |
| `purpose` | `TEXT` | 否 | `main` 主对话、`title` 标题、`compaction` 压缩摘要、`goal-judge` 目标判定。 |
| `run_id` | `TEXT` | 是 | 与会话 ID 共同指向 `runs`。主对话必须有运行 ID。 |
| `step_id`、`step_settled` | `TEXT`、`INTEGER` | 仅 `step_id` 可空 | 逻辑模型步及其结算标记。主对话必填步 ID，辅助请求留空。结算标记为 0 或 1。 |
| `model`、`provider`、`api` | `TEXT` | 否 | 实际使用的模型、提供方和接口。 |
| `stop_reason` | `TEXT` | 否 | `pending` 进行中，终态为 `stop`、`length`、`toolUse`、`error`、`aborted` 或重开时补记的 `interrupted`。 |
| `started_at`、`first_output_at`、`ended_at` | `INTEGER` | 仅 `first_output_at` 可空 | Unix 毫秒。分别保存发送、收到首个非空输出和结束时刻。进行中时，`ended_at` 保存最后一次持久化进度的时刻。 |
| `duration_ms` | `INTEGER` | 否 | 实际请求耗时或已保存的进行中耗时，单位为毫秒。 |
| `input_tokens`、`output_tokens`、`total_tokens` | `INTEGER` | 是 | 总输入、输出、服务商实报总量。总输入已经包含读写缓存分项。 |
| `cache_read_tokens`、`cache_write_tokens` | `INTEGER` | 是 | 服务商报告的缓存读写分项。缺失留 `NULL`，实报零保存 0。 |

发送前取消与重试等待期间取消不产生明细。发送边界先保存 `pending`，首片段与用量变化随后按原 ID 更新。更新检查归属和时间，保留本次未报告的字段。终态拦截迟到的进行中更新。

进程再次独占打开数据库时，在同一事务将遗留的 `pending` 标记为 `interrupted`，并补结算已有主对话请求的模型步。中断请求保留最后一次持久化的计时与用量。对中断发生前尚无证据的耗时或用量，电表只统计已保存的部分。

旧库缺少这张表时启动补建，无明细的历史运行可从已有助手消息恢复用量。缓存命中率仅使用同时报告总输入与缓存读取的样本。缓存写入覆盖统计实报写入的请求数及其已知总输入，实报零计入覆盖。

[建表、更新与恢复](../../packages/coding-agent/src/session-store.ts) · [计量公式](../../packages/coding-agent/src/model-usage.ts)
