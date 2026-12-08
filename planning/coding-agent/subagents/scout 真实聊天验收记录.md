# Scout 真实聊天验收记录

2026-12-08 · `codex/scout` · 通过，用例耗时 18.5 秒。

Chromium 打开 SI 网页，从消息输入框发送了下面这条消息。主会话和 Scout 均调用真实智谱开放平台的 GLM-5.3-Flash。

> 请交给个人角色 scout，找出 clampToZero 的定义和对应的现有测试。请汇总它找到的路径:行号，并引用定义和测试断言原文。

- 会话库记录主会话使用 `high`，模型发起的委派匹配到个人角色 `scout`。该子会话使用 `low` 并完成任务。
- Scout 自行调用 `grep`，找到了 `numbers.ts:3` 的函数定义和 `floor.spec.ts:5` 的测试断言。断言原文是 `assert.equal(clampToZero(-19), 0, 'negative-d678d8db')`。
- 已核对两处行号与验收文件。随机标记只写入测试文件，Scout 的工具结果和委派回报均含该标记，主会话也在网页中显示了标记并汇报两处位置。

## 复跑

提供包含 `ZAI_API_KEY` 或 `GLM` 的测试 dotenv 文件。用例把[分支里的角色文件](../../../resources/subagents/scout.md)复制到临时个人目录，并在结束时清理测试工作区。

```sh
ZAI_LIVE_KEY_FILE=/absolute/path/to/test.env \
  npm --prefix web run test:e2e -- subagent-tasks.live.spec.ts -g '真实网页聊天委派个人 scout'
```

Playwright 的 JSON 报告中有本轮的工具名、文件行号和随机标记。 [网页验收用例](../../../web/tests/e2e/subagent-tasks.live.spec.ts)
