# SI 统一术语表（Glossary）

SI 是一个在本机运行的开源编程 Agent，通过网页界面与用户协作，在指定工作区中理解目标、调用工具并执行软件开发与个人任务。

本文档用于统一开发者、产品经理与 AI Agent 对系统核心概念、业务行为、状态及边界的称呼；不包含通用编程概念、技术选型与底层实现细节。

---

## Workspace & Session（工作区与会话）

**Workspace（工作区）**:
用户在 SI 中登记的本机项目目录，是工具解析相对路径以及加载项目说明、角色与技能的起点。
_Avoid_: Folder, Repo, Session

**Session（会话）**:
归属于某个 Workspace、承载用户与 Agent 连续交互及多次 Run 的逻辑空间。
_Avoid_: Run, Task, Chat Window

**Draft Session（草稿会话）**:
用户新建但尚未成功提交首条消息的临时会话，提交被接收后才成为持久化的 Session。
_Avoid_: Empty Session, New Chat

**Session Reference（引用会话）**:
用户在发送消息时主动附带的其他 Session 的摘录或快照，仅作为当前任务的背景信息。
_Avoid_: Memory, Subagent, Attachment

**Attachment（附件）**:
用户随消息上传给 Agent 查看的图片或文本文件，由用户提供输入而非 Agent 产出。
_Avoid_: Deliverable, Presented File

---

## Run & Execution（运行与执行）

**Run（运行）**:
一次被服务端正式接收并执行的完整会话过程，分为普通任务（`task`）与上下文压缩（`compaction`）两类。
一个 Session 可以包含多次 Run。
_Avoid_: Task, Turn, Session, Step

**Step（执行步）**:
一次 Run 内部“向模型发起一次请求并执行其返回的一批工具调用”的单个循环周期。
一次 Run 可以包含多个 Step。
_Avoid_: Turn, Run, Round

**Abort（中止）**:
用户主动终止当前正在进行的 Run 的行为，已落盘的文件改动不会被自动回滚。
_Avoid_: Pause, Interrupt, Kill

**Aborted（已中止）**:
因用户主动叫停而终止的 Run 状态，不再继续当前执行。
_Avoid_: Stopped, Interrupted, Cancelled

**Interrupted（已中断）**:
因服务重启或进程异常等非用户主动原因导致 Run 未正常结束的状态。
_Avoid_: Aborted, Failed, Paused

**Model Retry（模型自动重试）**:
在同一次 Run 内，因网络中断、限流或上游暂不可用等可恢复错误而自动等待并重发模型请求的行为，不创建新的 Run。
_Avoid_: Restart, New Run

**Tool Call（工具调用）**:
模型在某个 Step 中发出的一次工具执行请求，必须与对应的 Tool Result 成对记录。
_Avoid_: Action, Command, Step

**Tool Result（工具结果）**:
单次 Tool Call 执行完成后返回给模型的结果内容与成败标记。
_Avoid_: Output, Log, Deliverable

**Tool Result Archive（工具结果归档）**:
当单次工具输出过长时，将完整内容保存在本机并仅把截断预览与路径交给模型按需分段回读的机制。
_Avoid_: Compaction, Attachment, Memory

**File Change（文件改动）**:
一次 Run 中由编辑或写入类工具对本机文件产生的增删对比记录与汇总。
_Avoid_: Deliverable, Git Commit

**Deliverable（交付物）**:
Agent 通过 `present` 工具主动呈交给用户的现有本机文件卡片，供用户直接预览或用默认软件打开。
_Avoid_: Presented File, Attachment, File Change

---

## Permission, Plan & Checklist（权限、计划与待办）

**Permission Mode（权限模式）**:
会话级别的工具操作权限边界，分为 `Normal`（普通，允许修改文件与执行命令）与 `Read-only`（只读）。
_Avoid_: Plan Mode, Role

**Plan Mode（计划模式）**:
通过 `/plan` 进入的工作模式，先限制为只读调查并产出结构化方案，待用户审阅批准后再执行。
_Avoid_: Read-only Mode, Goal

**Plan（计划）**:
Agent 在 Plan Mode 下产出的、等待用户审阅确认的编号执行步骤。
_Avoid_: Schedule, ScheduledPlan, Todo List

