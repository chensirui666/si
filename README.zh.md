<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/si-mark-dark.svg">
    <img src="web/public/si-mark.svg" width="80" height="98" alt="">
  </picture>
</p>

<h1 align="center">SI</h1>

<p align="center"><strong>在本机运行的开源编程 Agent</strong></p>
<p align="center"><a href="README.md">English</a> · 简体中文</p>

SI 通过浏览器使用，支持选择模型提供方。选定项目后，可以让 SI 检查和修改代码、运行命令与测试，并在网页中实时查看工具调用和执行结果。

接手陌生项目时，可以请 SI 找出程序入口，整理本地启动步骤。遇到失败的测试，可以让它查找原因、修改代码并重跑测试。安装「浏览器操控」插件后，可以让它在 Chromium 里复现网页问题，修复后再走一遍出问题的操作。每周汇总代码改动这类重复工作，也可以设成定时任务，在 SI 本机服务运行时自动执行。

## Gmail 演示

https://github.com/user-attachments/assets/03a7e877-3fa5-472f-a591-c32d248c30f3

## 评测结果

**DeepSWE v1.1。** 截至 2026 年 12 月 1 日，使用 GLM-5.3-Flash 高推理档，已验收的 50 道任务中**通过 25 道（50.0%）**。全套 113 道任务还有 63 道待验收。下图对比的是与 Harness Leaderboard 重合的 49 道题。

[![GLM-5.3-Flash 高推理档在 49 道 DeepSWE v1.1 同题上的通过率。DeepSeek Harness 64.6%，Pi 64.6%，SI 51.0%，Codex 42.9%。](docs/eval/deepswe-harness-comparison.png)](docs/eval/deepswe-harness-comparison.png)

**工作流评测。** 8 个案例均使用真实模型，**6 个首次通过**，1 个首跑受阻后复跑通过，1 个未达到验收标准。已公开的搜索缺陷案例在五轮内完成修复，独立复跑的 6 项自动测试和 6 个 Chromium 场景全部通过。[案例报告](docs/eval/case-03/report.md)

[评测范围与方法](docs/eval/results.md)

## 快速开始

准备 macOS、Node.js，并确保有可用的模型。推荐使用 Node.js 24.16.0。

```sh
git clone https://github.com/chensirui666/si.git
cd si
npm ci
npm run build
npm start
```

