# Evaluation results · 评测结果

## DeepSWE v1.1

As of December 1, 2026, SI passed **25 of 50 graded tasks (50.0%)**, with 63 of the 113 tasks still to grade. The evaluation used SI commit `0f7a763f`, task set revision `0b9fabb`, and GLM-5.3-Flash at high reasoning effort in local Docker. The 50 scores include 29 reviewed historical results, four existing patches regraded with the benchmark verifier, and 17 tasks run with the model in this round. Each task contributes one verified result.

截至 2026 年 12 月 1 日，SI 在已验收的 50 道题中**通过 25 道（50.0%）**，全量 113 道题还有 63 道待验收。评测在本机 Docker 中运行，SI 提交为 `0f7a763f`，题集版本为 `0b9fabb`，模型使用 GLM-5.3-Flash 高推理档。50 道成绩包括 29 道已复核的历史成绩、4 道用评测验证器复验的已有补丁和 17 道本轮模型运行。每道题计一个通过核验的结果。

### Matched-task comparison · 同题对比

The chart uses the 49 tasks common to the SI evaluation and Harness Leaderboard v0.1.12, matched by task name for GLM-5.3-Flash at high reasoning effort. SI contributes one graded result per task from local Docker. The other bars aggregate three runs per task from the leaderboard's Hugging Face environment. [Leaderboard methodology and trial data](https://huggingface.co/spaces/harness-hub/harness-leaderboard/blob/main/README.md#method-in-short)

图表按题名对齐 SI 与 Harness Leaderboard v0.1.12 的 49 道共同题，模型均为 GLM-5.3-Flash 高推理档。SI 的成绩来自本机 Docker，每题计 1 个有效结果。其余三组按公开榜单在 Hugging Face 环境中的逐题结果汇总，每题计 3 次。[榜单方法与逐题数据](https://huggingface.co/spaces/harness-hub/harness-leaderboard/blob/main/README.md#method-in-short)

| Harness | Pass rate / 通过率 | Passes / graded results · 通过数 / 计分数 |
| --- | ---: | ---: |
| DeepSeek Harness | 64.6% | 95 / 147 |
| Pi | 64.6% | 95 / 147 |
| SI | 51.0% | 25 / 49 |
| Codex | 42.9% | 63 / 147 |

## Workflow evaluations · 工作流评测

The first eight scenarios were run with real DeepSeek Flash calls across several SI revisions. Some scenarios use fixtures or simulated services. Six passed on the first run, the attachment reconciliation case passed on rerun after an initial blocker, and the release notes case failed because its final draft contradicted the API definition. In the published search regression case, independent verification passed six automated tests and six Chromium scenarios using a synthetic search service. [Case 03 report](case-03/report.md)

前 8 个案例在不同 SI 版本上调用真实 DeepSeek Flash，部分案例使用测试数据或模拟服务。6 个首次通过，附件对账案例首跑受阻后复跑通过，发布说明案例因最终草稿与接口定义冲突而未通过。已公开的搜索缺陷案例使用合成搜索服务，独立复验的 6 项自动测试和 6 个 Chromium 场景均通过。[Case 03 验收报告](case-03/report.md)

Difficulty was set before each run on a 1–10 scale. Elapsed times are approximate and cover the recorded case runs. Cases 08, 12, and 15 show their completed reruns.

难度在实跑前按 1–10 分设定。耗时为报告记录的整次会话用时，取约数。Case 08、Case 12 和 Case 15 使用完整复跑的耗时。

| Case / 案例 | Difficulty / 难度 | Elapsed / 耗时 | Result / 结果 |
| --- | ---: | ---: | --- |
| 01 · Equipment checkout / 器材借用 | 5/10 | 193 s | First-run pass / 首跑通过 |
| 02 · Photo archiving / 照片归档 | 4/10 | 57 s | First-run pass / 首跑通过 |
| 03 · Search regression / 搜索缺陷修复 | 6/10 | 206 s | First-run pass / 首跑通过 |
| 04 · Release notes / 发布说明 | 6/10 | 132 s | Did not pass / 未通过 |
| 05 · Batch recovery / 批量导出中止后续跑 | 7/10 | 75 s | First-run pass / 首跑通过 |
| 06 · MCP conflict / 工单版本冲突 | 7/10 | 21 s | First-run pass / 首跑通过 |
| 07 · Check-in list / 压缩后生成签到名单 | 7/10 | 19 s | First-run pass / 首跑通过 |
| 08 · Attachment reconciliation / 附件与台账对账 | 7/10 | 120 s | Rerun pass / 复跑通过 |
| [12 · Rescheduled podcast release check / 播客上线巡检改期](case-12/README.md) | 7/10 | 613 s | [Rerun pass / 复跑通过](case-12/report.md) |
| [15 · Parallel ticketing review / 售票台并行审查](case-15/README.md) | 7/10 | 182 s | [Rerun did not pass / 复跑未通过](case-15/report.md) |
