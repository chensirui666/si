<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/si-mark-dark.svg">
    <img src="web/public/si-mark.svg" width="80" height="98" alt="">
  </picture>
</p>

<h1 align="center">SI</h1>

<p align="center"><strong>An open-source coding agent that runs on your machine</strong></p>
<p align="center">English · <a href="README.zh.md">简体中文</a></p>

SI works in your browser with the model provider you choose. Point it at a project to inspect and edit code, run commands and tests, and follow tool calls and results in real time.

Ask SI to explore an unfamiliar repository and write down how to run it, or to investigate a failing test, edit the code, and rerun the test. With the Browser control plugin installed, SI can reproduce a UI problem in Chromium and check the affected workflow after a fix. For work you repeat, such as summarizing the week's code changes, you can schedule it to run while SI's local server is running.

## Gmail demo

https://github.com/user-attachments/assets/03a7e877-3fa5-472f-a591-c32d248c30f3

## Evaluation

**DeepSWE v1.1.** As of December 1, 2026, SI passed **25 of 50 graded tasks (50.0%)** using GLM-5.3-Flash at high reasoning effort. The remaining 63 of 113 tasks are pending. The chart uses the 49 tasks shared with Harness Leaderboard.

[![Pass rates on 49 shared DeepSWE v1.1 tasks with GLM-5.3-Flash High. DeepSeek Harness 64.6%, Pi 64.6%, SI 51.0%, Codex 42.9%.](docs/eval/deepswe-harness-comparison.png)](docs/eval/deepswe-harness-comparison.png)

**Workflow evaluations.** Of eight scenarios run with real models, **six passed on the first run**, one passed on rerun after an initial blocker, and one did not meet the acceptance criteria. In the published search regression case, SI completed the fix across five turns. An independent rerun passed all six automated tests and six Chromium scenarios. [Case report](docs/eval/case-03/report.md)

[Evaluation scope and methodology](docs/eval/results.md)

## Getting started

You’ll need macOS, Node.js, and access to a supported model. Node.js 24.16.0 is recommended.

```sh
git clone https://github.com/chensirui666/si.git
cd si
npm ci
npm run build
npm start
```

