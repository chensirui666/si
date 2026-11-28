# Feature 15 持续目标验收记录

## 受控验证 · Case 01–33

本地工作树基于 `602ab0f`。根目录 `npm test` 退出码为 0。最后一次后端修正后，`npm run test:packages` 再次通过全部 840 项后端测试。网页通过 164 项单元测试、102 项 Chromium 组件测试和 69 项端到端测试。根测试中的 28 项真实服务用例按凭据和服务配置跳过，Case 34 单独执行。

| 范围 | 核对内容 |
| --- | --- |
| 01、19、21、22 | 从网页创建目标，暂停后让 Bash 收尾、Run 重置轮数、删除后保留用户队列，双页面同步与刷新后查看完成记录。 [Chromium 测试](../../../web/tests/e2e/goal.spec.ts) |
| 02–07、16、23、25 | 通过 HTTP 提交、重试、控制和拒绝过期操作，经 WebSocket 核对当前目标及用户消息优先。 [服务端测试](../../../packages/server/test/goal-webserver.test.ts) |
| 08–18、20、24 | 用真实的本地测试失败和通过记录驱动受控模型验证，覆盖轮数、连续故障、阻塞、中止与迟到判定。 [判定规则测试](../../../packages/coding-agent/test/goals.test.ts) · [会话测试](../../../packages/coding-agent/test/goal-session.test.ts) |
| 26–33 | 同一 SQLite 重开后恢复目标和轮次，保留结果未知标记及用户队列。真实服务进程重启后接回判定，两个订阅只看到一次启动。 [恢复测试](../../../packages/coding-agent/test/goal-recovery.test.ts) · [服务端测试](../../../packages/server/test/goal-webserver.test.ts) |

## 真实模型 · Case 34

使用网页正式入口、DeepSeek Flash 和临时 SQLite 会话库。测试在临时目录从 Case 03 基线重建地点搜索项目，并先用独立 Chromium 复现「杭」的迟到结果覆盖「杭州西」。 [最终实跑数据](evidence/case34.json) [测试源码](../../../web/tests/e2e/goal.live.spec.ts) · [搜索页基线](../../../docs/eval/case-03/baseline.md)

| 验证项 | 结果 |
| --- | --- |
| 用户提交 | 网页提交一条 `/goal`，四个工作轮使用同一个目标，其中三轮由服务自动发起 |
| 第一轮 | 新增复现测试，保留原实现。执行 `npm test`，2 通过、1 失败，退出码 1 |
| 第四轮最终结果 | 执行 `npm test`，6 通过，退出码 0。中间各轮的测试输出与退出码见实跑数据 |
| 轮后判定 | 四次独立请求均返回 HTTP 200。判定看到了失败证据，完成状态引用了最后一轮的通过结果 |
| 独立复测 | `npm test` 6 项通过。Chromium 通过乱序响应、清空、当前错误后恢复、迟到错误、普通搜索和无结果 6 个场景 |

复跑使用显式授权的测试凭据路径。

```sh
DEEPSEEK_LIVE_KEY_FILE=/absolute/path/to/test.env npm --prefix web run test:e2e -- goal.live.spec.ts
```