1. 打开终端打印的完整授权链接。服务默认从 `127.0.0.1:3000` 开始尝试，端口被占用时顺延至 3019。可用 `AGENT_LEARNING_SERVER_PORT` 指定必须使用的端口。
2. 在网页侧栏打开 **设置 → 模型 → 添加提供方**。选择提供方后可按支持的方式填写 API Key 或登录账号，也可配置兼容端点。 [模型配置](docs/development.md#运行项目)
3. 点侧栏顶部的 **新会话**，或点工作区行末的「新聊天」图标，直接选中该工作区。选好模型后发送任务。添加工作区时会打开 macOS 的文件夹选择器。可以先试一句「读一下这个项目的 README，告诉我怎么运行它。」

在 **设置 → 通用设置 → 语言** 中切换简体中文和英语。

## 你可以用 SI 做什么

- **处理项目里的任务。** SI 会读取 `AGENTS.md` 等项目说明。展开「执行过程」可以查看工具调用和结果。Agent 可按需分段回读已归档的长结果。可以选择普通或只读权限，也可以用 `/plan` 先调查，审阅并批准方案后再执行。
- **核对文件改动。** 在「执行过程」中展开成功的编辑或写入，查看增删的行。最近完成的一轮也会在回复下方按文件汇总。 [文件改动说明](docs/development.md#文件改动与用量)
- **浏览项目文件和交付物。** 在右侧栏点「文件」可浏览当前工作区，也可点击回复里的文件链接或交付物卡片。Markdown、高亮代码和支持的图片可在标签页中预览。PDF 等支持的文档用 Mac 的默认软件打开。 [文件预览说明](docs/development.md#查看交付物)
- **查看模型用量。** 输入框下方的一行显示会话累计用量和已知的缓存命中率。 [统计口径](docs/development.md#文件改动与用量)
- **接着上次的会话继续。** 任务运行时可以切换项目会话，服务重启后也能打开已保存的会话。长对话会自动压缩，也可以发送 `/compact` 手动压缩，原始消息仍可回看。在 **设置 → 个性化** 中管理长期记忆。
- **导出对话。** 在已保存会话的顶部下载正文，支持 Markdown、离线 HTML 和 JSON。
- **扩展 SI 的能力。** 在斜杠菜单中选用 Skill，按已有步骤处理任务。在侧栏 **插件** 中可以连接 MCP 工具，也可以安装 **浏览器操控**，用独立的 Chromium 验证网页。在 **设置 → 配置 → 服务商** 中添加 Tavily API Key 后，可以搜索和读取网页。
- **连接第三方应用。** 在「插件 → 第三方应用连接」通过 Composio 授权 Gmail 等账号。启用后，SI 可以使用对应的 MCP 工具。 [连接说明](docs/development.md#第三方应用连接)
- **在任务运行中协作。** 可以让下一条消息排队，选择插话补充当前任务的要求，或在聊天里回答 SI 的问题。
- **委派子任务和组合工具。** 可以请 SI 把工作交给子 Agent 并报告结果。在 Code Mode 中，SI 也可以用一段脚本组合会话允许使用的工具。[子 Agent 指南](docs/subagents.md)
- **安排重复任务。** 在 **定时任务** 中设置执行时间并查看运行记录。
- **为长任务设置目标。** 发送 `/goal`，写明目标和完成条件。SI 会在同一会话中分轮推进并检查进展。可以在输入框上方暂停或继续目标。

## 系统架构

[![SI 架构图，展示网页、服务端、会话、Agent 循环、模型提供方，以及本地存储、调度和工具接入](docs/assets/si-architecture.png)](docs/assets/si-architecture.png)

网页通过 HTTP 提交任务，通过 WebSocket 订阅会话。`coding-agent` 准备工作区上下文和可用工具。`agent` 通过 `model` 获取流式回复，执行模型请求的工具，再把工具结果交给下一轮模型调用。`coding-agent` 将运行事件整理成会话更新，由 `server` 推送给网页。定时任务到期后也通过 `server` 进入同一会话层。

## 代码结构

| 目录 | 职责 |
| --- | --- |
| [`packages/model/`](packages/model/) | 调用模型并接收流式回复 |
| [`packages/agent/`](packages/agent/) | 执行模型请求的工具，把结果交回模型，直到任务结束 |
| [`packages/coding-agent/`](packages/coding-agent/) | 管理会话、项目说明、上下文压缩、工具和 MCP 会话接入 |
| [`packages/mcp/`](packages/mcp/) | 连接 MCP 服务，处理授权并校验工具参数 |
| [`packages/credentials/`](packages/credentials/) | 管理本机凭据 |
| [`packages/scheduler/`](packages/scheduler/) | 保存定时计划和触发记录，计算下次运行时间，向服务端交接到期任务 |
| [`packages/server/`](packages/server/) | 接收网页请求，把会话和运行状态同步给网页 |
| [`web/`](web/) | 提供聊天界面、草稿和设置 |

## 权限与数据

工作区是工具处理相对路径的起点。会话权限允许时，文件检查和编辑工具以及 Bash 以启动 SI 的用户权限运行，可以访问工作区之外的文件。文件面板和 `present` 的访问范围是当前工作区。中止后，已经写入的文件改动会保留。

会话、工作区设置和 API Key 默认保存在 `~/.agent-learning/`。模型请求会把所需的对话、项目说明和工具结果发送给当前选定的模型提供方。使用网页工具时，搜索词和要读取的网址会发送给 Tavily。启动链接可以授予浏览器访问本机服务的权限，请勿分享。

## 开发

在仓库根目录运行 `npm run dev`，打开终端打印的授权链接。命令先完整构建前后端，再监听两边的源码。后端改动后会在同一端口重启，前端重打包后手动刷新页面即可。依赖固定 `127.0.0.1:3000` 回调地址的插件（如 GitHub MCP App）在顺延端口下不可用。

先构建后端包，再检查代码规则和架构边界。

```sh
npm run build:packages
npm run check
```

安装 Chromium 后运行自动测试。

```sh
npx playwright install chromium
npm test
```

向 `main` 提交拉取请求或推送时，GitHub Actions 会自动构建和检查代码。本地运行 `npm test` 还会执行 Chromium 组件测试和端到端测试。 [CI 工作流](.github/workflows/ci.yml)

更多细节见[开发指南](docs/development.md)、[项目文档](docs/README.md)和[项目规划](planning/README.md)。

## 许可证

[MIT](LICENSE)
