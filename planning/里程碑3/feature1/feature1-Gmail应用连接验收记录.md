# 第三方应用连接验收记录

2026-12-05，分支 `codex/milestone3-feature1-app-connections`，基线 `741f952`。[验收标准](feature1-Gmail应用连接验收标准.md) · [技术设计](feature1-Gmail应用连接技术设计.md)

## 受控验收

| 案例 | 结果 | 核对内容 |
| --- | --- | --- |
| 01–03 | 通过 | 插件页分组、设置跳转、网页工具故障时仍可本地保存。密钥保存期间没有供应商请求，后续连接采用最新值，响应仅返回配置状态。 |
| 04–06 | 通过 | 授权返回后等工具清单就绪才启用。停用后复用同一个有效账号。取消和密钥换代后收到旧授权查询的成功响应，均未创建 Session。 |
| 07–08 | 通过 | 聊天发现 Gmail 测试目录的四个动作，读写按调用编号配对。明确拒绝和无效密钥按普通工具失败回填，保留账号及开关。换回同项目有效密钥后仍用原账号和 Session。 |
| 09 | 通过 | 普通聊天、定时任务、目标续跑、Code Mode 及子 Agent 并行对照普通 MCP。只读和计划模式均屏蔽外部 MCP，并核对子 Agent 委派范围及运行中继承的权限。 |
| 10 | 通过 | 通用 MCP 页面及接口不列出应用连接，直接修改内部标识返回 404，聊天仍能发现 Gmail。 |
| 11–13 | 通过 | Gmail 和 Slack 使用不同 Session。Gmail 删除等待期间 Slack 继续调用原 Session。删除失败可重试。重启分别恢复已启用应用的 Session，停用应用保持停用。 |
| 14–15 | 通过 | Gmail 撤权只请求选定账号。撤权失败保留待处理状态和原绑定，重试成功后清除。Slack 保持可用，再连 Gmail 需要新授权。 |
| 16 | 通过 | 受控端接收发信后丢失回执，SI 按原编号报告结果未知。连接恢复后核对带该主题的发信请求只发生一次。 |
| 29 | 通过 | Gmail 换到 B 后重新发现工具并调用新 Session。A 已发出的请求仍回填到 A 的原调用，Slack 的 Session 和已加载工具继续使用。 |
| 30 受控补充 | 通过 | 同时启用十一项应用，确认有十一份不同的 Session，各自发起工具发现。停用 Gmail 后，其余十份 Session 保留。 |

[网页到聊天端到端测试](../../../web/tests/e2e/app-connections.spec.ts) · [网页组件测试](../../../web/src/pages/AppConnections.browser.test.tsx) · [HTTP 生命周期](../../../packages/server/test/app-connections.test.ts) · [会话及权限](../../../packages/server/test/app-connections-permissions.test.ts) · [SDK 请求契约](../../../packages/coding-agent/test/composio.test.ts)

## 回归

后端 940 项、网页单测 179 项、Chromium 组件测试 121 项通过。端到端回归分批执行，共通过 90 项，默认跳过 32 项需要额外运行条件的测试。现有浏览器会话用例在串行整跑等待期间单独复跑通过。真实 DeepSeek 用例另行启用并通过。

## 列表和详情回归

列表显示 11 个本地应用图标。未绑定账号的应用显示加号，点击进入详情连接。已绑定账号的应用可在列表或详情启停，开关依据服务端确认的状态更新。启用时如需再次授权，列表会打开详情提供授权链接。验证了列表与详情间的状态同步、返回列表后的键盘焦点，以及授权中返回列表后继续或取消原尝试。网页单测此前通过 179 项，本次复验通过 21 项 Chromium 组件测试和 4 项受控端到端测试。另有 1 项 Everything MCP 回归按配置跳过。

关页与超时复验通过 23 项 Chromium 组件测试和 5 项受控端到端测试。覆盖了 120 秒倒计时、未授权关页后恢复连接、已授权关页后继续准备工具、重新打开详情后按服务端尝试编号取消，以及迟到的授权无法启用旧尝试。另有 1 项 Everything MCP 回归按配置跳过。

案例 31 使用模拟 Gmail 账号复验通过。B 的工具清单尚未返回时取消换号，列表和详情都保留开启状态。随后两次聊天查询分别在重启前后执行，工具回执均来自 A，且使用原 Session ID。后端补充验证了 A 原先停用时，取消和重启都保留停用，重新启用仍使用 A。成功换号的回归继续验证 A 已发出的调用返回给原请求。

本批受控复验通过 777 项后端测试、179 项网页单测、24 项 Chromium 组件测试和 8 项端到端测试。另有 1 项 Everything MCP 按配置跳过。旧恢复请求在重新启用后才返回时，核对了本地记录与聊天请求均使用新 Session，并验证旧 Session 被回收、再次停用可删除新 Session。其余回归覆盖启用写入前工具不可发现、404 下撤下旧工具并恢复且原调用只发送一次、跨站误报后的原授权期限、重新启用时保留清理重试入口，以及刷新后同步撤权成功和失败。 [会话与权限回归](../../../packages/server/test/app-connections-permissions.test.ts) · [浏览器回归](../../../web/tests/e2e/app-connections.spec.ts)

## 真实模型

真实 DeepSeek 通过 SI 聊天搜索并调用受控 Gmail MCP 的读取工具。检查模型请求包含按调用编号回填的结果，网页工具卡和最终回复核对到同一个合成账号标识。该项使用受控 Gmail 服务。[真实模型测试](../../../web/tests/e2e/app-connections.live.spec.ts)

## 真实服务商

本节记录列表与详情布局调整前的真实 Gmail 验收。

2026-12-05 更换测试项目的 Project API Key 后，授权配置和私有账号查询均返回 HTTP 200。真实 Gmail 已完成授权、Session 握手和工具发现。

| 案例 | 状态 | 证据与待核对 |
| --- | --- | --- |
| 17 | 通过 | Google 测试账号授权状态为 ACTIVE。实际授权含完整 Gmail 权限及只读通讯录等范围。从 SI 发现读信和发信工具。用 `GMAIL_INSERT_MESSAGE` 在测试邮箱内放入一封合成邮件，再用新的普通会话按主题 `SI-LIVE-17-20261205-M7K3` 读取。Gmail 邮件 ID 为 `…7c5d`（脱敏），工具回执和真实 DeepSeek 答复匹配正文 `SI verification body RIVER-EMBER-4627.`。读取调用编号为 `…7247`（脱敏）。 |
| 18 | 通过 | Gmail 发信在北京时间 00:37:40 返回成功，测试主题为 `SI-LIVE-18-20261205-Q4T9`，Gmail 邮件 ID 为 `…2f87`（脱敏），调用编号为 `…9804`（脱敏）。MCP 观测只有 1 次 `GMAIL_SEND_EMAIL` 请求。随后独立查 Gmail 发件箱，只有 1 封命中，核对了 SENT 标签、发件人、指定 QQ 收件地址、主题、正文和相同邮件 ID。收件人随后确认指定 QQ 邮箱已收到测试邮件。 |
| 19–28 | 按用户要求暂停 | 测试项目能读到全部工具包目录。其余应用的账号授权和实际调用留待后续。 |
| 30 | 按用户要求暂停真实验收 | Gmail 已创建真实 Session 并成功发现工具。十一份 Session 和独立停用的受控补充测试通过。 |

[Composio 项目密钥权限](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions) · [Session MCP](https://docs.composio.dev/docs/sessions-via-mcp)
