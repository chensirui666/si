# Project Background

- This is an independently built coding agent for learning and practical development.
- Use Pi (`pi/`) as the main reference for architecture and the backend.
- Use DeepSeek Harness (`deepseek-harness/`) as the reference for client design and interaction.
- Additional references are OpenCode (`opencode/`), Hermes (`hermes/`), Codex (`codex/`), and Claude Code (`claude-code/`).

## Stack and Responsibilities

The project uses TypeScript, Node.js, and npm workspaces. The web client uses React and Vite.

- `packages/model/` manages the model directory, provider routing, and streaming requests.
- `packages/agent/` runs the model and tool loop and returns tool results to the model.
- `packages/mcp/` handles MCP connections, authorization, and argument validation.
- `packages/coding-agent/` manages sessions, workspace context, compaction, tools, plugin installation, and app connections.
- `packages/credentials/` manages local credentials.
- `packages/server/` serves HTTP and WebSocket requests and syncs session state.
- `packages/scheduler/` stores schedules and run records, computes the next run, and hands due jobs to the server.
- `web/` handles user input, drafts, and chat display.

## Implementation

- Before coding, inspect the reference implementation for each affected layer and evaluate the proposed approach.
- Disclose design differences and risks, including their causes and effects.
- Discuss the approach, trade-offs, and risks with the user before implementing.
- Use the simplest complete solution and reuse existing code. Add abstractions, configuration, or dependencies only for a concrete need.
- Keep each file focused on one responsibility and group related code.
- Change behavior in the layer that owns it. When changing layer boundaries, cite the reference and explain the trade-off.
- When changing tool execution, verify each call and result pair and preserve failure and cancellation handling.
- Use server state to determine whether the web client should show a task as accepted, running, or finished.
- Write all project-authored model input in concise English, including system prompts, tool and parameter descriptions, built-in instructions, and tool-result guidance. Preserve original user messages, paths, file content, and external data verbatim.
- Write compaction summaries in concise English. Carry forward active goals, completion criteria, constraints, confirmed results, blockers, and next steps. Apply explicit corrections and keep exact literals needed to resume work.

## Verification

- Run `npm run check` for lint and architecture checks after building the backend packages.
- Run tests for affected packages or the web client first. For changes spanning the web and backend, verify the full flow through its normal entry point.
- Distinguish controlled tests from real model calls when reporting results. See the [development guide](docs/development.md) for commands.

## Git Workflow

- Do not edit, commit, or push changes directly on `main`. Keep local `main` clean and synced with `origin/main`.
- For every change (code, docs, or config), create a dedicated branch from the latest `main`, complete verification, push the branch, and open a Pull Request to `main`.
- Wait for GitHub Actions CI checks to pass before merging into `main`, then pull `main` and clean up merged local branches.

## Communication

- Follow the project terminology in the [glossary](docs/GLOSSARY.md) when naming concepts, states, actions, and boundaries.
- Read and follow the [communication guidelines](docs/communication.md) before replying.
