# 开发指南

## 项目资料

当前本地检出 `4f9e1e6`。远程主干 `ba1797d` 已将会话容量计量、网页目录缓存和 WebSocket 事件分发分别提取到独立模块。 [容量计量](https://github.com/chensirui666/si/blob/6326fc2/packages/coding-agent/src/session-context-meter.ts) · [目录缓存](https://github.com/chensirui666/si/blob/fd1b7a2/web/src/chat/server-catalogs.ts) · [事件分发](https://github.com/chensirui666/si/blob/ba1797d/packages/server/src/webserver/event-hub.ts)

视觉规范、已定稿的技术设计、验收记录与提示词见[项目文档](README.md)。里程碑和实施安排见[项目规划](../planning/README.md)。

## 运行项目

先配置模型，再点侧栏顶部「新会话」，或点工作区行末的「新聊天」图标。点工作区名称可以展开或折叠会话列表。两个入口共用一份草稿。顶部入口保留上次所选目录并高亮顶部按钮，工作区入口预选该目录并高亮列表中的未发送草稿。输入框上方可切换目录，或通过「添加工作区…」打开 macOS 文件夹选择面板。首次发送按最终选中的工作区创建正式会话。 [浏览器验收](../web/tests/e2e/sessions.spec.ts)

切换会话时，已经开始的任务继续运行，可以切回查看进度或中止。刷新、重连或重新打开网页可找回会话。同一浏览器按会话保存草稿。服务重启后，可在原工作区回看已保存的聊天、工具结果和压缩记录，再主动发送一条消息继续。重启前缺少结束记录的任务显示「已中断」。只有调用记录的工具显示「结果未知」，继续时 Agent 会收到先检查文件等外部状态的提醒。

刷新会恢复当前标签页正在查看的会话、新会话草稿、插件页或定时任务页。侧栏在各工作区按最近发送消息排序，并标记运行、待回答和未读结果。 [页面恢复测试](../web/tests/e2e/sessions.spec.ts#L231)

网页会自动尝试恢复断开的连接。浏览器在线且聊天连接断开时，也可从会话顶部手动重连。收到当前会话快照后，网页恢复已保存的任务进度。 [断线与重连测试](../web/tests/e2e/chat.spec.ts#L483)

在已保存会话的顶部点「导出对话」，从菜单选择 Markdown、HTML 或 JSON。任务运行中也能导出，内容截至下载时已保存的用户与助手正文。 [导出验收](../web/tests/e2e/session-export.spec.ts)

```sh
npm ci
npm run build
npm start
```

打开终端打印的完整授权链接，浏览器取得 Cookie 后自动跳转到干净地址。日常入口直接运行构建产物，缺少产物时提示先执行 `npm run build`。默认监听 `127.0.0.1:3000`，遇端口占用从 3001 顺延至 3019。顺延后需打开新链接授权，依赖固定 3000 回调地址的插件（如 GitHub MCP App）在顺延端口下不可用。显式设置 `AGENT_LEARNING_SERVER_PORT` 时只尝试该端口。首次启动会安全创建 `~/.agent-learning/browser-auth.json`。不要分享授权链接。签名文件损坏或权限错误时服务拒绝启动，不会自动覆盖它。会话默认保存在 `~/.agent-learning/sessions.sqlite`，同一个会话库由一个本地服务接管。若启动时提示库被占用，先关闭正在使用这份库的服务。

子会话和委派结果保存在同一份会话库。服务重启后，已完成的子任务保留结果，执行中的子任务显示为已中断，未启动的任务保留原状态。尚未确认接收的后台报告用原编号补送。

从侧栏底部「设置 → 模型 → 添加提供方」配置模型。应用使用 pi-ai 的 42 家原生提供方目录。下拉框只列尚未配置的提供方，已有条目在卡片中编辑。每次显示一种连接方式，双模提供方可在 Key 与账号登录之间切换。也可添加兼容端点，在模型目录中手动加行，或在探测弹窗中选取模型后保存。高级配置可以直接编辑本机 `~/.agent-learning/models.json`。模型配置和凭据文件的变更会同步到多个页面，不需要重启。

API Key 和账号登录取得的 OAuth 凭据保存在本机 `~/.agent-learning/auth.json`，页面接收配置状态。保存 API Key 会检查本地格式，实际请求时才验证凭据是否得到服务商接受。若 `auth.json` 或 `models.json` 损坏，页面会提示修复，已有会话仍可打开。 [模型设置测试](../packages/server/test/model-settings.test.ts) · [账号登录测试](../packages/server/test/model-oauth.test.ts)

在「设置 → 通用设置 → 语言」可以切换英语和简体中文。聊天输入框里的模型可按提供方分组搜索。有可调档位时可选推理强度。已建立的会话会记住自己的选择，新会话继承最近一次保存的默认值。运行中也可以调整会话的模型和档位。当前任务沿用原来的选择，待发消息在开始执行时使用届时的会话设置。

新会话的首条消息被接收后清空本次草稿。已开始的会话发起发送后立即清空本次草稿。提交被明确拒绝时，如果原会话还没有新草稿，原稿会恢复到那段会话。提交未确认时，网页会保留原提交并对照服务端记录。重连后可在原消息旁重试，沿用原提交编号。连接恢复期间仍可编辑草稿。

每条会话可创建一个重复计划，支持每天、工作日或每周指定日。默认在原会话运行，也可让每次执行开启新会话。关闭页面后，本机服务仍继续调度。停机跨过多个计划时刻时，服务恢复后每个开启的计划补跑一次。上一轮还在执行或原会话正在忙时，本轮跳过。恢复暂停的计划时，从下一个排程时刻开始。 [调度端到端测试](../web/tests/e2e/scheduled-tasks.spec.ts)

编辑或删除定时任务时，写入回执丢失会触发一次服务端核对。若仍无法读取结果，可点「重新核对」再次读取计划状态。 [定时任务核对测试](../web/tests/e2e/schedule-action-recovery.spec.ts)

任务运行中可将新消息加入「待发送消息」，让它在当前任务完成后按顺序执行。想给当前任务补充要求，可以把排队项「转为插话」。Agent 会在当前模型回复及这一批工具调用收尾后，在下一次模型请求中读到它。Agent 也可以在聊天中向你提问，收到答案后继续。见[人机协同验收记录](../planning/里程碑2/feature10/feature10-人机协同验收记录.md)。

发送后主按钮切换为「中止」，收到后台运行状态后启用。点击后等待本次模型或工具收尾，保留已有内容和结果，确认空闲后可继续发送。中止期间仍可编辑草稿，保留撤销记录。停止不会撤销已经发生的文件修改；刷新、关闭页面或断线不自动停止任务。具体校验见 [Feature5 验收记录](里程碑1/feature5/feature5-验收记录.md)。

一次提交可以连续完成多轮操作。Agent 等模型给完本轮工具调用，再执行并回填真实结果，让模型决定继续操作还是回答。例如先读 index.txt，根据线索再读 note.txt，最后回答项目名称，无须拆成两次提交。同批默认并行，任一工具声明需要串行时，整批按顺序执行。工具实际开始前核对当时的会话权限。

内置 `read`、`edit`、`write` 按实际文件路径排队。同批针对同一文件的调用按模型给出的顺序执行，不同文件可以并行。队列由同一服务进程内的会话和 Code Mode 子调用共享。修改已有文件前，当前会话需成功读取该文件，读一部分即可。落盘后更新版本，磁盘内容变化后需重读。会话回收或服务重启后，已有文件也需重读。新建使用排他写入，防止覆盖同时创建的文件。

Bash、编辑器和其他进程的写入各自执行，内置工具在下一次修改前核对磁盘版本。外部写入若发生在核对之后、落盘之前，仍可能被覆盖。有顺序依赖的 Bash 和本地文件工具调用应分轮完成。

运行时「执行过程」持续显示各轮思考与工具状态，整次任务结束后自动收起，仍可展开查看参数和真实结果。工具调用先保存再执行。串行工具逐项保存结果，完成一批并行工具后按调用顺序逐条保存并显示结果。带工具调用的回复被截断时，本批全部不执行，回填未执行原因后允许模型重新决策；纯文字截断则保留文字、提示不完整并结束。中止等全部已启动操作收尾，不改写先前的成功或失败，也不撤销文件修改。暂不设整任务轮数上限，接近容量时会自动压缩，反复调用可能增加费用，可随时中止。见 [Feature6 验收记录](里程碑1/feature6/feature6-验收记录.md)。

发送任务时，Agent 自动读取全局配置目录 `~/.agent-learning/`、工作区及其上层目录里的项目说明，例如 `AGENTS.md`。每轮模型请求前都会重新检查，任务中的工具改完说明后，下一轮即可使用新版。说明全文与来源会随普通任务发送给模型。若说明文件是符号链接，服务会读取链接指向的普通文件，即使它位于工作区外。具体规则见 [Feature9 技术设计](../planning/里程碑1/feature9/feature9-项目说明加载与启动上下文技术设计.md)。

长期记忆默认开启。在「设置 → 个性化」可以关闭自动记录与查阅、编辑跨项目的用户摘要，或展开项目摘要并复制笔记地址、删除条目。记忆保存在 `~/.agent-learning/memory/`。一般 Git 仓库的根目录、子目录和 worktree 共享项目笔记，独立克隆各自保存。新会话会带上个人摘要，压缩成功或重新开启后会重读最新版。当前项目的目录随每条新消息刷新，相关笔记由模型按需用 `read` 查阅。普通模式可用 `memory` 写入，计划与只读模式可查阅。开关从各会话的下一条消息生效，个人及项目摘要仍可在设置里管理。见 [里程碑 2 Feature 6 验收记录](../planning/里程碑2/feature6/feature6-长期Memory验收记录.md)。

程序会在每次成功新增或更新记忆时记录写入的会话编号和时间。询问一条记忆的出处时，模型可从该条目回查同项目中实际保存的对话片段。个人记忆可以跨项目使用，源会话查阅按项目隔离。关闭长期记忆后，服务在发给模型前省略已识别的旧记忆内容，并跳过无法确认来源的旧摘要；保存的原始记录仍可在网页回看。 [重启后的请求与历史测试](../packages/server/test/memory-history-webserver.test.ts)

在空闲时输入 `/`，从命令菜单选择 `/compact`，可立即提交压缩较早对话的请求；接近模型容量时也会自动压缩。后续请求使用“摘要＋近期原文”，原始聊天与工具记录仍可查看。失败、中止或摘要未缩短时保留原有效上下文；明确超限只压缩恢复当前请求一次，不重跑已完成工具。项目说明与聊天历史分别准备，压缩只整理聊天历史。

压缩摘要会附上已整理历史中的仅读文件与已改文件，可在「查看摘要」里查看。清单来自 `read`、`write`、`edit` 确认发生的操作，同一路径改过就只列在「已改文件」。写入完成后收到中止，仍会保留已改记录。

发送按钮左侧的容量圆环显示下一次主模型请求预计占用的输入比例。总量以同模型最近一次实际输入为基准，加上此后有效上下文变化的估算。实际输入包含缓存读写。提示词和工具定义的估算沿用最近一次完成的主模型请求，并随下一次主模型请求结束更新。刷新、重连或服务重启后，后端从会话恢复仍匹配有效历史的用量基准。成功压缩后按压缩后的有效上下文估算，下一次主模型回复再校准。

悬停或键盘聚焦可查看系统提示词、工具定义、对话消息的近似分布。压缩记录分别显示前后估算、摘要调用消耗与后续真实请求输入。刷新、重连或服务重启可回看已保存的聊天和摘要。 [Feature7 验收记录](里程碑1/feature7/feature7-验收记录.md)

容量圆环的详情显示「自动压缩线」。默认上限是模型上下文容量的 80%，为输出和安全余量留出空间时会更早触发。摘要请求沿用主会话标识和较早消息，让服务商有机会复用已缓存的开头。如果摘要请求本身预计超出所选模型容量，该次压缩会失败并保留原上下文。 [触发条件](../packages/coding-agent/src/agent-session.ts#L1681) · [摘要提示词](prompts/compaction/systemPrompt.md) · [长工具结果的处理](设计妥协记录.md#压缩时长工具结果的保留范围)

本地工具有 `read`、`bash`、`process`、`edit`、`write`、`find`、`grep` 和 `ls`。工作区是相对路径的起点，工具拥有本机服务进程的文件和命令权限。网页工具 `web_search` 与 `web_fetch` 通过「设置 → 工具」配置，默认共用 Tavily Key。使用网页工具前，在该设置页保存 Tavily Key。服务商选择写入 `~/.agent-learning/settings.json`，Key 写入同目录下的 `auth.json`。

除 `read` 分页和 `bash` 外，单条回给模型的工具结果文本超过 12,500 估算 token 时，服务保存本次取得的全文，并把前 1,500 字符、后 500 字符及归档路径保存到会话，供聊天和后续模型请求使用。`bash` 改为按最多保留最后 2,000 行且不超过 50 KiB 做尾截断，超出任一上限时保存全文并在尾部附上范围和归档路径。若归档失败，预览会标注未保存原文并保留真实执行状态。 [归档与重启测试](../packages/server/test/tool-result-retention-webserver.test.ts)

Agent 可用 `grep` 搜索归档，再将返回的 `path`、`offset` 和 `column` 交给 `read`。其中 `offset` 是从 1 开始的行号，`column` 是该行内从 1 开始的 UTF-8 字节位置。`read` 直接回填当前页，有后续内容时附上续读位置。归档存放在 `<数据库路径>.files/tool-results/`，重启后可沿原路径回读。备份会话时一并保留数据库和相邻的 `.files` 目录。 [归档存储说明](database/messages.md#长工具结果归档)

`edit` 在同一份原文上定位一批替换。默认先找唯一的精确匹配，零命中时才忽略行尾的普通空格和 Tab 重试。需要全部替换时，在该条编辑内显式设置 `replaceAll: true`，它会替换所有互不重叠的精确命中。遇到歧义、未命中或范围重叠，工具在写入前返回错误。成功回执给出实际替换次数和行号。 [会话入口测试](../packages/server/test/edit-tool-webserver.test.ts)

安装了 `tool_result` 扩展时，前台 Bash 最多将 4 MiB 完整输出交给扩展处理，归档使用扩展处理后的内容。超限或扩展处理未完成时，结果保留命令的实际状态并说明输出已省略。

Bash 前台默认限时 240 秒。Agent 可以显式启动后台命令，并在同一会话用 `process` 查询日志和停止。用户可在会话右上角点「任务」查看和停止仍在运行的后台 Bash。后台命令可跨轮次继续，服务正常关闭时会收尾。

在聊天里可以请主 Agent 把任务交给一个或多个子 Agent。前台委派等待答复，后台委派先接单，完成后回到原工具记录并根据会话状态继续处理。子 Agent 可沿原历史接着做。右上角「任务」可以单独停止指定子任务，输入 `/stop` 可以停止本聊天的主轮、子轮和后台 Bash，已有待发用户消息会暂停保留。角色登记和项目授权见 [创建和使用子 Agent 角色](subagents.md)。

开发时在仓库根目录运行 `npm run dev`，打开终端打印的唯一授权链接。命令先构建七个后端包和 `web/dist/`，构建成功后确定本次端口。同一个服务提供页面、HTTP 接口和 WebSocket。

后端源码变化时重新编译并在原端口重启，页面会自动重连；前端源码变化时重新打包，刷新页面即可查看。首次构建失败会直接退出。按 Ctrl+C 或有监听进程退出时，开发命令会回收全部子进程。

### 查看交付物

在聊天页顶栏点「右侧栏」，再点「文件」打开当前工作区的文件树。已选工作区的草稿会话也可浏览文件。预览顶部的目录导航可切换文件，也可同时打开多个预览标签页。 [项目文件设计](../planning/coding-agent/deliverables/项目文件浏览与预览需求卡.md) · [浏览器验收](../web/tests/e2e/deliverables.spec.ts#L208)

点击回复下方的交付物卡片、回复里的本地链接，或执行过程与文件改动汇总中的路径。回答结束后，行内代码里的文件名若能唯一对应本轮改动或呈递的文件，也会成为按钮。带 `#L24` 或 `#L24-L30` 的链接会在源码中标出相应的行。 [浏览器验收](../web/tests/e2e/deliverables.spec.ts)

Markdown、代码、纯文本和支持的图片可在网页里预览。宽屏使用右侧面板，窄屏使用对话框。Markdown 可以切换排版和源码，预览中的文字可选中后引用到输入框。代码和常见配置文件按后缀高亮。HTML、CSV、TSV 和 SVG 可以先看源码，再通过「预览」用本机默认软件打开。PDF 和支持的 Office 格式直接交给本机默认软件。没有可用的 macOS 图形桌面时，符合打开条件的文件会改为下载。 [预览界面测试](../web/src/pages/FilePreview.browser.test.tsx) · [文件类型判定](../packages/server/src/webserver/session-files.ts#L73)

目录浏览、预览、下载、用本机软件打开、Finder 定位和 `present` 均限于当前工作区及其子目录。服务逐次核验路径，拒绝符号链接和受保护的本机数据。旧会话的交付物卡片仍可恢复，点击时按当前范围重新检查。网页预览上限为文本 2 MiB、图片 20 MiB，下载上限为 128 MiB。 [文件路径检查](../packages/coding-agent/src/deliverable-path.ts#L39) · [文件服务测试](../packages/server/test/session-files.test.ts)

### 文件改动与用量

在「执行过程」中展开成功的 `edit` 或 `write` 直接调用，可查看工具记录的文件差异。最近一轮任务结束后，回复下方会按文件汇总这轮记录，同一文件的多次编辑按执行顺序展示。行数是各次操作的累计增删。新建也会记录，超出预览限制的改动会标明已截断或省略。刷新后可从已保存的会话恢复记录。 [浏览器验收](../web/tests/e2e/file-edit-result-card.spec.ts) · [消息存储](database/messages.md)

输入框下方的一行显示当前会话的主对话轮数、模型步数、累计模型耗时和服务商实报的用量。窄屏下可悬停或用键盘聚焦查看整行。缓存命中率只用同时上报总输入和缓存读取量的请求，样本不完整时标注「部分覆盖」，没有可用样本时省略。标题、压缩摘要、目标判定和子会话的用量分别记账。 [网页验收](../web/tests/e2e/prompt-cache.spec.ts) · [请求明细](database/model_requests.md)

## 校验

在仓库根目录先生成后端包的类型声明，再检查代码规则和架构边界。

```sh
npm run build:packages
npm run check
```

`npm run check` 依次执行 `check:lint` 和 `check:arch`，也可单独运行。Oxlint 检查后端源码与 `web/src/` 的 TypeScript 和 TSX 文件，规则可以读取 TypeScript 类型。架构检查核对后端包之间允许的依赖，以及网页生产代码允许使用的共享入口。 [Oxlint 配置](../.oxlintrc.json) · [架构检查](../scripts/checks/check-arch.mjs)

安装 Chromium 后运行自动测试。

```sh
npx playwright install chromium
npm test
```

根 `npm test` 先构建后端并运行七个包的测试，再执行检查脚本的正反例测试、网页单元测试、Chromium 组件测试和通过单端口 Node 服务的端到端测试。独立运行 `npm run test:checks` 可验证检查脚本是否正确放行和拦截测试样例。进入端到端测试前，根命令只重新构建网页。独立执行 `npm --prefix web run test:e2e` 会先完整构建。默认测试使用临时签名与模型配置。 [脚本定义](../package.json)

GitHub Actions 在面向 `main` 的拉取请求和对 `main` 的推送上运行。它在 Ubuntu 上使用 Node.js 24 安装依赖、构建前后端、执行 `npm run check`，并运行后端包测试、检查脚本自检和网页单元测试。本节的本机命令还覆盖 Chromium 组件、端到端测试和真实模型验收。 [CI 工作流](../.github/workflows/ci.yml)

真实服务商验收需显式提供已有 dotenv 文件位置，文件包含 `DEEPSEEK` 或 `DEEPSEEK_API_KEY`。Key 只读入内存，再经真实设置页面保存到测试临时目录；不改原文件、不输出 Key、不保存包含凭据的浏览器 trace。未提供时该项明确跳过，不能据此声称通过真实模型验收。

```sh
DEEPSEEK_LIVE_KEY_FILE=/absolute/path/to/test.env npm test
```

多会话验收见 [Feature8 验收标准](../planning/里程碑1/feature8/feature8-验收标准.md)。项目说明验收见 [Feature9 验收标准](../planning/里程碑1/feature9/feature9-验收标准.md)。本地存储与重启恢复见 [Feature10 验收标准](../planning/里程碑1/feature10/feature10-验收标准.md)。

独立命令、系统输入法检查和说明见 [web/README.md](../web/README.md)。Feature2 的实际证据见 [Feature2 验收记录](里程碑1/feature2/feature2-验收记录.md)。

根测试通过正式服务入口验收真实 Bash 进程、后台任务管理和网页卡片。真实模型调用 `read` 在 Chromium 中验收。以下命令通过实际 HTTP 和 WebSocket 接口验收其余七种原有工具的真实模型调用。每项核对工具执行、结果回填及最终回答。指定包含 `DEEPSEEK` 或 `DEEPSEEK_API_KEY` 的 dotenv 文件，以及包含 `TAVILY_API_KEY`（也接受 `TAVILY` 或 `tavily`）的测试文件，两者可以使用同一个文件。凭据和工作区使用测试临时目录。

```sh
npm run build:packages
DEEPSEEK_LIVE_KEY_FILE=/absolute/path/to/test.env \
TAVILY_LIVE_KEY_FILE=/absolute/path/to/test.env \
npm --prefix packages/server run test:tools:live
```

实际结果见 [Feature4 验收记录](里程碑1/feature4/feature4-验收记录.md)。

逐型号的多供应商真实验收使用同一套临时工作区与会话库。指定已有 dotenv 文件，通过测试入口保存凭据，再核对两轮工具、摘要、中止、错误和跨协议续做。脚本只运行文件中提供了测试凭据的入口。
国际版 Z.AI 的测试凭据使用 `ZAI_GLOBAL_API_KEY`，中国区编程端点使用 `ZAI_CODING_CN_API_KEY`。

```sh
npm run build:packages
MODEL_LIVE_KEY_FILE=/absolute/path/to/test.env npm --prefix packages/server run test:models:live
```

入口、档位和完成状态见[里程碑 2 Feature 1 验收记录](../planning/里程碑2/feature1/feature1-多模型供应商与模型切换验收记录.md)。

## 插件与浏览器验证

从主侧栏「插件」安装浏览器操控，或添加 HTTP、stdio MCP。浏览器工具在当前聊天首次调用时才启动独立 Chromium。安装优先复用后端机器上的 Chrome，找不到时会在安装卡片中请用户确认下载。普通聊天可以通过 `tool_search` 找到 `browser_navigate`、`browser_click` 和 `browser_snapshot`。

「插件」页从 `marketplace.json` 读取发行目录。点击「安装」后，SI 将固定提交的包下载到本机并校验。登记完成后，包内启用的 Skill 可在聊天中使用。进入「插件设置 → MCP」可以准备浏览器依赖、填写访问令牌或登录厂商。登录链接打开后有效期为 5 分钟，取消或拒绝授权后可以在同一处重新登录。 [插件目录与安装验收](../planning/里程碑3/feature1/feature1-SI插件目录与一键安装改造验收记录.md)

启动时，SI 在后台更新 Git 市场，再检查本机插件是否有新版本。包更新失败时，插件详情的「更新」可重试，期间继续使用已安装版本。插件、MCP 和 Skill 均可分别启停。浏览器操控、GitLab.com 与 Atlassian v2 从 [SI-plugin](https://github.com/chensirui666/SI-plugin) 的固定提交下载。应用源码中的 `resources/plugins/` 用于受控测试。

受控模型和真实浏览器使用同一个保存按钮修复流程。提供测试 dotenv 文件位置后，也会由真实 DeepSeek 执行该流程。

```sh
npm --prefix web run test:e2e -- feature14-browser.spec.ts
DEEPSEEK_LIVE_KEY_FILE=/absolute/path/to/test.env npm --prefix web run test:e2e -- feature14-browser.spec.ts
```

## 第三方应用连接

在「插件 → 第三方应用连接」打开应用详情。首次使用时，点「配置 Composio」，在「设置 → 工具」保存项目 API Key。回到详情点「连接」，按页面要求完成授权或提供凭据。工具目录准备好后，应用才会启用。

从应用详情可暂停使用、换账号或断开授权。已启用应用各自使用独立的 Composio Session MCP，沿用会话权限。普通会话可让 Agent 用 `tool_search` 查找工具，只读与计划模式会屏蔽这些外部工具。邮件内容和操作参数通过 Composio 处理。 [接入与权限验收](../planning/里程碑3/feature1/feature1-Gmail应用连接验收记录.md)

## MCP 公开客户端身份

`deploy/mcp-client-identity/` 是独立的公开 HTTPS 服务。部署目录包含 `api/oauth.mjs`、`vercel.json` 和 SI 图标 `si-mark.png`。Vercel 项目需提供 `VERCEL_PROJECT_PRODUCTION_URL`，并允许外部授权服务器直接读取生产地址。部署后分别检查 `/oauth/client.json` 与 `/oauth/AaBbCcDdEeFf/client.json` 返回 JSON，且 `client_id` 与实际请求地址一致。检查 `logo_uri` 指向可公开读取、大小低于 100 KB 的 PNG。

SI 默认使用 [生产身份文件](https://si-mcp-identity.vercel.app/oauth/client.json)。自有部署可用 `AGENT_LEARNING_MCP_CLIENT_METADATA_BASE_URL` 指向身份文件所在的 HTTPS 目录。已有客户端登记继续用原回调。新连接使用公开身份时，文件声明回环地址的路径，由 SI 加上实际监听端口。换生产域名会改变客户端身份，使用旧地址授权的服务需要重新授权。

```sh
node --test deploy/mcp-client-identity/oauth.test.mjs
npm --prefix web run test:e2e -- mcp.spec.ts
```

复跑 Notion 真实验收时，在 `web/tests/e2e/mcp.live.spec.ts` 的用例 30 所需变量之外设置 `MCP_CLIENT_METADATA_BASE_URL`。用例会核对浏览器实际使用该文件的 URL，并确认零次自动登记、成功换取令牌以及页面工具返回真实结果。

GitHub 插件使用 SI MCP GitHub App。测试时通过服务端环境配置 `SI_GITHUB_MCP_CLIENT_ID` 和 `SI_GITHUB_MCP_CLIENT_SECRET`，在端口 3000 启动 SI。GitHub App 中登记的回调须为 `http://127.0.0.1:3000/api/mcp/oauth/callback`。用已授予该 App 访问权限的测试仓库验证只读 Issue 查询。
