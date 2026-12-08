# 发布说明与待办清单对照

2026-12-08 使用真实 DeepSeek Flash，开启思考，强度为高。基线为 `main` 的 `2f4a595`，新版为 `codex/todo-write` 上包含收尾核查修复的版本。两边都从网页的普通聊天入口开始，每个场景用新会话和相同输入。发布说明任务以一份有过时信息的草稿和同一份 OpenAPI 定义开始。该任务复现了 Case 04 所考察的工作类型。 [历史结果](../results.md) · [对照用例](../../../web/tests/e2e/todo-write.live.spec.ts)

| 输入 | 基线主任务请求 | 新版主任务请求 | 观察 |
| --- | ---: | ---: | --- |
| 按接口定义更新并核对发布说明 | 7 | 4 | 两版的发稿均符合 5 项检查。基线曾重新读取两份文件，随后又修改草稿，最后一次修改后仅读了草稿。新版在最后一次写入后重新读取了两份文件。本次新版未建清单。 |
| 同一任务，明确要求跟踪清单 | 6 | 6 | 两版的发稿均符合 5 项检查，且写完后都重新读取了两份文件。新版成功更新清单 3 次，最后一次更新发生在两次重读之后，将核对项标为完成。 |
| 只回复 `READY` | 1 | 1 | 两版均答 `READY`，新版没有调用 `todo_write`。 |

每次会话另有 1 次标题生成请求，表中计数只含主任务。发稿检查覆盖标题、HTTP 方法与路由、202 状态码、`job_id` 和归档数据的默认行为。重读顺序与完成状态取自服务端保存的工具回执。 [发稿全文、清单快照和工具顺序](todo-write-comparison.json)

两版在本次样本里都写对了接口事实，因此没有观察到事实漏项减少。普通任务的请求差异发生在新版没有使用清单时。明确要求清单的样本中，新版留下了先重读后打勾的记录，主任务请求数与基线相同。每种输入各执行了一对，结果只描述这些样本。

## 复跑

从功能分支目录运行。基线需构建后端和网页，凭据沿用开发指南的真实模型测试方式。 [开发指南](../../development.md#校验)

```sh
baseline_dir=$(mktemp -d)
git archive 2f4a595 | tar -x -C "$baseline_dir"
npm --prefix "$baseline_dir" ci
npm --prefix "$baseline_dir" run build
DEEPSEEK_LIVE_KEY_FILE=/absolute/path/to/test.env SI_TODO_EVAL_BASELINE="$baseline_dir" \
  npm --prefix web run test:e2e -- todo-write.live.spec.ts
```
