# Evaluation results · 评测结果

## DeepSWE v1.1

As of December 1, 2026, SI passed **25 of 50 graded tasks (50.0%)**, with 63 of the 113 tasks still to grade. The evaluation used SI commit `0f7a763f`, task set revision `0b9fabb`, and GLM-5.3-Flash at high reasoning effort in local Docker. The 50 scores include 29 reviewed historical results, four existing patches regraded with the benchmark verifier, and 17 tasks run with the model in this round. Each task contributes one verified result.

截至 2026 年 12 月 1 日，SI 在已验收的 50 道题中**通过 25 道（50.0%）**，全量 113 道题还有 63 道待验收。评测在本机 Docker 中运行，SI 提交为 `0f7a763f`，题集版本为 `0b9fabb`，模型使用 GLM-5.3-Flash 高推理档。50 道成绩包括 29 道已复核的历史成绩、4 道用评测验证器复验的已有补丁和 17 道本轮模型运行。每道题计一个通过核验的结果。

## Workflow evaluations · 工作流评测

Eight scenarios were run with real DeepSeek Flash calls across several SI revisions. Some scenarios use fixtures or simulated services. Six passed on the first run, the attachment reconciliation case passed on rerun after an initial blocker, and the release notes case failed because its final draft contradicted the API definition. In the published search regression case, independent verification passed six automated tests and six Chromium scenarios using a synthetic search service. [Case 03 report](case-03/report.md)

8 个案例在不同 SI 版本上调用真实 DeepSeek Flash，部分案例使用测试数据或模拟服务。6 个首次通过，附件对账案例首跑受阻后复跑通过，发布说明案例因最终草稿与接口定义冲突而未通过。已公开的搜索缺陷案例使用合成搜索服务，独立复验的 6 项自动测试和 6 个 Chromium 场景均通过。[Case 03 验收报告](case-03/report.md)