1. Open the full authorization link printed in your terminal. The server tries `127.0.0.1:3000` first and moves through port 3019 if needed. Set `AGENT_LEARNING_SERVER_PORT` to require a specific port.
2. In the sidebar, go to **Settings → Models → Add provider**. Choose a provider and use its API key or sign-in option, or configure a compatible endpoint. [Model setup](docs/development.md#运行项目)
3. Select **New chat** at the top of the sidebar, or use the new-chat icon on a workspace row to preselect that workspace. Choose a model and send a task. Adding a workspace opens the macOS folder picker. Try “Read this project’s README and tell me how to run it.”

Switch between English and Simplified Chinese in **Settings → General → Language**.

## What you can do

- **Work on a project.** SI reads instructions such as `AGENTS.md`. Open **Activity** to see its tool calls and results. SI can read archived long results in sections when it needs more detail. Choose normal or read-only permissions, or use `/plan` to investigate and review a plan before approving it.
- **Review file changes.** Expand a successful file edit or write in **Activity** to see its diff. After the latest turn finishes, its changes appear below the reply, grouped by file. [File changes](docs/development.md#文件改动与用量)
- **Browse project files and deliverables.** Open **Files** in the right sidebar to browse the current workspace, or open a file from a chat link or deliverable card. Preview Markdown, highlighted code, and supported images in tabs. Supported documents such as PDFs open in the Mac’s default app. [File preview](docs/development.md#查看交付物)
- **See model usage.** The line below the composer shows session totals and the reported cache hit rate. [How usage is counted](docs/development.md#文件改动与用量)
- **Pick up where you left off.** Switch between project chats while tasks run, or reopen saved chats after a restart. SI can compact older messages automatically or when you send `/compact`. The original messages remain available. Manage long-term memory in **Settings → Personalization**.
- **Export a conversation.** Open a saved chat and use the download button in its header to export the saved text as Markdown, HTML, or JSON.
- **Extend what SI can do.** Choose a Skill from the slash menu to apply a reusable workflow. Open **Plugins** in the sidebar to connect MCP tools, or install **Browser control** to verify web pages in an isolated Chromium session. Add a Tavily API key under **Settings → Configuration → Providers** for web search and page reading.
- **Connect third-party apps.** In **Plugins → Third-party app connections**, connect accounts such as Gmail through Composio. SI uses enabled connections as MCP tools. [Connection guide](docs/development.md#第三方应用连接)
- **Collaborate while a task runs.** Queue a follow-up, send guidance for the current task, or answer a question from SI in the chat.
- **Delegate and combine work.** Ask SI to assign work to subagents and report back. With Code Mode, SI can also combine allowed tools in a single script. [Subagent guide](docs/subagents.md)
- **Schedule recurring work.** Set a time and review past runs in **Scheduled tasks**.
- **Set a goal for a longer task.** Send `/goal` with the objective and how to verify it. SI keeps working in the same chat and checks its progress between rounds. You can pause or resume the goal above the message box.

## Architecture

[![SI architecture showing the browser, server, session layer, Agent loop, model providers, and supporting local services and tools](docs/assets/si-architecture.png)](docs/assets/si-architecture.png)

The browser submits tasks over HTTP and subscribes to session updates over WebSocket. `coding-agent` prepares the workspace context and available tools. `agent` requests streamed responses through `model`, runs the requested tools, and feeds their results into the next model call. `coding-agent` turns run events into session updates, which `server` sends to the browser. Scheduled tasks enter the same session layer through `server`.

## Repository layout

| Directory | Responsibility |
| --- | --- |
| [`packages/model/`](packages/model/) | Calls the model and streams its response |
| [`packages/agent/`](packages/agent/) | Runs tools requested by the model and feeds back their results until the task ends |
| [`packages/coding-agent/`](packages/coding-agent/) | Manages sessions, project instructions, context compaction, tools, and MCP integration |
| [`packages/mcp/`](packages/mcp/) | Connects to MCP servers, handles authorization, and validates tool arguments |
| [`packages/credentials/`](packages/credentials/) | Manages local credentials |
| [`packages/scheduler/`](packages/scheduler/) | Stores schedules and trigger records, calculates the next run time, and hands due tasks to the server |
| [`packages/server/`](packages/server/) | Handles browser requests and syncs session and task state |
| [`web/`](web/) | Provides the chat interface, drafts, and settings |

## Permissions and data

Tools use the workspace as the starting point for relative paths. When allowed by the session, file inspection and editing tools and Bash run with the permissions of the user who starts SI and can access files outside the workspace. The file panel and `present` use the current workspace as their access boundary. File changes already written to disk persist when you stop a task.

Sessions, workspace settings, and API keys are stored in `~/.agent-learning/` by default. SI sends the relevant conversation, project instructions, and tool results to the selected model provider. Web tools send search queries and page URLs to Tavily. Keep the startup authorization link private, since it grants access to the local server.

## Development

Run `npm run dev` from the repository root and open the authorization link printed in the terminal. The command builds both sides, reloads the server on backend edits, and rebuilds the web assets on frontend edits. Refresh the page to see frontend changes. The chosen port stays fixed throughout the development run. Plugins with a fixed callback at `127.0.0.1:3000`, such as GitHub MCP App, are unavailable on fallback ports.

Build the backend packages before running lint and architecture checks.

```sh
npm run build:packages
npm run check
```

Run the automated tests with Chromium installed.

```sh
npx playwright install chromium
npm test
```

GitHub Actions builds and checks pull requests targeting `main` and pushes to `main`. Run `npm test` locally to include Chromium component and end-to-end tests. [CI workflow](.github/workflows/ci.yml)

See the [development guide](docs/development.md), [project documentation](docs/README.md), and [roadmap](planning/README.md) for more detail. These documents are in Chinese.

## License

[MIT](LICENSE)
