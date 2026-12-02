# 里程碑 2 Feature 14 独立 Chromium 浏览器验证设计讨论记录

用户已确认整份技术设计。 [技术设计（已通过）](feature14-独立Chromium浏览器验证技术设计.md) · [验收标准](feature14-独立Chromium浏览器验证验收标准.md)

## 已确认需求

用户从 SI 主侧栏「定时任务」下方进入「插件」。右侧提供 SI 官方插件，本期提供「浏览器操控」和下述官方 HTTP 应用。用户可以直接安装或删除，也可以在右上角添加自己的 HTTP 或本机 `stdio` MCP 服务。已安装插件和已注册的自定义服务出现在左侧，用户在这里管理从原设置迁来的 MCP 服务。浏览器操控安装后，SI 自动注册配好的本机 Playwright MCP 服务，通过 `stdio` 连接并向 Agent 提供浏览器工具。Agent 能打开正在运行的项目页面、点击控件、读取实际结果，发现问题时修复并复验。同一会话可以继续使用原页面。不同会话的标签页和登录状态各自独立。会话结束时，SI 关闭对应连接并释放浏览器资源。 [里程碑范围](../README.md#第十四步独立-chromium-浏览器验证)

## 官方 HTTP 插件范围与安装流程

本期官方目录提供「浏览器操控」和下表的 HTTP 应用。所有插件共用目录和安装、启停、删除入口。预设声明连接类型，后端复用已有 MCP 流程。Notion 用官方托管的 Streamable HTTP 地址 `https://mcp.notion.com/mcp`，由用户在普通浏览器授权工作区。Feature 5 已完成真实 Notion 授权、回跳、工具发现和页面读取，也验证过 SI 公开客户端身份。 [Notion 接入指南](https://developers.notion.com/guides/mcp/get-started-with-mcp#other-mcp-clients) · [SI 真实 Notion 验收](../feature5/feature5-MCP客户端验收记录.md#公开身份文件验收)

### 官方 HTTP 应用目录

按厂商公开文档筛选支持托管 Streamable HTTP 与浏览器 OAuth 的服务。厂商提供的 OAuth 流程需能使用 SI 已有的公开客户端身份（CIMD）或动态登记（DCR）。每项只声明插件编号、展示信息、官方地址和 OAuth。下表为本期交付范围，接入说明与实际 SI 兼容性分别验收。

| 官方插件 | MCP 地址 | 首次真实验收 |
| --- | --- | --- |
| Notion | `https://mcp.notion.com/mcp` | 读取已授权工作区的一张测试页面。Feature 5 已有真实连接记录，本期复验安装入口。 [Notion](https://developers.notion.com/guides/mcp/get-started-with-mcp#other-mcp-clients) |
| Vercel | `https://mcp.vercel.com` | 使用 SI 的公开 OAuth 客户端身份授权，读取测试项目的一次部署状态。 [Vercel](https://vercel.com/docs/agent-resources/vercel-mcp#client-identification-with-cimd) |
| Linear | `https://mcp.linear.app/mcp` | 搜索并读取一个已授权工作区的测试工单。 [Linear](https://linear.app/docs/mcp) |
| Sentry | `https://mcp.sentry.dev/mcp` | 搜索并读取一个测试项目的错误事件或 Issue。 [Sentry](https://mcp.sentry.dev/) |
| Supabase | `https://mcp.supabase.com/mcp?read_only=true` | 查看测试项目的表结构或查询测试数据，确认服务使用官方只读模式。 [Supabase](https://supabase.com/docs/guides/ai-tools/mcp#configuration-options) |
| ClickUp | `https://mcp.clickup.com/mcp` | 在已授权工作区搜索并读取一条任务。 [ClickUp](https://developer.clickup.com/docs/connect-an-ai-assistant-to-clickups-mcp-server) |
| GitLab.com | `https://gitlab.com/api/v4/mcp` | 读取一个已启用 MCP 的顶级组内的合并请求。 [GitLab](https://docs.gitlab.com/user/model_context_protocol/mcp_server/) |
| Atlassian | `https://mcp.atlassian.com/v2/mcp` | 在获准连接的测试站点读取 Jira 工单或 Confluence 页面。 [Atlassian](https://support.atlassian.com/atlassian-ai-gateway/docs/get-started-with-the-atlassian-remote-mcp-server) |
| Cloudflare | `https://mcp.cloudflare.com/mcp` | 授权测试账号的读取权限，用官方搜索与执行工具查看一项配置。 [Cloudflare](https://developers.cloudflare.com/agents/model-context-protocol/cloudflare/servers-for-cloudflare/#cloudflare-api-mcp-server) |
| Stripe | `https://mcp.stripe.com` | 授权 Stripe 测试环境，查看一条测试记录。 [Stripe](https://docs.stripe.com/mcp#manage-mcp-access-and-sessions) |

Vercel 对新客户端允许使用 CIMD 接入，要求公开身份中的 `logo_uri` 指向小于 100 KB 的 PNG 或 JPEG。SI 已有公开身份和回调，本轮未能读取生产身份 JSON 核对图标。Vercel 的真实验收须先核对 `logo_uri`，缺少或不符合时更新共用的客户端身份文件。 [Vercel 客户端身份要求](https://vercel.com/docs/agent-resources/vercel-mcp#client-identification-with-cimd) · [SI 公开身份实测](../feature5/feature5-MCP客户端验收记录.md#公开身份文件验收)

本轮还核对了 Figma、Asana V2 和 GitHub 远程版。Figma 要求客户端进入官方目录。Asana V2 要预注册应用并提供客户端凭据。GitHub 托管版要求宿主提供 GitHub 授权令牌，当前不支持动态登记，SI 已实测过自定义服务里的访问令牌接入。这三项待客户端准入或凭据路径确认后再进入一键授权目录。 [Figma](https://developers.figma.com/docs/figma-mcp-server/remote-server-installation/) · [Asana](https://developers.asana.com/docs/integrating-with-asanas-mcp-server) · [GitHub](https://github.com/github/github-mcp-server/blob/main/docs/host-integration.md) · [SI GitHub 验收](../feature5/feature5-MCP客户端验收记录.md#真实服务验证)

### 【功能决策｜插件页、MCP】首次连接及工具发现成功后才完成安装

点击「安装」后，SI 暂存本次服务配置，打开授权页面。授权成功后，SI 连接服务并读取工具清单。确认至少有一个可用工具时，才保存正式登记和凭据，将插件放入「已安装」并发布工具供 `tool_search` 使用。拒绝授权、授权完成前关闭窗口、授权超时和首次工具发现失败都结束本次安装并清理临时状态，卡片回到原「安装」入口。 [SI 回调后继续连接](../../../packages/coding-agent/src/mcp/manager.ts#L459) · [SI 连接及工具发现](../../../packages/coding-agent/src/mcp/manager.ts#L612)

Codex 本地插件先写入安装与启用记录，再启动后台 OAuth 并单独报告授权结果。SI 参考它以声明配置驱动通用 MCP 的做法，首次安装的提交点放在授权和工具发现之后。Pi p2 在配置中保存 `enabled`，另用运行状态报告是否需要登录，取消登录只结束该次授权。SI 用同样的区分表达服务是否启用和连接是否就绪。 [Codex 安装登记](../../../codex/codex-rs/core-plugins/src/manager.rs#L2633) · [Codex 授权结果](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L2079) · [Pi p2 启用配置](../../../pi/apps/p2/plugins/mcp/config.ts#L100) · [Pi p2 取消授权](../../../pi/apps/p2/plugins/mcp/sign-in.ts#L239)

### 【工程决策｜插件目录、Coding Agent】暂存安装并复用连接与授权

- 目录项含插件编号、展示信息和 MCP 预设。Notion 的预设为 `transport: http`、官方地址和 `authMode: oauth`。服务编号、授权尝试与临时连接在后端暂存。OAuth 复用既有协议和回调校验。安装按插件编号去重。完成前从已安装列表与工具目录隐藏。 [Codex 插件声明](../../../codex/codex-rs/plugin/src/manifest.rs#L17) · [SI OAuth 暂存](../../../packages/coding-agent/src/mcp/oauth.ts#L8)
- 授权未完成时，收到已确认的窗口关闭、取消或拒绝就结束尝试。外部页面可能隔离授权窗口，网页单看窗口句柄无法总是确定是否真的关闭。此时以用户在 SI 取消授权或现有授权截止时间收尾。服务端先接受有效回调时，授权页此后关闭不影响工具发现。已取消或超时的尝试拒绝晚到的回调。 [授权窗口行为](https://developer.mozilla.org/en-US/docs/Web/API/Window/open#return_value) · [SI 授权截止时间与回调身份](../../../packages/coding-agent/src/mcp/manager.ts#L409)
- 安装就绪后先保存凭据，再按现有文件写入机制提交带启用状态的 `mcp.json` 登记。正式登记成功后发布已验证连接和工具。保存失败时释放连接及本次临时凭据。HTTP 工具由该连接提供。本机共享清单按既有规则管理。 [SI 设置写入与凭据清理](../../../packages/coding-agent/src/mcp/settings.ts#L174)
- `mcp.json` 记录已纳入的 MCP 及其启用开关。首次官方安装符合就绪条件才入表，自定义服务沿用保存即启用。已安装项可切到「暂停」，保留配置和有效授权，同时撤下工具并断开 HTTP。恢复启用或「重新连接」复用现有入口与凭据，授权失效时接续 OAuth。连接状态随运行更新，只有已启用且连接发现了工具的 HTTP 服务才参与上下文。删除只移除该登记和它在 SI 的凭据。 [SI 启停与重新连接](../../../packages/coding-agent/src/mcp/manager.ts#L231) · [SI 删除](../../../packages/coding-agent/src/mcp/manager.ts#L286)

重点验收为从官方卡片安装后实际读取 Notion 页面、关闭授权与晚到回调、授权成功但工具发现失败，以及已安装后暂停、重新连接和删除。复用 Feature 5 的受控 OAuth 测试，新增验证聚焦官方安装的提交边界。 [Feature 5 真实 Notion 验收标准](../feature5/feature5-MCP客户端验收标准.md#case-30)

## 插件页面与侧栏

以两张参考图的目录导航、已安装列表和操作差异为交互参考。页面沿用 SI 的字体、排版和交互组件。

**侧栏入口**　主导航的「定时任务」下方增加「插件」。进入后使用插件侧栏，顶部「插件」返回官方目录，下方「已安装」列出已完成安装的插件和已登记的自定义 MCP。每项显示图标和名称，选中项高亮。暂停和断线的项仍在「已安装」中，可从原详情恢复。 [SI 侧栏导航](../../../web/src/pages/ChatPage.tsx#L50)

| 页面 | 打开方式 | 主要操作 |
| --- | --- | --- |
| 官方插件列表 | 从主导航或插件侧栏点「插件」 | 浏览本期全部 11 个官方插件。每项显示应用图标、名称、用途摘要和安装状态。点选应用进入详情。右上角保留「添加自定义 MCP 服务器」。 |
| 安装前详情 | 在目录选择尚未安装的插件 | 查看简介、使用示例和能力预览，点击「安装」。安装期间在这里显示进度，失败后恢复安装按钮。 |
| 已安装详情 | 从「已安装」或目录选中已安装项，或当前详情安装成功 | 页头用一个左右滑动开关表示和切换启用状态。需要时显示「重新连接」，删除放在更多操作里。自定义服务也在这里管理，并保留编辑配置入口。 |

官方插件的两个详情状态由同一个详情组件渲染。页头和正文共用插件图标、名称、用途摘要、基本信息和使用示例。例如，Notion 展示「查找项目周报并总结待办」，Vercel 展示「检查最近一次部署失败的原因」。安装成功后留在同一插件的详情，左侧新增该项，页头切换为管理操作。若用户已切到其他页面，仅刷新已安装列表。删除官方插件后，当前详情回到可安装状态。

**启用开关**　复用 SI 的 `Switch`。滑块在右表示启用，在左表示暂停。页面只用开关表达这两个状态，保留屏幕阅读器名称和键盘操作。滑块位置以服务端返回的启用状态为准。 [SI 开关组件](../../../web/src/components/ui/switch.tsx#L5)

**真实应用图标**　目录、侧栏与详情共用同一应用标识。官方插件采用厂商或上游发布的真实应用图标，落为 SI 随包提供的本地资源，每项保留素材来源。「浏览器操控」使用对应的 Playwright 项目标识。自定义服务使用通用连接图标。每款官方插件都应提供一个可辨识的应用图标和实际用途文案。 [Vercel 品牌素材示例](https://vercel.com/geist/brands)

**工具能力**　安装前显示目录提供的能力预览和示例，打开详情即可阅读。安装后保留这份介绍，并展开服务实际返回的工具名和说明。HTTP 已连通时使用运行清单。暂停时保留能力预览，启用开关滑到左侧。断线时显示连接状态和能力预览。本机 MCP 展示该登记的已保存工具清单，详情浏览无需启动会话进程。工具显示使用服务端数据，具体会话可执行的工具仍按会话实际连接和权限校验。 [SI 服务视图](../../../packages/coding-agent/src/mcp/manager.ts#L37) · [查看三个页面的验收](feature14-独立Chromium浏览器验证验收标准.md#插件页面与侧栏)

## 插件模块拆分（拟议）

建议在 `packages/coding-agent/src/plugins/` 建立插件模块。现有技术设计把官方目录拟放在 `mcp/official-plugins.ts`。若采用本方案，目录、安装和卸载的组织逻辑移到 `plugins/`，服务运行仍由 `mcp/` 管理。Codex 的插件清单分别声明 MCP、Skill、应用和 Hook，由对应运行层消费。Pi 的包也把安装管理与具体资源加载分开。 [Codex 插件清单](../../../codex/codex-rs/plugin/src/manifest.rs#L17) · [Codex 安装后通知 MCP 运行层](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L1627) · [Pi 包管理](../../../pi/packages/coding-agent/docs/packages.md#install-and-manage-packages)

| 模块 | 职责 |
| --- | --- |
| 插件 | 管官方目录、插件编号、配置来源、安装和卸载。收到安装请求后选择组件，把配置交给负责它的模块，按组件返回的结果汇总进度。同一插件的重复安装由插件入口合并。卸载按插件归属找到它安装的组件。 |
| MCP | 管自定义及插件提供的服务登记、授权凭据、启停、连接、工具发现与调用。官方 HTTP 安装的授权、连接和工具发现通过后，由 MCP 写入正式登记并报告就绪。 |
| Agent 会话 | 从现有工具入口获取可用工具，继续按权限组装模型上下文。MCP 工具仍由 MCP 管理器供给。 |

本期每个官方插件提供一个 MCP 服务。插件页根据服务登记的所属插件编号显示安装状态，启停和连接状态也读取同一登记及其运行状态。`mcp.json` 仍是这批插件的正式登记来源。用户从同一插件页添加第三方 MCP 时，MCP 模块直接保存自定义登记。如果用户另加一个指向同一地址的自定义服务，卸载官方插件仍只清理其自身登记和凭据。将来若开放注册第三方插件清单，插件模块负责登记来源和组织安装，各组件仍由自己的运行模块处理。 [SI 服务登记](../../../packages/coding-agent/src/mcp/manager.ts#L197) · [SI 工具装配](../../../packages/coding-agent/src/agent-session.ts#L241)

将来接入 CLI 时，插件页沿用统一的安装和卸载入口。若上游提供 `stdio` MCP 模式，可以把启动配置继续交给 `mcp/`。纯命令行接入由实际案例决定运行方式。Google 官方 `gwscli` 提供 CLI 和配套 Skill，钉钉 `dws` 也提供 CLI 和 Skill，可评估复用 SI 的 Skill 发现与命令执行。等首个非 MCP 组件落地时，再确定它的安装状态、登录与版本如何管理。 [Google Workspace CLI](https://developers.google.com/workspace/guides/workspace-cli) · [钉钉 Workspace CLI](https://github.com/DingTalk-Real-AI/dingtalk-workspace-cli) · [SI Skill 发现](../../../packages/coding-agent/src/skills.ts)

## 已确认选择

### 【功能决策｜网页、Coding Agent】浏览器操控支持安装、启停和删除

「插件」页统一提供官方目录和服务详情。安装前后页面、应用图标及工具能力的数据来源见[插件页面与侧栏](#插件页面与侧栏)。

用户主动安装官方「浏览器操控」后，插件提供预填的 Playwright MCP 配置，由通用 MCP 机制让工具可供 Agent 使用。安装成功后显示在左侧「已安装」，用户无需填写程序或参数。删除插件时撤下它提供的配置，通用 MCP 机制随之撤下工具、关闭该配置对应的实例。用户自行注册的服务按各自登记管理。Codex 的服务端在插件安装和删除后通知 MCP 运行时刷新配置。 [Codex 安装刷新](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L1627) · [Codex 删除刷新](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L2118)

已安装的官方插件可从详情停用和重新启用，与自定义 MCP 共用服务启停流程。停用保留安装记录与配置，同时收回工具并关闭对应会话进程。重新启用后，首次实际调用建立新的会话进程。 [Codex 插件启停](https://learn.chatgpt.com/docs/plugins#plugin-browser-in-codex-cli)

### 【功能决策｜网页、MCP 设置】自定义 MCP 从插件页添加和管理

将设置里的 MCP 管理迁到「插件」，在页面右上角提供「添加自定义 MCP 服务器」。用户选择连接类型后填写对应表单。

- **HTTP（Streamable HTTP）**　填写服务名、地址和原有授权信息，沿用访问令牌和 OAuth。
- **本机（stdio）**　填写服务名、启动程序及逐项参数，由 SI 在运行后端的机器上启动该程序。

新建或编辑自定义服务时，用户点一次「保存」，SI 保存有效配置并自动开始启用。保存本机配置即允许 SI 运行登记的程序。HTTP 如需 OAuth，保存后直接进入同一次启用流程中的授权步骤。已保存的自定义服务出现在左侧，方便查看进度、继续授权、启停、编辑或删除。页面迁移以现有服务记录为来源，保持原服务身份、配置、凭据和启用状态。 [现有设置入口](../../../web/src/components/SettingsDialog.tsx#L46) · [启用与授权](../../../web/src/components/McpSettings.tsx#L192) · [保存配置与凭据](../../../packages/coding-agent/src/mcp/settings.ts#L74)

### 【工程决策｜Coding Agent、MCP】后端按 Pi 提供通用本机 MCP 接入

以 Pi 的本机 MCP 接入作为后端主参考。SI 后端支持根据登记的程序和参数启动、连接本机服务，提供工具并管理会话资源。「浏览器操控」使用这条通用链路接入预设的 Playwright MCP，本期以实际 Chromium 浏览器验证为正式验收目标。 [Pi 注册命令](../../../pi/packages/coding-agent/src/extensions/mcp/cli.ts#L348) · [Pi 本机连接](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L100) · [Pi 会话关闭](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L1250)

### 【工程决策｜插件、Coding Agent】插件提供组件配置，由通用运行层执行

参照 Codex，插件自带名称、简介和所需组件的配置。Codex 的插件清单可以直接声明 MCP 服务，也可以引用配置文件。加载后，插件服务与用户配置的服务进入同一个 MCP 服务目录，目录保留配置来源。SI 本期的「浏览器操控」提供一份本机 MCP 配置，预填启动程序和 Playwright 的 Chromium 隔离参数。插件管理负责登记与撤下这份配置。通用 MCP 层负责连接、工具发现、调用与清理，插件安装与用户手填的服务共用这条链路。 [Codex 插件组件说明](https://learn.chatgpt.com/docs/plugins#overview) · [Codex 插件清单](../../../codex/codex-rs/plugin/src/manifest.rs#L17) · [Codex 服务目录](../../../codex/codex-rs/codex-mcp/src/catalog.rs#L174) · [Codex MCP 运行层](../../../codex/codex-rs/core/src/session/mcp_runtime.rs#L328)

配置来源用于展示和撤下登记。本机进程按会话和服务登记项归属，安装官方插件和启用自定义本机服务遵循同一套启动、发现、调用与清理规则。验收除真实 Playwright 浏览器闭环外，还应通过自定义入口验证一个非浏览器 `stdio` 服务可以连接、提供工具、执行并收尾，并复跑原有 HTTP 服务的授权和调用用例。 [现有 HTTP 测试](../../../web/tests/e2e/mcp.spec.ts#L7)

### 【功能决策｜会话、Coding Agent】浏览器归后台会话，切换聊天时保留

参考 DSH，聊天 A 所用的 Playwright MCP 连接和 Chromium 归 A 的后台会话管理。从 A 切到 B 时，页面切换显示，A 可以继续执行任务。只要 A 的会话和浏览器仍在，切回后可以接着操作。释放后台会话时，SI 同时关闭它启动的浏览器和 MCP 连接。会话重新加载后，下次使用浏览器时建立新的浏览器状态，原来的标签页和登录状态需要重新建立。本机 MCP 的关闭沿用共同的会话释放流程。 [DSH 会话归属](../../../deepseek-harness/docs/subsystems/browser-use.zh.md#session-所有权) · [DSH 会话释放](../../../deepseek-harness/packages/experimental/browser-use-runtime/src/index.ts#L171) · [SI 后台会话](../../../packages/coding-agent/src/sessions.ts#L167)

### 【功能决策｜会话、服务端】后台会话连续 5 分钟无人查看、无调用、无任务后回收

用户要求参照 Pi p2 的三个空闲条件。后台会话在查看者、进行中的调用和任务均为零后开始计时，SI 与 Pi p2 默认都等待 5 分钟。Pi p2 在实际停止前重新确认当前实例仍空闲。SI 回收后保留持久化的聊天、定时任务设置和服务登记，后续查看、发送或定时任务到点时可以恢复同一个会话。会话附带的本机 MCP 资源随回收统一关闭。 [Pi p2 活动计数](../../../pi/apps/p2/src/runtime/worker.ts#L195) · [Pi p2 默认时长](../../../pi/apps/p2/src/hosts/session-workers.ts#L146) · [Pi p2 停止前复核](../../../pi/packages/chord/src/node/workers/workers.ts#L805) · [SI 复用会话的定时任务](../../../packages/server/src/webserver/index.ts#L375)

建议以有效的会话订阅计算查看者，切换、取消订阅和断线分别释放对应订阅。活动调用涵盖请求接收和工具执行，已启动的主任务、定时任务、后台 Bash 和子任务在收尾前仍占用会话。下一次尚未触发的定时任务由调度器在到点时重新取得会话。临近到期的新查看或新调用可取消计时，释放已经开始时则等旧实例收尾后再恢复。 [SI 订阅](../../../packages/server/src/webserver/index.ts#L973) · [SI 后台 Bash 状态](../../../packages/coding-agent/src/tool-runtime.ts#L384) · [子任务说明](../../../docs/development.md#运行项目)

### 【工程决策｜会话、服务端】沿用 SI 的会话结构，关闭时清理整个会话的运行资源

SI 沿用同一个 Node 后端管理多个 `AgentSession` 实例。后台会话关闭时，统一释放该会话拥有的运行资源，包括 MCP 子进程、Chromium、计时器、订阅、回调、临时对象和会话专属缓存。共享资源由其原有归属模块管理。已保存的聊天、任务配置、插件安装状态和工作区文件属于持久数据，后续可以用原会话编号重新打开。 [SI 会话管理](../../../packages/coding-agent/src/sessions.ts#L22) · [Pi p2 空闲恢复测试](../../../pi/apps/p2/test/p2/m1.test.ts#L140)

## 现状与设计依据

- SI 的 MCP 设置保存服务地址及授权信息。后端共用一个 MCP 管理器，当前连接使用 HTTP。Coding Agent 已有按会话发现工具、提供工具、校验权限和回填结果的链路。Feature 14 触发 Feature 5 记录的本机 `stdio` 重新评估条件。 [SI 注册请求](../../../packages/server/src/webserver/protocol.ts#L18) · [共用管理器](../../../packages/server/src/webserver/index.ts#L239) · [HTTP 客户端](../../../packages/mcp/src/client.ts#L65) · [会话提供工具](../../../packages/coding-agent/src/agent-session.ts#L234) · [既有取舍](../../设计妥协记录.md#传输范围集中在远程-streamable-http)
- Pi 用程序和参数数组启动本机 MCP，底层 `StdioTransport` 已由 SI 依赖的 `pi-mcp` 提供。Pi p2 默认将本机服务实例按会话和运行位置区分。Playwright 的隔离模式为浏览器使用独立的临时状态。分开启动服务进程时，仍需确保它们使用独立的浏览器状态。 [Pi 注册参数](../../../pi/packages/coding-agent/src/extensions/mcp/cli.ts#L428) · [Pi p2 实例归属](../../../pi/apps/p2/plugins/mcp/config.ts#L106) · [Playwright 浏览器配置](https://github.com/microsoft/playwright-mcp#user-profile)
- SI 切换会话、关闭网页或断线时，已经加载的后端会话仍可继续使用。当前会话管理器可从 SQLite 重新加载历史，正常关闭 SI 后端时会批量关闭仍在内存中的会话。新增单会话回收时应复用会话关闭资源的路径。 [SI 使用说明](../../../docs/development.md#运行项目) · [SI 会话加载与关闭](../../../packages/coding-agent/src/sessions.ts#L167) · [Pi 会话关闭](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L1250)
- 通用 `stdio` 负责消息收发和进程收尾。MCP 规范建议关闭时先关闭服务的标准输入，再等待退出，必要时终止进程。插件登记和用户登记的本机服务都在后台会话释放、服务停用或撤下时关闭对应实例。空闲回收由统一的后台会话规则触发。SI 用自身跟踪的查看、调用和任务判断回收时机，服务自行启动的后台工作只有在 SI 能追踪时才会计入。 [MCP 生命周期规范](https://modelcontextprotocol.io/specification/2025-11-25/basic/lifecycle#shutdown) · [Pi 关闭传输](../../../pi/packages/mcp/src/transports/stdio.ts#L156) · [Pi 停用服务](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L736)

## 已确认的工具目录与启动方式

### 【功能决策｜会话、Coding Agent】登记时读取工具清单，首次实际调用时启动会话进程

已确认在安装时读取实际工具清单，再按调用启动。Codex 对满足条件且有可用工具清单缓存的 `stdio` 服务支持推迟连接。SI 沿用缓存清单与实际连接各司其职的思路，明确安装时探测和会话首次调用两个触发点。 [Codex 延迟启动](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L773) · [Codex 缓存目录](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L266) · [Pi 后台连接](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L1112)

1. **准备清单。** 用户安装插件，或保存新建或修改过启动配置的自定义本机服务时，SI 按服务配置临时启动一次 `stdio` 进程，完成握手后通过 `tools/list` 读取工具名、说明和参数定义。成功读到的清单先暂存，再关闭进程，确认收尾后才发布清单。启动或读取失败时报告失败，官方卡片保留「安装」，自定义服务保留配置和启用开关。 [MCP 工具列表](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#listing-tools)
2. **搜索。** 组装模型上下文时，SI 检查服务是否已启用及当前会话是否允许使用 MCP。服务名可出现在提示词中，保存的工具清单供 `tool_search` 匹配。搜索选中的工具从下一次模型请求起可调用。查询清单期间无需启动会话进程。 [SI MCP 服务提示](../../../packages/coding-agent/src/system-prompt.ts#L12) · [SI 工具搜索](../../../packages/coding-agent/src/mcp/tool-search.ts#L175)
3. **调用。** 模型真正调用时，SI 先复查服务状态及会话权限，再启动或复用该会话的服务进程。从实际连接取得当前工具定义，核对目标工具及参数后才发送。若工具被移除或参数定义产生不兼容变化，用本次调用的失败结果通知模型，并更新它可搜索的清单。当前会话本来就维持连接时，从该连接获得目录更新。 [SI 调用前校验](../../../packages/coding-agent/src/mcp/manager.ts#L351) · [MCP 工具目录更新](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#list-changed-notification)

通用服务可能因配置、运行环境或项目目录不同而提供不同工具。建议清单和产生它的配置及环境关联，连接后的实际工具定义归属于当前会话。一个会话发现的特殊目录不覆盖其他环境的清单。服务长时间未连接时，新增工具可通过现有重新连接或配置验证路径重新探测。真实 Chromium 验收还需确认浏览器组件能启动并实际操作页面。 [Codex 目录缓存上下文](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L745) · [DSH 实际页面验证](../../../deepseek-harness/packages/experimental/browser-use-runtime/tests/mcp-upstream.ts#L82)

## 共享工具清单与会话实际清单（已确认）

Hermes 将可延迟启动的 MCP 工具定义保存到本机应用数据目录的 `cache/mcp_schema_cache.json`，用服务名和启动配置指纹匹配清单。Codex 的通用 MCP 清单缓存放在进程内存，并考虑启动配置和运行环境。Pi p2 在管理器热重载时沿用内存中上次返回的工具定义。DSH、OpenCode 和本地可核对的 Claude Code CLI 路径在连接后读取工具定义，再刷新运行时的清单。 [Hermes 文件缓存](../../../hermes/tools/mcp_schema_cache.py#L18) · [Hermes 延迟启动](../../../hermes/tools/mcp_tool_discovery.py#L413) · [Codex 内存缓存](../../../codex/codex-rs/codex-mcp/src/tool_catalog_cache.rs#L34) · [Pi p2 重载](../../../pi/apps/p2/plugins/mcp/server.ts#L117) · [DSH 目录读取](../../../deepseek-harness/packages/mcp/mcp-client/src/tools.ts#L144) · [OpenCode 目录读取](../../../opencode/packages/core/src/mcp/client.ts#L843) · [Claude Code CLI 目录读取](../../../claude-code/restored-src/src/services/mcp/client.ts#L1743)

SI 采用 Hermes 的单独文件缓存。每个 SI 数据目录只有一份 `cache/mcp-tools.json`，默认路径为 `~/.agent-learning/cache/mcp-tools.json`。该文件按服务保存本机 `stdio` MCP 的工具清单，覆盖官方插件和自定义服务。HTTP 工具清单继续由已建立的 HTTP 连接提供。服务配置、启用状态与登记继续由 `mcp.json` 保存。本期无需新增 SQLite 表，既有 `session_mcp_tool_loads` 继续记录每个会话选中过哪些 MCP 工具。 [SI MCP 数据目录](../../../packages/server/src/webserver/index.ts#L315) · [SI 配置文件](../../../packages/coding-agent/src/mcp/settings.ts#L74) · [SI 已加载工具记录](../../../packages/coding-agent/src/session-store.ts#L96)

清单按服务编号、启动配置版本和适用运行环境匹配。安装、首次启用或重新探测成功后原子写入。`tool_search` 只使用当前已启用且配置匹配的清单。配置变更使旧清单失效，删除服务时随登记清理对应缓存。SI 启动时校验清单，缺失、损坏或不匹配时自动在后台重建已启用本机服务的缓存。恢复最终失败时保留原登记并设为停用。真正执行时仍复核服务返回的工具定义。文件结构及更新时序在安装流程中细化。 [Hermes 无效缓存回退](../../../hermes/tools/mcp_tool_discovery.py#L413)

会话在连接本机服务前用共享清单搜索工具。连上后，以该进程返回的完整清单为准，清单保存在会话运行内存中，可增减工具。运行中的变更通知只刷新发出通知的连接，会话关闭时释放运行清单。保存新的共用启动配置时，SI 探测一次并更新共享清单。 [Pi p2 按连接刷新](../../../pi/apps/p2/plugins/mcp/instances.ts#L381) · [共享清单更新](feature14-独立Chromium浏览器验证验收标准.md#case-09) · [运行清单变化](feature14-独立Chromium浏览器验证验收标准.md#case-18)

## 流程与模块草稿

### 3.1 回收并恢复后台会话

已确认后端会话连续 5 分钟无人查看、无调用、无任务时开始回收。SI 释放该会话的运行资源，用户重新打开或任务到点时，从持久化记录恢复原会话。本次对照 Pi 后修订了等待流程。有效的网页订阅等旧实例退出后自动恢复。定时轮次的暂缓与接续沿用已有待提交记录。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Entry as 会话入口 WebServer
    participant Scheduler as 定时调度 ScheduleRunner
    participant Registry as 会话管理 Sessions
    participant Session as 后台会话 AgentSession
    participant Tools as 会话工具资源 McpManager 与 ToolRuntime
    participant DB as 会话存储 SessionStore
    User->>Entry: 从聊天 A 切走或关闭页面
    Entry->>Registry: 释放这一条会话订阅
    Session-->>Registry: 更新调用和任务的活动状态
    Tools-->>Registry: 更新后台任务活动状态
    Registry->>Registry: 查看者、调用和任务均归零后开始计时
    alt 到期前有新查看或有工作开始
        Entry->>Registry: 提交查看或工作的会话编号
        Registry->>Registry: 取消计时，继续复用当前会话
    else 连续空闲满 5 分钟
        Registry->>Registry: 复核当前实例仍空闲，进入关闭状态
        Registry->>Session: 关闭该会话的运行实例
        Session->>Session: 释放本会话的订阅、回调和临时对象
        Registry->>Tools: 清理属于 A 的本机 MCP 和工具运行资源
        opt 清理期间用户切回 A
            Entry->>Registry: 订阅会话 A，等待同一次清理
            Registry-->>Entry: 正在恢复，保留有效订阅
        end
        opt 清理期间定时任务到点
            Scheduler->>DB: 登记本次待提交轮次
            Scheduler->>Entry: 请求取得原会话 A
            Entry->>Registry: 查询会话是否已可用
            Registry-->>Entry: 旧实例正在清理
            Entry-->>Scheduler: 保留原轮次待提交，继续扫描其他任务
        end
        alt 清理成功
            Tools-->>Registry: 确认会话资源已关闭
            Registry->>Registry: 移除旧会话实例
            opt 有待提交的定时轮次
                Registry-->>Entry: 通知回收完成
                Entry->>Scheduler: 触发再次扫描
                Scheduler->>Entry: 按原轮次编号尝试提交
            end
            opt 有等待中的恢复请求或之后再次使用 A
                Registry->>DB: 按原会话编号读取历史
                DB-->>Registry: 返回已保存的记录
                Registry->>Session: 创建新实例并载入原历史
                Registry-->>Entry: 交回可继续使用的会话 A
            end
        else 清理仍未确认
            Tools-->>Registry: 返回未完成的清理
            Registry->>Registry: 保留旧实例归属，继续跟踪关闭
            Note over Entry,Registry: 有效订阅继续等待，发送请求按原超时规则处理
            Note over Registry,Tools: 晚到的退出确认继续上述恢复流程
        end
    end
```

#### 会话入口 WebServer

**职责**　把当前正在查看聊天的页面，以及需要使用会话的请求，关联到正确的后台会话。多个标签页各持有自己的订阅，切换、断线或停止订阅时分别释放。

**接口（新增 0，修改 2）**

- 【修改】`WebServer.connect()` 的会话接入（内部方法）。沿用已有 WebSocket 订阅协议，订阅开始和结束时通知会话管理器。发送消息和会话操作同样通过会话管理器取得会话。清理未结束时，网页订阅显示「正在恢复」并保持等待，退出确认后沿同一订阅推送结果。切走或断线取消该订阅的恢复需求。发送等一次性请求仍限时等待，超时走现有错误路径。 [订阅入口](../../../packages/server/src/webserver/index.ts#L973) · [网页处理订阅错误](../../../web/src/chat/state.ts#L221)
- 【修改】定时任务接入（内部方法）。旧实例在清理时立即告知调度器暂缓。取得可用实例后才准备和提交本次执行，期间持有该实例。旧实例释放时通知现有调度器扫描待提交轮次。 [SI 定时任务入口](../../../packages/server/src/webserver/index.ts#L360)

**数据（新增 0，修改 0）**

- 【沿用】会话编号与订阅编号。会话编号标识用户打开的聊天，订阅编号区分同一个网页的新旧订阅。

#### 会话管理 Sessions

**职责**　汇总查看、调用和任务状态，负责回收计时、关闭顺序以及按需恢复。由同一个管理器防止旧会话尚在清理时又同时创建一份新实例。

**接口（新增 1，修改 0）**

##### 【新增】取得和释放会话的统一入口（内部接口，拟议）

**用途**　供查看、发送、后台任务和其他需要会话的操作取得当前实例，并在操作结束时归还。

**主要流程**　任一活动开始时取消空闲计时，三个条件同时为零时重新计时。到期时再次核对实例身份和活动状态，确认后收起新操作入口并开始清理。各负责模块按归属清理会话对象和工具资源。发现某项失败时，仍处理其余彼此独立的清理。旧实例的收尾得到确认后才从管理器移除。用户再次打开时，从已保存记录恢复原会话编号对应的新实例。 [SI 现有会话加载](../../../packages/coding-agent/src/sessions.ts#L167) · [Pi p2 停止前复核](../../../pi/packages/chord/src/node/workers/workers.ts#L805)

临近到期的新查看可复用旧实例。已经开始清理时，新的请求共享同一次等待。旧实例收到退出确认后，为仍有需求的会话只恢复一个新实例。订阅仍有效就自动接上，所有需求都消失则完成回收即可。确认恢复失败才提示错误。 [Pi p2 旧进程退出后再启动](../../../pi/packages/chord/src/node/workers/workers.ts#L481) · [Pi p2 实际启动失败提示](../../../pi/apps/p2/plugins/chat/web.tsx#L1698)

**数据（新增 1，修改 0）**

- 【新增】会话活动与回收状态（归属 `Sessions`）。记录某个实例的查看者、调用和任务数量、开始连续空闲的时间，以及清理进度与未完成项。只保存在服务端内存。会话历史仍由现有 SQLite 保存。

**构造示例**

```typescript
const activity = {
  sessionId: 'chat-a',
  viewerCount: 0,
  activeCallCount: 0,
  activeTaskCount: 0,
  status: 'idle',
  idleSince: '2026-11-29T10:00:00+08:00',
}
```

#### 定时调度 ScheduleRunner

**职责**　登记并跟踪定时轮次，待原会话可以使用时提交。

**接口（新增 0，修改 2）**

- 【修改】`deliver()`（内部方法，拟议）。定时轮次在回收期间保持待提交，其他计划继续扫描。可用时沿用原轮次编号，只在原接收事务成功后标记已接收。同计划后续到期沿用重叠跳过规则，暂停、删除和改时间按现有规则使尚未接收的轮次作废。确认无法恢复时沿用失败处理，例如原会话已被删除。 [Pi p2 先等旧进程退出](../../../pi/packages/chord/src/node/workers/workers.ts#L360) · [Feature 7 原编号恢复](../feature7/feature7-定时任务验收标准.md#case-20)
- 【修改】`scan()`（后端内部接口，拟议）。收尾完成后触发扫描，若已有扫描则等它结束后补扫一次。周期扫描与后端重启也可接续。 [SI 扫描待提交项](../../../packages/scheduler/src/schedule-runner.ts#L65)

**数据（新增 0，修改 0）**

- 【沿用】`scheduled_runs` 中的原定时刻、轮次编号与待提交状态。保留每条计划的一次待提交轮次。

#### 后台会话 AgentSession

**职责**　建立和结束会话内部工作，报告任务何时启动与收尾，关闭时释放自身持有的运行资源。

**接口（新增 0，修改 1）**

##### 【修改】`AgentSession.close()`（内部方法）

**用途**　完成对单个会话的收尾，供空闲回收与 SI 退出共用。

**主要流程**　收到关闭请求后防止新的会话工作进入，清除回调、订阅和仅用于本次运行的对象，等待关闭处理完成。区分空闲回收与 SI 退出的关闭原因。核对本地 `main`（`d2e59af`）发现，现有退出路径会清理部分持久化待发消息，空闲回收需保留已保存的待发消息，供原会话之后恢复。 [当前关闭入口](../../../packages/coding-agent/src/agent-session.ts#L1450) · [待发消息行为](../../../docs/development.md#运行项目)

**数据（新增 0，修改 0）**

- 【沿用】会话运行与持久化记录。仍在执行的主任务、回填和自动继续工作算活动。已保存并暂停的事项随历史恢复。

#### 会话工具资源 McpManager 与 ToolRuntime

**职责**　报告会话拥有的后台任务，按会话编号释放各自管理的运行资源。MCP 管理器关闭会话所属的本机连接和子进程。工具执行模块清理该会话独有的进程引用、缓存日志和临时资源。会话仍有后台 Bash 等任务时，空闲条件不成立。 [MCP 现有连接清理](../../../packages/coding-agent/src/mcp/manager.ts#L700) · [Bash 运行记录和日志](../../../packages/coding-agent/src/tool-runtime.ts#L384)

**接口（新增 2，修改 0）**

- 【新增】MCP 按会话释放（内部接口，拟议）。按旧会话实例定位它拥有的本机连接，关闭服务及其子进程。MCP 管理器为同一进程保留同一份收尾状态，§3.4 按服务停用时可共享正在执行的关闭操作。等待超时后继续跟踪退出结果。已经失败的步骤按原资源记录重试，已经退出的进程直接确认完成。相邻会话的连接及应用共享的 HTTP 连接继续由原归属管理。 [SI 当前连接关闭](../../../packages/coding-agent/src/mcp/manager.ts#L725) · [Pi 关闭并等待进程退出](../../../pi/packages/mcp/src/transports/stdio.ts#L156)
- 【新增】工具运行资源按会话释放（内部接口，拟议）。清理本次实例的运行资源和内存缓存，完成后通知会话管理器。失败时由会话管理器保留清理状态。

**数据（新增 1，修改 0）**

- 【新增】本机 MCP 连接归属（归属 `McpManager`）。用会话和服务编号定位进程，由本机工具调用和会话回收共用。

#### 会话存储 SessionStore

**职责**　按原会话编号提供已保存的聊天及相关状态，用于恢复。

**接口（新增 0，修改 0）**

- 【沿用】`loadSession()`（内部查询）。按会话编号读取一致的历史；读取失败时沿用现有错误返回。 [历史读取](../../../packages/coding-agent/src/session-store.ts#L385)

**数据（新增 0，修改 0）**

- 【沿用】`SessionHistory`。在旧实例完成清理后，供会话管理器建立该会话的新实例。

#### 重点验收

用可控制的时钟核对三类活动均为零才开始计时、任一活动到来时取消、到期后清理范围正确。覆盖两个标签页只关其中一个、后台任务未结束时离开、刚到期时重新打开，以及清理延迟后同一订阅自动恢复、清理一项失败但其余资源正常释放。清理期间到点的定时任务保持待提交，释放后按原轮次编号运行一次。现有浏览器会话测试已覆盖切换和重连，本次补单会话释放和资源清理的覆盖。 [现有会话测试](../../../web/tests/e2e/sessions.spec.ts#L174)

### 3.2 安装插件、启用自定义服务并读取工具清单

已确认自定义服务的保存与启用流程。用户从「插件」页安装官方插件，或保存新增或编辑的自定义服务。官方插件提供预填配置，自定义服务使用用户填写的配置。两者的本机服务交给同一个 MCP 管理器处理。下文仍将拟议的内部接口单独标出。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Page as 插件页
    participant API as WebServer
    participant Manager as MCP 管理器
    participant Prep as 官方预设的依赖准备命令
    participant Service as MCP 服务
    participant Auth as OAuth 授权方
    participant Store as 配置与工具清单
    Note over Manager,Store: 启动时后台重建无效清单，自动恢复最终失败则停用服务
    alt 安装官方插件
        User->>Page: 点击安装
        Page->>API: 提交官方插件编号
        API->>Manager: 读取预填配置并提交安装
    else 保存自定义服务
        User->>Page: 填写或编辑配置后点击保存
        Page->>API: 提交 HTTP 或本机配置
        API->>Manager: 保存并启用
        Manager->>Store: 保存有效配置
        Note over Manager,Store: 保存失败时直接返回，启用流程到此结束
    end
    Manager-->>API: 已受理，返回编号和当前进度
    API-->>Page: 显示进度，自定义服务出现在左侧
    alt 本机 stdio 需要准备新清单
        opt 官方预设需要准备系统上缺少的工具依赖
            Manager->>Prep: 运行预设提供的准备命令
            Prep-->>Manager: 返回准备结果
            Note over Manager,Prep: 准备失败时结束本次探测并报告原因
        end
        Manager->>Service: 临时启动进程并完成 MCP 握手
        Manager->>Service: 读取完整工具列表
        opt 工具清单读取成功
            Manager->>Store: 暂存这次读取的工具清单
        end
        Manager->>Service: 关闭本次探测连接与进程
        alt 清单已暂存、进程已关闭且请求仍有效
            Manager->>Store: 发布工具清单，提交安装或启用状态
        else 失败或请求已过期
            Manager->>Manager: 丢弃本次清单并完成收尾
        end
    else Streamable HTTP 需要建立连接
        Manager->>Service: 发起现有 HTTP 连接流程
        opt 需要用户完成 OAuth
            Manager-->>API: 报告待授权
            API-->>Page: 更新为待授权
            Page->>API: 发起现有授权流程
            API-->>Page: 返回授权链接
            Page-->>User: 打开授权页或提供授权链接
            alt 用户同意且本次授权有效
                User->>Auth: 确认授权
                Auth-->>API: 通过浏览器回跳传回授权结果
                API->>Manager: 校验回调并继续连接
            else 用户取消或授权到期
                API->>Manager: 结束本次授权
            end
        end
        opt 连接通过且所需授权完成
            Manager->>Service: 通过现有连接读取工具
            Service-->>Manager: 返回当前连接可用的工具
        end
        opt 官方 HTTP 插件安装
            opt 连接就绪且读到可用工具
                Manager->>Store: 保存凭据并提交已启用的登记
            end
            alt 正式登记已提交
                Manager->>Manager: 发布连接和工具
            else 授权、连接、工具发现或登记失败
                Manager->>Manager: 结束安装并清理暂存状态
            end
        end
    end
    Manager-->>API: 通知设置状态已更新
    API-->>Page: 推送设置变更通知
    Page->>API: 收到通知后重新读取状态
    API-->>Page: 返回最新状态和可用工具数量
```

#### 插件页

**职责**　展示官方目录、已安装项和已登记的自定义服务。官方「浏览器操控」可以安装，安装后进入详情管理启停和删除，交互见 §3.4。右上角「添加自定义 MCP 服务器」支持 HTTP 和本机两种表单。新建或编辑自定义服务时，点击「保存」就提交启用。

**接口（新增 1，修改 1）**

- 【新增】官方目录及安装操作。页面提交插件编号，收到处理中的状态后显示「安装中」。成功后出现在左侧「已安装」。失败后在卡片显示原因，保留原「安装」操作。
- 【修改】自定义 MCP 设置。将现有功能迁入插件页，新增本机程序和参数输入。配置保存成功后，服务出现在左侧并展示当前进度。HTTP 显示连接或授权状态，OAuth 需要用户同意时复用现有授权窗口和链接。本机显示「准备中」或「已启用」。启用失败时，显示失败原因并保留已保存配置。启用失败和主动停用都可以通过详情的原开关重新启用。刷新和重连后读取服务端状态，设置变动继续使用现有通知。 [SI 自定义服务操作](../../../web/src/components/McpSettings.tsx#L192) · [SI 设置变更通知](../../../web/src/chat/client.ts#L87)

**数据（新增 0，修改 0）**

- 【沿用】由服务端返回的设置状态。页面使用 WebServer 的目录和服务视图渲染，当前连接状态由 MCP 管理器报告。

#### 设置入口 WebServer

**职责**　提供官方插件和自定义 MCP 的操作入口，校验请求并把配置变更交给 MCP 管理器。安装与本机启用采用后台处理，页面可等待最终状态，首次下载依赖或服务启动较慢时也能刷新页面查看进度。现有 MCP 设置请求的客户端超时为 30 秒。 [SI 设置入口](../../../packages/server/src/webserver/mcp.ts#L39) · [SI 请求超时](../../../web/src/chat/client.ts#L425)

**接口（新增 3，修改 1）**

- 【新增】读取官方插件目录、安装官方插件、删除官方插件。安装请求只收插件编号，服务端按编号取预填配置。已受理的安装返回当前进度。删除按配置来源撤下插件登记及其工具。
- 【修改】自定义服务设置入口。新增和编辑请求在保存配置成功后，由后端接续启用，返回服务编号和当前进度。HTTP 启用使用现有连接与 OAuth 流程。本机启动和清单准备由 MCP 管理器在后台完成。清单自动恢复最终失败时，服务详情通过原开关的左侧位置表示停用。状态通过现有的设置查询与变更通知传回。 [SI MCP 路由](../../../packages/server/src/webserver/mcp.ts#L39) · [SI 设置通知发布](../../../packages/server/src/webserver/index.ts#L319)

**数据（新增 1，修改 1）**

- 【新增】官方插件定义（归属服务端目录）。至少包含插件编号、名称、说明和预填的 MCP 配置。「浏览器操控」声明固定版本的本机服务和隔离参数。「Notion」声明官方 HTTP 地址和 OAuth。MCP 管理器按传输类型处理。 [Codex MCP 插件清单](../../../codex/codex-rs/plugin/src/manifest.rs#L17) · [Playwright MCP 配置](https://github.com/microsoft/playwright-mcp#configuration)
- 【修改】目录和服务视图。分别返回是否已安装和是否启用，以及准备进度、失败阶段和当前可用工具数。本期官方插件由其服务登记是否存在判断是否已安装，由该登记的启用状态判断工具是否启用。工具数来自匹配清单或现有 HTTP 连接。

#### MCP 管理器 McpManager

**职责**　管理探测进度、启用状态和清单的可见性。安装与自定义本机启用共用探测流程，探测连接由应用持有，完成后即关闭。会话连接等模型实际调用时再创建，归对应后台会话管理。

**接口（新增 2，修改 3）**

- 【新增】准备本机服务工具清单（内部接口）。按登记的启动配置启动临时 MCP，设定启动与读取的等待上限。完成握手后，有工具能力的服务读取所有分页。服务没有工具时保存空清单，页面显示「无可用工具」。成功读到的定义先暂存，随后关闭临时进程。确认进程已关闭且请求仍对应当前配置后，发布清单，再提交安装或启用。失败会记录阶段并执行收尾。进程未确认退出时保留归属完成清理，清理完成后再启动下一次探测。 [SI 当前发现工具](../../../packages/coding-agent/src/mcp/manager.ts#L614) · [Pi 工具列表分页](../../../pi/packages/mcp/src/client.ts#L297) · [Pi 关闭本机传输](../../../pi/packages/mcp/src/transports/stdio.ts#L156) · [MCP 工具列表](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#listing-tools)
- 【新增】读取已启用服务的工具清单（内部接口）。检查服务登记、当前配置与适用运行环境。匹配的定义供会话组装 `tool_search` 的候选目录，按会话权限筛选。读取只访问已有的有效清单。工具调用时继续复核实际定义，详见「已确认的工具目录与启动方式」。
- 【修改】`McpManager.start()`（内部接口）。启动时校验文件与各条清单。有效且匹配的直接加载，缺失或无效的清单由后台按顺序重建，仅处理当前已启用的本机服务。整个 JSON 读不到有效结构时，按这些服务的清单全部缺失处理。复用原登记的启动命令、临时探测和原子写入规则，浏览器等官方依赖准备仍由安装触发。恢复等待期间可以使用 SI，搜索读取已就绪的定义。首次探测失败且完成收尾、配置仍有效时，后端自动再连接一次。最终仍失败时，确认登记尚未变更后保存为「已停用」，原因记入后端日志。 [SI MCP 启动](../../../packages/coding-agent/src/mcp/manager.ts#L143) · [Hermes 无效缓存处理](../../../hermes/tools/mcp_schema_cache.py#L41)
- 【修改】保存服务。校验并保存配置后，调用服务启用流程。新建或编辑连接配置时，使用新配置连接或探测。编辑启动程序或参数时，撤下旧工具并关闭旧实例，再探测新配置。已经可用、仅改显示名称时，更新名称并复用现有连接或清单。启用失败时保留已保存的配置。 [SI 服务保存](../../../packages/coding-agent/src/mcp/manager.ts#L197)
- 【修改】服务启停。保存后的自动启用、手动重新启用和失败重试使用同一套按传输类型选择的流程。HTTP 沿用现有后台连接和授权。本机启用走共同探测。已启用且清单可用的重复启用直接返回当前状态，同一服务和配置的重复准备请求共享本次处理。停用、删除或再次修改启动配置时，使在途结果失效并清理旧进程。 [SI 服务启用](../../../packages/coding-agent/src/mcp/manager.ts#L243)

**数据（新增 1，修改 0）**

- 【新增】本机准备状态。按插件或服务编号跟踪操作对应的配置版本、当前阶段和失败原因，供页面展示及管理器拦截过期结果。准备状态保存在后端内存。后端中途退出后，读取已提交的安装或启用状态，用户可以重试未完成的操作。

#### MCP 客户端

**职责**　完成连接、读取工具定义和关闭。探测和会话调用共用客户端能力。

**接口（新增 0，修改 1）**

- 【修改】MCP 客户端接入本机传输。按程序和参数数组直接启动，使用现有 Pi SDK 的 `StdioTransport`，由调用方提供确定的运行环境。继续复用现有 `connect()`、`listTools()`、`close()` 的职责，HTTP 使用现有传输。探测只完成握手和工具发现。 [SI MCP 客户端](../../../packages/mcp/src/client.ts#L94) · [Pi 本机传输接入](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L100)

**数据（新增 0，修改 1）**

- 【修改】连接配置。按传输区分 HTTP 地址和授权信息、本机程序和参数。插件与自定义服务向客户端提供相同的连接配置结构。

#### 配置与工具清单

**职责**　保存正式登记和可重建的工具清单。设置文件保留配置来源和用户意图，清单文件只存工具定义及匹配所需的标识。

**接口（新增 1，修改 1）**

- 【新增】读写和移除工具清单（内部接口）。按服务编号、启动配置指纹和适用环境读取。探测中暂存的定义对查询不可见。正式发布时串行合并并发更新，再原子替换文件，以免不同服务的写入互相覆盖。启用状态最后提交。若在发布清单后中断，仍由已提交状态和配置匹配决定清单是否可见。删除本机服务时先按 §3.4 移除登记，再清理对应清单。 [Hermes 读写清单](../../../hermes/tools/mcp_schema_cache.py#L41)
- 【修改】`McpSettingsStore` 服务登记。沿用 `mcp.json`，兼容现有 HTTP 记录。本机服务增加传输和启动配置，官方插件登记标明来源，删除插件据此定位它提供的服务。 [SI 设置存储](../../../packages/coding-agent/src/mcp/settings.ts#L74)

**数据（新增 1，修改 1）**

- 【新增】`cache/mcp-tools.json`。用于本机 `stdio` MCP，每项保存服务编号、配置指纹、环境标识及工具定义。本期本机服务在登记时确定启动环境，探测和会话启动使用同一套启动环境，进程仍各归对应会话。环境标识包含运行位置以及会影响工具定义的工作目录信息，只有匹配时才复用。不同会话从实际连接发现的目录仍由该会话管理。
- 【修改】`mcp.json` 服务记录。保留稳定服务编号和启用状态，记录本机启动配置与官方来源。HTTP 凭据继续沿用凭据存储。

**构造示例**

```json
{
  "entries": [
    {
      "serverId": "d18cf2cd-eed8-4494-bc7a-ce53ed39111f",
      "configFingerprint": "sha256:0123456789abcdef",
      "environmentKey": "local/default",
      "tools": [
        {
          "name": "echo",
          "description": "返回传入的文字",
          "inputSchema": {
            "type": "object",
            "properties": { "text": { "type": "string" } },
            "required": ["text"]
          }
        }
      ]
    }
  ]
}
```

#### 官方本机插件的按需安装（已确认）

Pi 把服务名、程序和参数写进 `mcp.json`，连接时运行配置并读取工具列表。Pi p2 文档里也有用 `npx` 启动 Playwright MCP 的示例。Playwright 官方给 Codex 的外部 MCP 接入示例采用同样的命令形式。SI 采用按需注册和运行的方式。用户点击官方插件的「安装」后才开始准备依赖，保存服务登记和工具清单。 [Pi 注册源码](../../../pi/packages/coding-agent/src/extensions/mcp/cli.ts#L428) · [Pi 连接与发现](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L380) · [Pi p2 示例](../../../pi/apps/p2/docs/mcp-durable.md#L551) · [Playwright 的 Codex 配置示例](https://github.com/microsoft/playwright-mcp#getting-started)

**通用安装。** SI 检查预设中的程序和参数，按预设执行必要的依赖准备，再运行本机服务的启动命令。命令可以直接是 `npx --yes @playwright/mcp@<固定版本>` 加参数。npm 按需要获取该 MCP 包，并管理包缓存。SI 通过 `stdio` 临时握手、读取并保存工具清单，关闭探测进程后完成注册和启用。下次会话实际调用时才再次运行同一启动配置。准备、启动或读取失败时报告原因，官方卡片保持可安装。 [npm 按需执行与缓存](https://docs.npmjs.com/cli/v11/commands/npx/#description)

**浏览器预设。** 优先使用运行 SI 后端的机器上已有的 Chrome，通过 Playwright 的隔离模式启动。机器没有可用 Chrome 时，由官方预设指定对应版本的 Playwright 安装命令，准备配套 Chromium。这个准备步骤在用户主动安装时运行，按 Playwright 自己的缓存规则复用文件。安装时选定的浏览器写入实际登记的启动参数，临时探测与后续调用使用同一配置。`npx` 负责 MCP 服务包，浏览器文件的安装由 Playwright 的浏览器命令负责。浏览器实例在工具实际操作页面时启动，安装探测只做 MCP 握手和工具发现。Chrome 复用和配套 Chromium 的具体版本与命令参数需要分别实测，里程碑原定的独立 Chromium 验收照常覆盖。 [Playwright Chrome 支持](https://playwright.dev/docs/browsers#google-chrome--microsoft-edge) · [Playwright Chromium 安装](https://playwright.dev/docs/browsers#install-browsers) · [Playwright MCP 隔离配置](https://github.com/microsoft/playwright-mcp#configuration) · [里程碑验收](../README.md#第十四步独立-chromium-浏览器验证)

**接口（新增 0，修改 1）**

- 【修改】§3.2 的官方插件安装。官方预设可声明一个可选的依赖准备命令，用与启动命令相同的程序、参数形式表达。准备命令成功后，继续通用的 `stdio` 探测和注册。插件未声明准备命令时，安装直接启动 MCP，例如 npm 包本身由 `npx` 按需获取的情形。后端只按官方预设执行这一步，插件页沿用现有安装进度与失败重试。浏览器程序的选择及具体命令在选定 Playwright 版本后验证。

**数据（新增 0，修改 1）**

- 【修改】§3.2 的官方插件预填配置。目录包含固定版本的本机启动命令及适用的依赖准备命令。正式 MCP 登记和工具清单仍分别保存到 `mcp.json` 和 `cache/mcp-tools.json`。软件包与浏览器文件由 npm 和 Playwright 管理。

#### 重点验收

- **官方插件实测。** 从插件页安装「浏览器操控」，覆盖有 Chrome 和无浏览器的环境。核对用户主动安装才触发软件下载或缓存复用，工具清单写入 JSON，探测进程退出。正式 Chromium 用例在首次工具调用时启动隔离浏览器，打开本地页面并验证改动；另测下载或服务启动失败后可重试。 [DSH 实际页面验证](../../../deepseek-harness/packages/experimental/browser-use-runtime/tests/mcp-upstream.ts#L82)
- **通用本机服务受控测试。** 使用独立的 `echo` MCP 服务，覆盖一次保存后自动开始探测、完整读取分页、准备结束后退出、重启 SI 后搜索清单时不启动，以及首次调用时才创建会话进程。核对保存失败时程序未启动，配置有效但启用失败时可直接重试。覆盖保存新启动参数后自动探测、仅改名复用清单，以及空清单、读取超时、重复请求、探测中删除和清单损坏。已有测试设施用于控制 MCP 响应与进程退出。
- **HTTP 回归。** 在插件页保存新的 HTTP 配置，核对访问令牌服务自动连接、OAuth 服务需要授权时直接进入授权、授权后继续连接和工具发现。覆盖取消授权后从已保存的服务重试。复查既有 HTTP 服务的记录、凭据和启用状态在迁移后仍能使用。 [SI MCP 端到端测试](../../../web/tests/e2e/mcp.spec.ts)

### 3.3 搜索 MCP 工具并按需启动本机服务

已确认搜索、按需调用和连接内的工具定义刷新流程。实际定义在建立连接时读取，也可由支持通知的 MCP 服务发出 `notifications/tools/list_changed` 触发刷新。工具对不上是在读到实际定义后发现的情况，按当前调用结果反馈。下文的内部接口为草案。 [SI 通知监听](../../../packages/mcp/src/client.ts#L102)

例如，用户在聊天 A 让 Agent 打开本地项目。Agent 先用 `tool_search` 找到浏览器工具，下一轮才调用打开页面的工具。SI 在真正调用时为 A 启动 Playwright。之后 A 再点按钮或读页面时继续用同一进程。聊天 B 首次调用同一服务时建立自己的进程。自定义本机服务采用同一规则。 [Codex 按需取得连接](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L1537) · [Pi p2 本机服务归属](../../../pi/apps/p2/plugins/mcp/config.ts#L106)

```mermaid
sequenceDiagram
    participant Model as 模型
    participant Session as 后台会话 AgentSession
    participant Manager as MCP 管理器
    participant Cache as 已保存的本机工具清单
    participant Service as 聊天 A 的本机 MCP 进程
    Model->>Session: 调用 tool_search 搜索打开网页的工具
    Session->>Manager: 查询当前会话可用的服务工具
    Manager->>Cache: 读取已启用本机服务的匹配清单
    Manager-->>Session: 返回可搜索的定义
    Session-->>Model: 回填命中项，下一轮声明所选工具
    Model->>Session: 调用打开页面的工具
    Session->>Manager: 提交当前会话、工具和参数
    Manager->>Manager: 检查权限、服务状态与工具归属
    opt 权限通过且本会话尚无该服务连接
        Manager->>Service: 启动或等待已在启动的同一实例
        Manager->>Service: 握手并读取本次连接的工具清单
        Service-->>Manager: 返回当前实际定义
    end
    alt 服务可用且发送前校验通过
        Manager->>Service: 发送 tools/call
        Service-->>Manager: 返回工具结果
    else 无权使用、启动失败或工具已变化
        Manager->>Manager: 记录失败，更新当前会话能用的工具
    end
    Manager-->>Session: 交回本次结果或失败
    Session-->>Model: 按原工具调用编号回填结果
```

#### 后台会话 AgentSession

**职责**　按当前会话权限提供 `tool_search` 和已选中的工具。每轮请求重新组装工具定义。恢复会话时，按原会话编号读回之前选中的工具，并用当前目录核对是否可用。 [SI 工具装配](../../../packages/coding-agent/src/agent-session.ts#L234) · [SI 每轮重建工具](../../../packages/coding-agent/src/agent-session.ts#L981)

**接口（新增 0，修改 1）**

- 【修改】`AgentSession.availableTools()`（内部方法）。向 MCP 管理器提供当前后台会话的身份。搜索成功后，沿用现有机制记录选中的工具，从下一次模型请求起声明这些工具。只读、计划模式和调用期间的权限变化继续走现有判断；被拦截的调用直接返回失败。 [SI 搜索结果记录](../../../packages/coding-agent/src/agent-session.ts#L1319)
- 【沿用】`tool_search` 的查询参数、匹配逻辑和回填方式。HTTP 工具继续来自已有连接，本机工具来自匹配清单或当前会话的实际连接。两种来源可在一次搜索中同时匹配。 [SI 工具搜索](../../../packages/coding-agent/src/mcp/tool-search.ts#L175)

**数据（新增 0，修改 0）**

- 【沿用】会话编号和工具调用编号。会话编号确定使用哪个后台实例，工具调用编号用于匹配这次搜索或执行的结果。

#### MCP 管理器 McpManager

**职责**　根据服务状态选出工具定义，按会话和服务管理本机实例，把可信的工具名和参数交给现有 MCP 客户端。安装探测与会话调用各用自己的连接。

**接口（新增 0，修改 3）**

- 【沿用】§3.2 的工具清单读取。会话已有有效本机连接时，用实际清单作为该服务在此会话中的目录。否则读取已启用且匹配当前启动配置和环境的 JSON 清单。搜索只读取已就绪的清单，启动时的后台探测负责重建。HTTP 继续沿用现有待发现和已连接目录。 [SI 现有目录入口](../../../packages/coding-agent/src/mcp/manager.ts#L184)
- 【修改】`listToolsForAgent()` 和 `isCurrentTool()`（内部接口）。增加当前会话的限定。搜索命中、恢复已选工具和发送前复查都通过服务编号、配置标识和实际可用目录核对工具归属。同一服务和配置中的同名工具从缓存切换到实际目录后，仍可按新的定义校验。收到某个本机实例的 `list_changed` 通知后，SI 通过该实例的现有连接自动刷新，结果用于对应会话。同一连接的变更通知串行合并。刷新失败时保留上次成功的目录。另一个实例是否也已更新，以它自己的通知或下次连接读到的定义为准。保存服务级配置时，SI 按 §3.2 探测一次并更新共享 JSON，各会话都按新配置发现工具。若清单暂时读不到，返回可重试失败。 [SI 现有工具绑定](../../../packages/coding-agent/src/mcp/manager.ts#L310) · [SI 目录刷新](../../../packages/coding-agent/src/mcp/manager.ts#L654) · [MCP 变更通知](https://modelcontextprotocol.io/specification/2025-11-25/server/tools#list-changed-notification)
- 【修改】`callTool()`（内部接口）。先验证服务已启用、工具归属正确、当前会话允许调用。按后台会话实例和服务编号取得或启动连接，同一实例的并发首次调用共享一次启动。启动和握手有等待上限。一个调用取消时只退出自己的等待，最后一个等待调用取消且启动仍未完成时收尾临时进程。拿到实际工具定义后，再复核权限、配置和入参，校验通过才发送。工具已移除或实参与新定义不匹配时，按原调用编号返回失败，下一轮使用当前会话的新目录。 [SI 发送前二次校验](../../../packages/coding-agent/src/mcp/manager.ts#L351)
- 【沿用】§3.1 的会话释放。停止会话时关闭该实例拥有的本机 MCP 连接。停止或撤下某一服务时，先撤下该服务的工具并阻止新启动，再清理它的在途启动和连接。配置被替换时，旧进程退出后再启动该服务的新配置。连接意外退出后，后续实际调用可以重新建立连接。已发出且结果未知的工具调用按失败回填，由模型结合当前结果决定下一步。 [SI 现有连接撤下](../../../packages/coding-agent/src/mcp/manager.ts#L700)

**数据（新增 0，修改 1）**

- 【沿用】§3.1 的本机 MCP 连接归属。管理器记录对应后台会话实例、服务编号、配置标识、正在启动的连接及握手后得到的工具清单。会话释放时清理。
- 【修改】工具绑定提供本机服务的配置标识。HTTP 使用现有凭据引用。本机使用随启动配置登记保存的稳定标识，启动配置改变时换成新标识。工具绑定还包含服务编号和 MCP 原始工具名，避免显示名称相同的服务互相串用。 [SI 现有工具标识](../../../packages/coding-agent/src/mcp/tools.ts#L8)

#### 会话存储 SessionStore

**职责**　随 `tool_search` 的结果保存当前会话选择过的工具，供下一轮和会话恢复使用。此记录只需要指向工具，工具定义由当时匹配的目录提供。

**接口（新增 0，修改 1）**

- 【沿用】`listMcpToolLoads()` 和既有保存路径。继续在同一次保存里写入搜索结果及已选工具。 [SI 结果保存](../../../packages/coding-agent/src/session-store.ts#L229) · [SI 查询已选工具](../../../packages/coding-agent/src/session-store.ts#L364)
- 【修改】工具选中记录的清理。删除服务或替换启动配置时，清理对应旧标识的已选记录。停用本机服务时，已选工具随服务隐藏。某个本机会话发现工具列表不同，只改变该会话当前能用的定义，保留其他会话的已选记录。HTTP 继续沿用现有共享目录的清理行为。 [SI 现有清理范围](../../../packages/coding-agent/src/session-store.ts#L374)

**数据（新增 0，修改 1）**

- 【修改】`session_mcp_tool_loads` 的引用语义。沿用表结构和现有 `credential_ref` 列，HTTP 存原凭据引用，本机存不含凭据的配置标识。应用配置的工具定义继续保存在 JSON。 [SI 已选工具表](../../../packages/coding-agent/src/session-store.ts#L96)

**构造示例**

```typescript
const selectedTool = {
  sessionId: 'chat-a',
  serverId: 'd18cf2cd-eed8-4494-bc7a-ce53ed39111f',
  credentialRef: '404fb24a-a655-4029-a3be-b02b980c3dd9',
  remoteToolName: 'browser_navigate',
}
```

#### MCP 客户端与工具结果

**职责**　与 MCP 服务交换请求，并把工具响应交给 Coding Agent 的现有结果处理流程。

**接口（新增 0，修改 0）**

- 【沿用】§3.2 的本机客户端，负责 MCP 握手、读取定义和调用。Coding Agent 沿用现有的 MCP 工具结果转换，保存文本、合适的图片和失败状态。所有返回都经现有工具执行链路，按本次调用编号回填。 [SI 客户端](../../../packages/mcp/src/client.ts#L94) · [SI 工具结果转换](../../../packages/coding-agent/src/mcp/tools.ts#L19)

**数据（新增 0，修改 0）**

- 【沿用】MCP 工具响应与 Agent 工具结果。浏览器工具返回的网页信息和自定义 MCP 工具的返回值按同一规则处理。

#### 重点验收

- **搜索和恢复。** 单独执行 `tool_search` 时没有本机进程，命中项从下一轮开始可调用。准备清单损坏或缺失、配置已变更、会话只读或进入计划模式时，核对工具是否按当前状态提供。
- **会话隔离。** 使用普通本机 MCP 确认同一会话的并发首次调用只启动一次，A 与 B 使用不同进程。用真实 Chromium 确认切回仍活动的 A 可以接着点刚打开的页面，B 的标签页和登录状态独立。回收 A 再恢复时，从历史恢复会话，首次再用浏览器时获得新状态。
- **变化和失败。** 服务在握手后撤下工具或改变参数时，实际请求未发送，模型收到对应调用的失败，下一轮使用更新后的定义。确认单个调用取消、启动超时、服务停用或删除、连接意外退出及结果未知时的行为。现有测试继续覆盖下一轮可用、发送前权限变化、调用编号匹配和 HTTP 恢复。 [SI 会话测试](../../../packages/coding-agent/test/agent-session.test.ts#L362) · [SI HTTP 端到端测试](../../../web/tests/e2e/mcp.spec.ts#L7)

### 3.4 停用 MCP 服务与删除插件

已确认官方插件和自定义 MCP 共用停用与重新启用流程。对本机服务，SI 先让对应工具停止接受新调用，再关闭它在各个会话中的进程。停用保留配置供以后重新启用，官方插件仍在「已安装」中。删除流程的修订草案以登记移除为准，撤下工具后由后端关闭旧进程，并清理清单和已选工具引用。Codex 本地卸载先移除缓存及配置，再通知会话刷新运行时。HTTP 服务沿用现有停用与删除流程。 [Codex 本地卸载](../../../codex/codex-rs/core-plugins/src/manager.rs#L2686) · [Codex 会话后台刷新](../../../codex/codex-rs/core/src/session/mcp_prewarm.rs#L20) · [Pi 停用时撤下工具](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L736) · [SI HTTP 停用与删除](../../../packages/coding-agent/src/mcp/manager.ts#L265)

```mermaid
sequenceDiagram
    actor User as 用户
    participant Page as 插件页
    participant API as WebServer
    participant Manager as MCP 管理器
    participant Store as 设置与工具记录
    participant Runtime as 对应的本机进程
    User->>Page: 停用或删除插件或自定义服务
    Page->>API: 提交操作和对应编号
    API->>Manager: 找出该操作涉及的服务
    Manager->>Store: 保存停用状态或移除服务登记
    alt 设置写入失败
        Manager-->>API: 返回操作失败
        API-->>Page: 显示失败原因
    else 设置已提交
        Manager->>Manager: 撤下工具，使旧调用绑定失效
        alt 删除
            Manager-->>API: 返回已删除
            API-->>Page: 从左侧移除该项
        else 停用
            Manager-->>API: 返回已停用
            API-->>Page: 更新启用开关
        end
        par 进程收尾
            Manager->>Runtime: 取消在途启动，关闭对应连接和进程
            opt 退出尚未确认
                Manager->>Manager: 保留旧进程归属，继续收尾
            end
        and 清理已删除服务的记录
            opt 删除
                Manager->>Store: 按原服务编号清理工具清单和已选引用
            end
        end
    end
```

#### 插件页与 WebServer

**职责**　官方插件详情和自定义服务详情都提供启用开关与删除操作。关闭后开关滑到左侧，用户可以从同一详情重新打开。官方插件的操作只影响它登记的服务。

**接口（新增 0，修改 1）**

- 【沿用】§3.2 的官方插件删除入口。提交插件编号。即使某个自定义服务填了同样的启动命令，它仍由自己的服务编号管理。
- 【修改】服务启停及自定义服务删除入口。本期官方插件已有一个归属明确的 MCP 服务登记。官方和自定义服务的开关都用对应服务编号提交，调用现有服务启停入口。重新启用复用 §3.2 的本机清单准备，在成功后恢复工具可见性。删除登记提交后从左侧移除对应项，官方插件恢复「安装」操作。登记写入失败时保留原状态并显示失败原因。 [SI 现有服务启停路由](../../../packages/server/src/webserver/mcp.ts#L54) · [SI 现有删除界面](../../../web/src/components/McpSettings.tsx#L363)

**数据（新增 0，修改 0）**

- 【沿用】§3.2 的插件编号、服务编号、安装与启用状态及设置状态通知。页面重新查询服务端状态，多个页面看到同一结果。

#### MCP 管理器 McpManager

**职责**　使目标服务失效并关闭它在各会话中的实例。会话回收关闭某个会话拥有的资源，服务停用或删除沿用同一关闭方式，目标覆盖该服务所属的多个会话。

**接口（新增 0，修改 1）**

- 【沿用】§3.2 的服务启停。先保存停用状态，再撤下该服务的可发现工具并使旧调用绑定失效。正在等待启动或发送的调用按原编号回填失败。已经发送的调用能收到结果时正常回填，连接收尾导致结果无法确认时回填「结果未知」。同一服务的重复请求共用同一次进程收尾。停用过程中收到删除请求时，直接移除登记，并复用正在进行的关闭。清理完成后才能重新启用同一登记。 [SI 撤下连接和旧调用](../../../packages/coding-agent/src/mcp/manager.ts#L700) · [SI 发送前检查](../../../packages/coding-agent/src/mcp/manager.ts#L351)
- 【修改】`McpManager.removeServer()`（内部方法）。移除本机服务登记并立即撤下它的工具，使旧绑定和未完成的探测无法恢复工具。按原服务编号清理工具清单和已选引用。后端关闭原登记的临时及会话进程，复用已发起的关闭，等待超时后继续跟踪进程直至退出确认。清理异常写入后端日志。现有 HTTP 删除沿用原有凭据和连接收尾。 [SI 现有删除流程](../../../packages/coding-agent/src/mcp/manager.ts#L286) · [Pi 标准输入输出进程关闭](../../../pi/packages/mcp/src/transports/stdio.ts#L156)

**数据（新增 0，修改 1）**

- 【修改】停用状态和登记移除写入 `mcp.json`。未退出的进程按原服务编号由后台持有。重新安装使用新的服务编号，旧的收尾仍按原编号执行。重启后以当前登记过滤并清理已删除服务留下的工具清单和已选引用。

#### 本机客户端与持久记录

**职责**　本机客户端关闭需要收尾的传输和进程。工具清单和会话存储按服务编号清理对应记录。

**接口（新增 0，修改 0）**

- 【沿用】§3.1 的关闭方式。通过 Pi 的 `StdioTransport` 正常关闭标准输入，等待退出，必要时终止该进程及其子进程。关闭范围根据 SI 启动时记录的归属确定。 [Pi 关闭本机进程](../../../pi/packages/mcp/src/transports/stdio.ts#L156)
- 【沿用】§3.2 的清单移除及 §3.3 的已选记录清理。删除清理按同一服务登记生效，多次清理同一记录得到同一结果。停止某个会话时只清理它的运行资源，已保存的聊天和工具结果随会话历史保留。

**数据（新增 0，修改 0）**

- 【沿用】`mcp.json`、`cache/mcp-tools.json` 和现有 `session_mcp_tool_loads`。停用保留这些配置和清单，按当前停用状态隐藏工具。删除移除目标服务的数据。

#### 重点验收

- **停用与重新启用。** 分别覆盖官方「浏览器操控」和自定义本机服务。在 A 和 B 调用同一登记的服务后停用，两个会话的对应实例都退出。官方插件仍在「已安装」中，详情开关滑到左侧。重新打开开关后，SI 使用原登记恢复工具可见性，下一次实际调用启动新的会话进程。
- **删除与后台收尾。** 删除「浏览器操控」后，核对安装状态和可用工具立即撤下，浏览器进程和工具记录随后清理。保留用户自行登记的同配置服务和原聊天结果。覆盖删除时的探测、已发出的调用、重复删除和延迟退出。现有 HTTP 测试继续覆盖停用与删除后的恢复行为。 [SI 现有停用与删除测试](../../../packages/coding-agent/test/mcp-manager.test.ts#L157)

## 验收案例参考核对

核对本地 Codex `af7194230`、Pi `db7971285` 的源码及测试。下表记录参考行为、SI 的选择和本轮修订。 [51 条验收案例](feature14-独立Chromium浏览器验证验收标准.md)

| 案例 | 对照结果 |
| --- | --- |
| 01–05 | Codex 由用户安装插件并刷新 MCP。SI 的安装还负责准备浏览器并读取清单，这是已确认的一键就绪条件。案例 05 使用原「安装」按钮。 [Codex 安装](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L1600) · [Playwright 浏览器准备](https://playwright.dev/docs/browsers#install-browsers) |
| 06–09 | Pi 校验启动配置并按页读取工具。SI 将首次启用合并到保存，案例 08 用原启用开关。案例 09 核对仅改名称时复用连接，改变启动参数才为新配置读清单。 [Pi 注册](../../../pi/packages/coding-agent/src/extensions/mcp/cli.ts#L428) · [Pi 工具分页](../../../pi/packages/mcp/src/client.ts#L297) · [Codex 复用未变更连接的测试](../../../codex/codex-rs/codex-mcp/src/connection_manager_tests.rs#L6544) |
| 10–12 | 用例验证 SI 的入口迁移和保存后的动作。HTTP 权限与 OAuth 接续由 Feature 5 的既有流程和测试覆盖。 [SI 授权验收](../feature5/feature5-MCP客户端验收标准.md#case-15) |
| 13–15 | Codex 只在符合条件且有有效缓存时延迟启动。SI 使用 Hermes 的持久化清单，并保留已确认的安装探测和启动恢复策略。案例 15 恢复耗尽后持久停用是 SI 的选择，Pi 在连接失败时保留 `failed` 运行状态。 [Codex 延迟启动](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L773) · [Hermes 缓存](../../../hermes/tools/mcp_schema_cache.py#L18) · [Pi 启动失败](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L410) |
| 16–19 | Pi 共用同一启动并在连接时读取定义。运行中收到通知时按该连接刷新。案例 18 复用 SI 现有的串行合并方式，沿用 Pi 和 Codex 的刷新失败时保留上次成功目录。 [Pi 连接](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L241) · [Pi 通知和发现](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L380) · [Codex 通知合并](../../../codex/codex-rs/codex-mcp/src/client_tool_catalog.rs#L179) · [SI 刷新](../../../packages/coding-agent/src/mcp/manager.ts#L654) |
| 20–25 | Codex 调用前核对目标，Pi 避免重发可能执行过的工具请求。SI 沿用自己的会话授权、调用结果回填、Code Mode 和子 Agent 归属。最后一个等待者退出时清理未完成的本机启动，是 SI 按需连接的生命周期约定。 [Codex 目标检查](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L1525) · [Pi 请求重试边界](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L278) |
| 26–32 | Pi p2 的本机服务默认按会话区分，其 Playwright 示例则显式启用共享。SI 按已确认要求隔离标签页和登录状态，由会话统一关闭浏览器。案例 30–32 以 5 分钟为空闲回收的触发点，延迟退出由后台跟踪，仍在查看的会话自动恢复。 [Pi p2 本机默认归属](../../../pi/apps/p2/plugins/mcp/config.ts#L106) · [Pi p2 浏览器示例](../../../pi/apps/p2/docs/mcp-durable.md#L551) · [Pi p2 等旧进程退出](../../../pi/packages/chord/src/node/workers/workers.ts#L481) · [Pi p2 独立关闭](../../../pi/apps/p2/plugins/mcp/instances.ts#L133) |
| 33–35 | 沿用 Pi p2 的进程交接顺序。原定时轮次的待提交、防重及已保存的待发消息由 SI 既有记录处理。 [Pi p2 回收与启动](../../../pi/packages/chord/src/node/workers/workers.ts#L760) · [SI 原轮次恢复](../feature7/feature7-定时任务验收标准.md#case-20) |
| 36–41 | 停用参考 Pi 的保存状态、撤下工具和关闭连接。删除参考 Codex 的移除登记和运行时刷新。案例 41 通过锁定版本的独立本机 MCP 验证通用链路。 [Pi 停用](../../../pi/packages/coding-agent/src/extensions/mcp/index.ts#L736) · [Codex 卸载](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L2103) · [Codex 自定义 MCP 删除](../../../codex/codex-rs/cli/src/mcp_cmd.rs#L503) |
| 42 | SI 里程碑要求真实模型修复并复验页面。浏览器以 DSH 的真实上游 MCP 与独立 Chromium 验证作参考。 [里程碑目标](../README.md#第十四步独立-chromium-浏览器验证) · [DSH 真实浏览器测试](../../../deepseek-harness/packages/experimental/browser-use-runtime/tests/mcp-upstream.ts#L1) |
| 43–46 | Codex 将安装与授权分别处理，Pi p2 将启用与运行状态分别管理。SI 首次安装等到授权和工具发现成功才提交，失败分支验证取消、晚到回调及工具发现失败。 [Codex 安装后授权](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L1627) · [Pi p2 启用配置](../../../pi/apps/p2/plugins/mcp/config.ts#L100) |
| 47 | 将厂商文档确认适用的官方 HTTP 服务加入目录，从相同入口逐项验收真实授权、工具发现与只读调用。 [官方 HTTP 应用目录](#官方-http-应用目录) |
| 48–51 | 验证主导航与插件侧栏、三个页面、真实应用图标，以及安装前的能力介绍和安装后的实际工具。 [页面交互设计](#插件页面与侧栏) |
