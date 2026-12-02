# SI

[English](README.md) · 简体中文

SI 是一个在本机运行、通过浏览器使用的编程 Agent。选好项目文件夹和模型，再告诉 SI 想做什么。它可以读写文件、运行命令，并在网页里实时展示进度和结果。

SI 用 TypeScript 构建，用于学习和实践编程 Agent 的实现。后端架构主要参考 [Pi](https://github.com/earendil-works/pi)，网页界面与交互参考 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。

## 快速开始

准备 macOS、Node.js 和一个受支持的模型提供方的 API Key，例如 DeepSeek、OpenAI 或 Google。推荐使用 Node.js 24.16.0。

```sh
git clone https://github.com/chensirui666/si.git
cd si
npm ci
npm run build
npm --prefix packages/server start
```

1. 打开终端打印的完整授权链接。服务默认运行在 `127.0.0.1:3000`。
2. 在网页侧栏打开 **设置 → 模型 → 添加提供方**，选择提供方并保存 API Key。
3. 点 **新会话**，在输入框上方选择工作区和模型，再发送任务。添加工作区时会打开 macOS 的文件夹选择器。可以先试一句「读一下这个项目的 README，告诉我怎么运行它。」

在 **设置 → 通用设置 → 语言** 中切换简体中文和英语。

## 你可以用 SI 做什么

- **处理项目里的任务。** SI 会读取 `AGENTS.md` 等项目说明。展开「执行过程」可以查看工具调用和结果。可以选择普通或只读权限，也可以用 `/plan` 先调查，审阅并批准方案后再执行。
- **接着上次的会话继续。** 任务运行时可以切换项目会话，服务重启后也能打开已保存的会话。长对话会自动压缩，也可以发送 `/compact` 手动压缩，原始消息仍可回看。在 **设置 → 个性化** 中管理长期记忆。
- **扩展 SI 的能力。** 在斜杠菜单中选用 Skill，按已有步骤处理任务。在侧栏 **插件** 中可以连接 MCP 工具，也可以安装 **浏览器操控**，用独立的 Chromium 验证网页。在 **设置 → 网页工具** 中添加 Tavily API Key 后，可以搜索和读取网页。
- **在任务运行中协作。** 可以让下一条消息排队，选择插话补充当前任务的要求，或在聊天里回答 SI 的问题。
- **委派子任务和组合工具。** 可以请 SI 把工作交给子 Agent 并报告结果。在 Code Mode 中，SI 也可以用一段脚本组合会话允许使用的工具。[子 Agent 指南](docs/subagents.md)
- **安排重复任务。** 在 **定时任务** 中设置执行时间并查看运行记录。
- **为长任务设置目标。** 发送 `/goal`，写明目标和完成条件。SI 会在同一会话中分轮推进并检查进展。可以在输入框上方暂停或继续目标。

## 代码结构

| 目录 | 职责 |
| --- | --- |
| [`packages/model/`](packages/model/) | 调用模型并接收流式回复 |
| [`packages/agent/`](packages/agent/) | 执行模型请求的工具，把结果交回模型，直到任务结束 |
| [`packages/coding-agent/`](packages/coding-agent/) | 管理会话、项目说明、上下文压缩、工具和 MCP 会话接入 |
| [`packages/mcp/`](packages/mcp/) | 连接 MCP 服务，处理授权并校验工具参数 |
| [`packages/credentials/`](packages/credentials/) | 管理本机凭据 |
| [`packages/scheduler/`](packages/scheduler/) | 保存并运行定时任务 |
| [`packages/server/`](packages/server/) | 接收网页请求，把会话和运行状态同步给网页 |
| [`web/`](web/) | 提供聊天界面、草稿和设置 |

## 权限与数据

工作区是工具处理相对路径的起点。会话权限允许时，文件工具和 Bash 以启动 SI 的用户权限运行，可以访问工作区之外的文件。中止后，已经写入的文件改动会保留。

会话、工作区设置和 API Key 默认保存在 `~/.agent-learning/`。模型请求会把所需的对话、项目说明和工具结果发送给当前选定的模型提供方。使用网页工具时，搜索词和要读取的网址会发送给 Tavily。启动链接可以授予浏览器访问本机服务的权限，请勿分享。

## 开发

在仓库根目录打开两个终端，分别运行 `npm run dev:server` 和 `npm --prefix web run dev`，然后打开后端打印的开发入口链接。

```sh
npx playwright install chromium
npm test
```

更多细节见[开发指南](docs/development.md)、[项目文档](docs/README.md)和[项目规划](planning/README.md)。

## 许可证

[MIT](LICENSE)