**Plan State（计划状态）**:
会话在 Plan Mode 下所处的阶段，分为 `Planning`（调查规划中）与 `Review`（待用户审阅确认）。
_Avoid_: Goal Status, Run Status

**Approve Plan（批准计划）**:
用户确认当前 Plan 并授权开始执行的行为；该授权仅对本次计划执行生效。
_Avoid_: Resume, Enable

**Todo List（待办清单）**:
模型在会话中维护的进度条目集合（状态为 `Pending`、`In Progress`、`Completed`），仅用于展示进展，不控制执行流。
_Avoid_: Plan, Queue, Schedule

---

## Human-in-the-Loop（人机协同）

**Queue（待发队列）**:
在当前 Run 运行期间提交、按顺序等待当前 Run 结束后再依次开启新 Run 的消息队列。
_Avoid_: Steer, Todo List

**Steer（插话）**:
在当前 Run 尚未结束时，将用户的补充要求直接注入本轮运行的下一个 Step，无需等待当前 Run 结束。
_Avoid_: Queue, New Run, Interrupt

**User Question（反问）**:
Agent 在 Run 中暂停当前工具流程、向用户发起的一组结构化提问，状态包含 `Waiting`、`Answered`、`Timed-out`、`Closed`、`Aborted`。
_Avoid_: Chat Message, Plan Review

**Late Reply（补答）**:
在 User Question 超时或关闭后，用户仍补交回答并将其作为后续输入送回会话的行为。
_Avoid_: Steer, Retry

---

## Ongoing Goal（持续目标）

**Goal（持续目标）**:
通过 `/goal` 在会话中设立的跨多轮 Run 自主推进的长期目标，包含明确的目标说明、完成条件与轮数上限。
_Avoid_: Task, Plan, Schedule

**Goal Status（目标状态）**:
Goal 所处的生命周期状态，分为 `Active`（进行中）、`Paused`（已暂停）、`Done`（已完成）与 `Cleared`（已清除）。
_Avoid_: Run Status, Goal Verdict

**Goal Verdict（目标验收判定）**:
每轮 Run 结束后，系统依据实际工具结果而非口头总结对 Goal 进展做出的判定结果，分为 `Continue`、`Done` 与 `Blocked`。
_Avoid_: Goal Status, Summary

**Pause Goal（暂停目标）**:
暂停当前会话 Goal 的自动续跑，保留目标定义与已推进进度，后续可恢复。
_Avoid_: Abort, Clear Goal

**Resume Goal（继续目标）**:
从已暂停的 Goal 恢复自动推进，不创建新的 Goal。
_Avoid_: Retry, Restart

**Clear Goal（清除目标）**:
移除当前会话的 Goal，停止其后续验收与续跑，保留已有对话历史。
_Avoid_: Pause Goal, Abort

---

## Context & Memory（上下文与记忆）

**Project Context（项目说明）**:
按目录层级自动加载的仓库规范文件（如 `AGENTS.md`、`CLAUDE.md`），作为当前会话的系统背景提供给模型。
_Avoid_: Project Memory, System Prompt

**Compaction（上下文压缩）**:
在单个 Session 内将较早对话整理为摘要以控制上下文长度的行为，原始消息仍保留可回看；触发方式分为 `Manual`（手动）、`Auto`（自动）与 `Overflow`（超限后）。
_Avoid_: Memory, Truncation, Archive

**Memory（长期记忆）**:
跨 Session 持久保存并由 SI 管理的长期知识，分为 **User Memory（用户记忆）** 与 **Project Memory（项目记忆）** 两层。
_Avoid_: Project Context, Compaction, Session Reference

**User Memory（用户记忆）**:
跨项目共享的个人偏好与习惯记忆，由用户和 Agent 共同维护。
_Avoid_: Project Memory, Project Context

**Project Memory（项目记忆）**:
按项目维度保存的长期笔记集合，记录该项目的背景、反馈与参考线索。
_Avoid_: Project Context, User Memory

**Memory Entry（记忆条目）**:
长期记忆中的单条结构化记录，带有版本号与来源追踪，用于增量更新与冲突校验。
_Avoid_: Message, Note File

---

## Subagent & Background Work（子 Agent 与后台作业）

**Subagent（子 Agent）**:
由主会话派生、拥有独立上下文与受限工具集的子会话，用于隔离执行委派任务。
_Avoid_: Background Bash Job, Extension, Plugin

