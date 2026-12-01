# 里程碑 2 Feature 14 独立 Chromium 浏览器验证验收记录

2026-12-01 在 macOS arm64、Node 24.16.0 验收。实现基线为 `main` 的 `d2e59af`。 [验收标准](feature14-独立Chromium浏览器验证验收标准.md)

## 受控自动化校验

合入前运行 `VITEST_MAX_WORKERS=2 MCP_EVERYTHING_LIVE=1 npm test`。后端包 870 项、网页单元 165 项、Chromium 组件 104 项和端到端 77 项通过，覆盖上游 Everything MCP。29 项需额外环境或凭据的用例按配置跳过。Feature 14 的真实 DeepSeek 浏览器复验和 CIMD 公开身份文件测试另行通过。

| 验证内容 | 结果与证据 |
| --- | --- |
| MCP 连接和工具目录 | MCP 测试覆盖分页、调用前权限校验、结果未知及旧 HTTP 工具定义兼容。本机 MCP 测试覆盖配置校验、清单恢复、共享首次启动、每会话独立工具定义、取消等待、配置替换和资源清理重试。 [协议测试](../../../packages/mcp/test/stdio.test.ts) · [本机服务测试](../../../packages/coding-agent/test/mcp-local.test.ts) |
| Code Mode 与子 Agent | Code Mode 在同一脚本中搜索、检查参数并调用 HTTP 与本机 MCP，服务停用后旧工具无法发送。主 Agent 和获准子 Agent 使用不同进程，切换只读后仍持有旧工具的子 Agent 收到拒绝，服务实际只接收前两次请求。 [Code Mode](../../../web/tests/e2e/code-mode.spec.ts) · [子 Agent](../../../packages/server/test/subagent-admission-webserver.test.ts) |
| 会话回收与调度 | 受控时间验证空闲阈值为 300,000 毫秒。后端与网页验证多个订阅、旧实例清理中的同订阅恢复，以及暂停待发消息和原定时轮次在原会话编号下接续。 [会话测试](../../../packages/coding-agent/test/sessions.test.ts) · [调度测试](../../../packages/server/test/schedule-webserver.test.ts) |
| 安装提交、OAuth 和插件页 | 受控服务覆盖重复安装、卡片关闭和晚到回调、授权拒绝及 10 分钟到期、连接重试、空工具清单、暂停与删除。真实浏览器检查 11 个本地图标可解码、预览无安装请求、同页操作切换，以及实际发现的工具名称和说明。 [MCP 网页测试](../../../web/tests/e2e/mcp.spec.ts) · [插件目录](../../../web/tests/e2e/plugin-catalog.spec.ts) · [组件测试](../../../web/src/pages/PluginsPage.browser.test.tsx) |

## 真实 Chromium 与上游 stdio

- **复用 Chrome。** 使用 Google Chrome `158.0.8127.37` 和固定版本 Playwright MCP `0.0.86`。安装读到 25 个工具并退出探测进程。会话 A 和 B 的标签页、Cookie 和 localStorage 相互独立。A 在空闲到期前切回仍保留原页面。回收后恢复 A 的原聊天历史，浏览器重新启动。端到端用例缩短空闲时钟，生产五分钟阈值由受控测试验证。 [浏览器会话测试](../../../web/tests/e2e/feature14-browser-lifecycle.spec.ts)
- **空缓存安装。** 模拟没有系统 Chrome，Playwright 从空缓存下载并安装 Chrome for Testing `159.0.8154.6`（Chromium 修订版 `1255`）与 FFmpeg `1013`。官方下载直连出现重置，完整 Chrome 压缩包从官方地址分段取得并通过官方响应头的 MD5 校验。验收时用本地临时镜像提供这两个官方压缩包。实际浏览器打开测试页面、点击保存并读回 `Cold saved`。另外用不存在的浏览器路径验证握手可列出工具，但首次导航会产生明确的启动错误。
- **上游 Everything MCP。** 从插件页登记 `@modelcontextprotocol/server-everything@2.4.0`。受控模型先搜索再实际调用 `echo`，收到原调用编号的 `Echo: si-stdio-e2e`。在第二个标签删除后，原聊天仍保留结果。另一条受控本机进程测试核对探测退出、暂停及删除后的工具撤下。 [Everything MCP 浏览器测试](../../../web/tests/e2e/plugin-catalog.spec.ts)

## 真实模型与浏览器闭环

DeepSeek Flash 经 SI 聊天实际运行了两次保存按钮修复。首次运行先在 Chromium 点击保存并读到 `SAVE_FAILED`，再通过 `edit` 修改测试工作区的 `index.html`，最后重新打开、点击并读到 `SAVED_OK`。受控模型也复跑了同一任务，并验证文件和浏览器返回值。 [浏览器修复用例](../../../web/tests/e2e/feature14-browser.spec.ts)

| 首次真实调用 | 调用编号 | 观察结果 |
| --- | --- | --- |
| `browser_find` | `call_00_ET_SUKHshfRvnfCmTmdt9873899` | 实际页面显示 `SAVE_FAILED` |
| `edit` | `call_00_QuuGYVwLZKqrZENExY2f5440` | 写入 `index.html` |
| `browser_evaluate` | `call_00_8NOTctBHP5VlNzyREGsn2194` | 实际页面读回 `SAVED_OK` |

## 真实账号验收

- **Vercel。** 已在原生产身份文件发布 `logo_uri`。公网返回与本地一致的 3,337 字节 PNG。真实账号完成授权后，SI 预览确认已安装、已启用、已连接并发现 289 个工具。真实项目的数据读取待单独验收。 [生产身份文件](https://si-mcp-identity.vercel.app/oauth/client.json) · [公开身份测试](../../../deploy/mcp-client-identity/oauth.test.mjs)
- 用例 43 的 Notion 工作区页面读取及用例 47 的各服务数据读取仍待逐项验收。Notion、Vercel、Linear、Sentry、Supabase、ClickUp、GitLab.com、Atlassian 和 Cloudflare 的官方端点曾返回 OAuth 质询。Stripe 的真实端点探测遇到连接重置。
- 真实模型闭环使用 DeepSeek Flash。其他模型待提供测试凭据逐项运行。