**Subagent Role（子 Agent 角色）**:
定义在用户或项目目录中的可复用子 Agent 配置，包含专属提示词、允许使用的工具清单及可选模型。
_Avoid_: Skill, Permission Mode

**Delegation（委派）**:
主会话将一项或多项子任务交给 Subagent 执行的调度行为，支持 `Single`、`Parallel`、`Chain`、`Continue` 四种模式及前台或后台执行。
_Avoid_: Run, Schedule

**Background Bash Job（后台 Bash 作业）**:
通过后台模式启动并持续运行的本机命令进程，可通过 `process` 工具查看状态、读取日志或停止，独立于 Subagent。
_Avoid_: Subagent, Schedule, Run

---

## Scheduled Tasks（定时任务）

**Schedule（定时计划）**:
绑定到工作区与会话的周期触发规则（每天、工作日或每周指定时间）及任务说明，状态为 `Enabled`（已开启）或 `Paused`（已暂停）。
_Avoid_: Plan, ScheduledPlan, CronJob

**Session Mode（会话复用模式）**:
Schedule 每次触发时决定复用原会话（`Reuse`）还是开启新会话（`New`）的策略。
_Avoid_: Permission Mode, Plan Mode

**Scheduled Run（定时触发记录）**:
一条 Schedule 在某个预定时间点的单次触发记录（状态为 `Pending`、`Submitting`、`Accepted`、`Skipped`、`Failed`、`Unknown`），仅在状态变为 `Accepted` 时绑定到一次真正的 Run。
_Avoid_: Run, Schedule

---

## Capabilities & Extensions（能力与扩展）

**Tool（工具）**:
模型可直接发起调用的单个原子能力，来源包括内置工具、MCP 服务工具或 Extension 注册的工具。
_Avoid_: Skill, Plugin, Extension

**Code Mode（代码模式）**:
允许模型在隔离脚本环境中组合多次工具调用、筛选输出后再将结果返回给模型的特殊工具。
_Avoid_: Bash, Extension, Script Tool

**Nested Tool Call（嵌套工具调用）**:
在 Code Mode 脚本内部发起、而非由顶层模型循环直接发起的工具调用。
_Avoid_: Subagent, Tool Call

**Skill（技能）**:
以 `SKILL.md` 形式编写的可复用操作指南，按需加载为指令步骤；本身不是可执行工具或代码模块。
_Avoid_: Tool, Plugin, Subagent Role

**MCP Server（MCP 服务）**:
通过 MCP 协议向 SI 提供外部工具集合的服务端，可分为随 Plugin 安装的 MCP 服务与用户添加的自定义 MCP 服务。
_Avoid_: Plugin, App Connection, Tool

**Plugin（插件）**:
从插件目录安装的完整能力分发包，可组合包含一个或多个 Skill、MCP Server 或第三方应用连接配置。
_Avoid_: Extension, MCP Server, Skill

**App Connection（第三方应用连接）**:
通过第三方授权服务绑定外部账号（如 Gmail、Slack）的连接记录，启用后向会话提供对应应用工具。
_Avoid_: MCP Server, Plugin, Model Provider

**Extension（扩展）**:
加载到 SI 运行时的本地代码模块，通过注册 Hook 介入生命周期或向会话注册自定义 Tool。
_Avoid_: Plugin, Skill, Hook

**Hook（钩子）**:
Extension 挂载到会话与运行生命周期特定节点（如输入处理、上下文构建、工具调用前后、结果重写与结束结算）的回调切入点，用于观察、改写或拦截行为。
_Avoid_: Extension, Tool, Event

---

## Model & Credentials（模型与凭据）

**Model Provider（模型提供方）**:
提供大语言模型调用能力的上游服务，分为内置提供方与用户自行配置的 **Custom Provider（自定义提供方）**。
_Avoid_: Model, App Connection, MCP Server

**Model Selection（模型选择）**:
会话或应用默认当前选定的模型配置组合，包含提供方、模型 ID 与推理强度。
_Avoid_: Model Provider, Model

**Reasoning Effort（推理强度）**:
控制模型思考深度的配置档位（从关闭到最高），随模型请求传入提供方。
_Avoid_: Thinking Content, Model Selection
