# 第三方应用连接技术设计

状态为待整体批准。设计基线为 SI `main` 的 `741f952`。

## 1. 总结

用户在「设置 → 配置 → Composio」填写并保存自己的 Composio 项目密钥，然后从「插件 → 第三方应用连接」打开相应应用的详情，再点「连接」。保存只写入本机，SI 在实际连接或使用时采用该密钥。已有有效授权时直接连接。首次连接时，通过 Composio 的授权页完成服务商登录或填写应用密钥。后端确认连接可用后，按钮切换为开启的应用开关。停用保留授权。「断开账号」解除该应用连接，并按服务商支持的方式处理撤权。

SI 内置应用入口和 Composio 接入逻辑。每个已启用的应用有一份自己的 Composio Session 和一条由 SI 管理的 MCP 连接。应用开关控制对应的连接和工具。所有应用共用同一个项目密钥和 SI 的 `McpManager`，由后端内部登记各应用的连接。

首期范围为十一项应用，包括 Gmail、Slack、Discord、LinkedIn、ElevenLabs、Google Photos、YouTube、Google Sheets、Google Drive、Google Calendar 和 Reddit。X（Twitter）列入后续计划。每个 SI 本机配置为每个应用绑定一个已授权账号。已启用应用的工具沿用 SI 现有 MCP 的权限和使用场景，实际动作由账号权限和服务商规则决定。Gmail 的真实验收包含读信和发信，其余应用各验证一次真实授权和调用。

## 2. 系统变化

**当前**　「插件」页通过目录管理包插件。后端的 `PluginManager` 根据包的清单登记组件，现有 MCP 组件通常归一个插件所有。聊天通过 `McpManager` 发现和调用工具。 [插件目录](../../../web/src/pages/PluginsPage.tsx#L341) · [插件组件登记](../../../packages/coding-agent/src/plugins/manager.ts#L362) · [MCP 调用](../../../packages/coding-agent/src/mcp/manager.ts#L505)

**完成后**　设置侧栏的「网页工具」（Web Tools）更名为「配置」（Configuration）。网页搜索、网页获取及其服务商继续在此页管理，并新增 Composio 供应商入口。「插件」页有两个入口。OpenAI 等包插件沿用目录和包管理。第三方应用按 SI 内置清单展示图标和名称。未连接的应用显示加号，点击一行进入详情。已有账号的应用可从列表启停，开关和详情共享服务端状态。详情沿用官方插件布局，提供连接、启停、换账号和断开。两类能力都通过已有的 MCP 工具发现与执行机制使用。 [设置页现有分组](../../../web/src/components/SettingsDialog.tsx#L275)

**首期工具包**　Gmail `gmail`、Slack `slack`、Discord `discord`、LinkedIn `linkedin`、Google Photos `googlephotos`、YouTube `youtube`、Sheets `googlesheets`、Drive `googledrive`、Calendar `googlecalendar` 和 Reddit `reddit` 使用托管 OAuth。ElevenLabs `elevenlabs` 使用应用自己的 API Key。Discord 卡片命名为「Discord」，用户使用个人账号登录并授权。 [Discord 工具包](https://docs.composio.dev/toolkits/discord) · [ElevenLabs 工具包](https://docs.composio.dev/toolkits/elevenlabs)

**SDK 提供的能力**　SI 用项目密钥调用 SDK。SDK 可读取应用目录、配置授权方式，并生成连接链接，让用户把账号授权给 Composio。SI 拿到已连接账号的 ID 后，指定应用及账号创建 Session。Composio 回传 MCP 地址和认证头，SI 由此取得工具清单并发送调用，Composio 使用已绑定的账号向服务商执行。 [Composio 连接账号](https://docs.composio.dev/docs/auth-configuration/connected-accounts) · [Session MCP](https://docs.composio.dev/docs/sessions-via-mcp)

## 3. 系统设计

### 3.1 连接并启用应用

以 Gmail 为例。用户在应用详情点「连接」后，SI 检查应用授权，并沿 §3.2 建立 Gmail 的 MCP 连接。连接就绪后，页面将「连接」按钮切换为开启的应用开关。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Web as 设置与第三方应用页
    participant SI as 应用连接管理
    participant Vendor as Composio 与 Google
    User->>Web: 点击连接 Gmail
    Web->>SI: 请求连接 Gmail
    opt 需要配置项目密钥
        SI-->>Web: 提示前往配置页的 Composio 入口
        User->>Web: 在设置的配置页填写 Composio 项目密钥
        Web->>SI: 提交密钥
        SI->>SI: 保存项目密钥到本机
        SI-->>Web: 返回保存结果
        User->>Web: 继续连接 Gmail
        Web->>SI: 请求连接 Gmail
    end
    SI->>Vendor: 检查该用户和授权配置的 Gmail 账号
    alt 授权查询失败
        Vendor-->>SI: 返回失败
        SI-->>Web: 显示连接失败，保留连接按钮
    else 已绑定账号的授权有效
        Vendor-->>SI: 返回可用账号
    else 需要授权
        SI->>Vendor: 申请本次授权链接
        SI-->>Web: 返回授权链接与尝试编号
        User->>Vendor: 在服务商授权页完成连接
        SI->>Vendor: 核对本次账号归属和授权状态
        Vendor-->>SI: 返回授权状态
    end
    opt 授权查询成功
        alt 授权有效且连接尝试仍有效
            SI->>SI: 准备新账号的 MCP，换号期间保留原账号和开关
            alt 应用 MCP 已连接且工具可用
                SI->>SI: 换号时提交新绑定并切换工具入口
                SI-->>Web: 返回连接成功，应用开关切为开启
            else 取消或准备失败
                SI-->>Web: 返回当前绑定和开关状态
            end
        else 授权取消或未完成
            SI-->>Web: 恢复连接按钮
        end
    end
```

#### 设置与第三方应用页【修改】

**职责**　「配置」页沿用已有供应商卡片的编辑交互。在网页工具供应商之外单列 Composio，展开后提供「项目 API Key」密码输入。保存成功后清空输入框，卡片显示「已配置」，表示本机已保存密钥。缺少密钥时，可从应用连接提示直接打开配置页的 Composio 入口。「插件」页增加「第三方应用连接」分组，列表项打开详情，已有账号的应用可在列表启停。若重新启用需要授权，详情承接本次授权。详情依次展示「等待授权」和「正在准备工具」。SI 回到前台并检测到授权页疑似关闭时，立即请求核对授权。弹窗被拦截时可手动打开授权页。服务端保存启用状态后，原按钮切换为开启的应用开关。断开期间，网页刷新后仍跟进撤权进度，失败后才显示重试。授权期间返回列表时会保留这次尝试，重新进入详情可查看当前进度或取消。

**接口（新增 2 组）**

- 【新增】项目密钥设置 `/api/settings/composio`。Composio 卡片通过此接口独立读取本机配置状态并保存用户输入的密钥。保存只执行本地写入，Composio 不可达时仍可保存。网页搜索和网页获取沿用现有配置接口及各自的供应商选项。账号授权与 Session 可用性由实际操作回报。
- 【新增】第三方应用状态与连接 `/api/app-connections`。读取应用及连接状态，发起或取消某次授权。网页可以按尝试编号上报疑似关闭。列表可读取尝试编号、进度和截止时间，授权链接仅在发起响应中返回。

**数据（新增 1 项）**　应用连接视图包含应用 ID、启用状态和连接结果。详情按服务端结果显示「连接」按钮、按钮加载或应用开关。首次连接失败时在详情显示「连接失败」，可继续使用原有「连接」按钮。停用的已授权应用显示关闭的开关，可直接重新启用。已启用应用在现有工具结果中显示「工具调用失败」，保留开关和账号绑定。

换账号期间，列表继续显示原账号的开关值，详情显示换号进度。提交前收到取消，服务端保留原账号和开关。若换号已经提交，取消回执显示「账号切换已完成」。

#### 应用连接管理与凭据【新增】

**职责**　`coding-agent` 持有 SI 内置的应用清单与启停状态，使用 `@composio/core` 管理项目和账号。清单为每个应用指定 Composio 工具包和授权方式。应用接口只接受这个清单中的 ID。密钥由 `credentials` 复用私有凭据文件的锁与原子写保存，供服务端使用。每个本机配置生成稳定的 SI 用户 ID。

**接口（新增 2 项）**

- 【新增】保存项目密钥。本地原子写入新密钥和版本后返回成功，保留应用开关与账号绑定。密钥变更使旧授权尝试和旧 MCP 认证头失效。后续实际连接、发现或调用时使用新密钥恢复对应应用。只有确认原账号属于当前项目且授权有效，才能复用其绑定。远端会话清理按各自所属项目处理。
- 【新增】确认或建立账号连接。SI 复用或创建应用所需的授权配置，再按 SI 用户、工具包和授权配置查询账号。优先复用已绑定且处于 `ACTIVE` 的账号，无绑定时只自动复用唯一匹配账号。新连接使用 `connectedAccounts.link()`。OAuth 应用由用户在服务商页面授权。ElevenLabs 通过 Composio 托管表单收集 ElevenLabs 自己的 API Key，SI 保存连接账号 ID。后端在有效期内核对本次账号 ID 和授权状态。取消、凭据更换或新的连接尝试都会使旧结果失效。首次连接在授权完成后保存账号绑定并请求启用。对应的 MCP 确认可用后才向页面返回启用成功。这一步失败时保留有效授权，下一次点击「连接」可以复用。 [Composio 托管授权页](https://docs.composio.dev/docs/tools-direct/authenticating-tools#hosted-authentication-connect-link) · [API Key 授权配置](https://docs.composio.dev/docs/authentication/programmatic-auth-configs#other-auth-types)
- 【修改】首次启用、重新启用与换号共用同一流程。SI 先为目标账号建立临时 Session，单独验证 MCP 连接与工具清单。换号准备期间聊天仍可使用已启用的原账号。验证通过后按尝试编号和启停版本核对当前连接，在一次写入中保存绑定、Session 和启用状态，再发布已准备好的工具目录。原会话等已发出的调用结束后清理。取消、准备失败或重启留下的临时 Session 进入清理。重新启用时如清理失败，服务端保留清理失败状态供重试。

**数据（新增 3 项）**

- 本机项目凭据保存项目密钥及其版本，稳定的 SI 用户 ID 随本机配置保留。
- 每个应用保存独立的账号绑定、启停设置和启停版本。恢复请求在写入 Session 和接入 MCP 前核对版本。上一轮启用的请求迟到时，SI 只回收它本次新建且未被当前连接采用的 Session。
- 授权尝试在服务端持有短期编号、密钥版本和待确认账号 ID。托管链接生成后等待最多 120 秒。浏览器跨站隔离也可能产生疑似关闭信号。该信号只唤醒原有核对流程，截止时间保持原值。已核实授权的尝试进入工具准备，截止时间随即清除。手动取消或超时后，迟到的授权无法开启工具或在重试时自动复用。 [Composio 授权等待](https://docs.composio.dev/docs/authentication/manually-authenticating) · [浏览器窗口隔离](https://developer.mozilla.org/en-US/docs/Web/HTTP/Reference/Headers/Cross-Origin-Opener-Policy)

### 3.2 启动应用 MCP 并使用工具

收到某个已授权应用的启用请求后，SI 为它创建或恢复 Composio Session，取得 MCP 地址和认证头。工具可用后完成该应用的启用。后续由现有 MCP 规则决定工具的发现和调用。

受管 MCP 的当前入口返回 HTTP 404 后，SI 撤下旧工具。下一次发现或独立调用会重新确认账号和 Session，确认远端 Session 已消失时建立替代 Session。原工具调用按原调用编号回填失败，恢复过程不重发该调用。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Apps as Composio 应用连接
    participant MCP as MCP 管理 McpManager
    participant Vendor as Composio Session MCP
    participant Chat as 使用 MCP 的 Agent 会话
    Apps->>Apps: 核对该应用的账号绑定和启用请求
    alt 有对应同一账号的有效 Session
        Apps->>Vendor: 恢复已有 Session
    else 首次启用或此前会话已关闭
        Apps->>Vendor: 为该应用和绑定账号创建 Session
    end
    Vendor-->>Apps: 返回会话编号及 MCP 连接参数
    Apps->>MCP: 经内部入口登记该应用的连接
    MCP->>Vendor: 建立或复用连接，主动读取工具
    alt 连接与工具检查通过
        MCP-->>Apps: 该应用工具目录可用
        User->>Chat: 发起任务或配置定时任务
        Chat->>MCP: 按现有规则发现工具并提交动作参数
        alt MCP 权限与应用绑定有效
            MCP->>MCP: 发出请求前复核工具身份与应用状态
            MCP->>Vendor: 用工具所属应用的账号执行动作
            Vendor-->>MCP: 返回执行结果或失败
            MCP-->>Chat: 按原调用编号回填
            Chat-->>User: 显示实际结果
        else 当前权限或应用状态不满足
            MCP-->>Chat: 按现有规则隐藏或拒绝工具调用
        end
    else 创建、更新或发现失败
        MCP-->>Apps: 保留开关和绑定，当前操作返回失败
    end
```

#### Composio 应用连接【新增】

**职责**　同一个本机配置和 Composio 项目下，每个启用的应用有一份活跃 Session。创建时使用 `mcp: true` 与 `SessionPreset.DIRECT_TOOLS`，指定一个工具包及其账号。SI 的 `tool_search` 按请求发现应用工具。Composio 的通用连接管理、代理、沙盒及即时工具保持关闭。应用之间分别恢复、更新和关闭连接。进程退出时释放本地客户端，保留仍启用应用的会话编号，重启时按应用恢复。旧会话已确认消失后可按当前绑定重建。 [Composio 会话生命周期](https://docs.composio.dev/docs/sessions/create-and-reuse) · [Session MCP](https://docs.composio.dev/docs/sessions-via-mcp)

**接口（新增 1 项）**

- 【新增】同步应用会话。由 Composio 模块按应用串行处理。密钥换代后，下一次需要使用该应用时用新密钥核对绑定并取得认证头。确认同项目、同账号且 Session 仍有效时可以复用。同步失败按当前操作返回失败。换邮箱或其他应用账号时，先撤下该应用旧工具，再以新账号创建 Session，旧引用通过工具发现更新。已发至旧 Session 的调用始终指向原账号。云端请求在普通 MCP 设置的处理队列之外完成，返回后核对应用和密钥版本，再登记连接并刷新目录。

**数据（新增 1 项）**　按应用保存 Composio Session ID、项目关联、账号绑定版本和清理状态。MCP 地址及认证头留在后端内存。以下为 Gmail 的会话配置示例。

```ts
{
  mcp: true,
  sessionPreset: SessionPreset.DIRECT_TOOLS,
  toolkits: ['gmail'],
  preload: { tools: 'all' },
  authConfigs: { gmail: 'ac_si_gmail_managed' },
  connectedAccounts: { gmail: ['ca_example_gmail'] },
  proxyExecute: { enable: false },
  instant: false,
}
```

#### MCP 管理与传输【修改】

**职责**　Composio 模块把每个应用的地址、认证头和连接身份交给 `McpManager` 的内部注册入口。`McpManager` 像管理其他 HTTP 服务一样管理各内部运行项的建连、工具目录和调用。普通 MCP 设置刷新时保留这些运行项，通用 MCP 查询和修改接口将其排除。SI 仅向经过校验的 Composio HTTPS 地址发送 SDK 返回的认证头，沿用精确地址匹配和禁止重定向的约束。

**接口（修改 2 项）**

- 【修改】MCP 服务同步及工具刷新。每个内部运行项有一个应用标识，Composio Session 限定为该应用的工具包。`tools/list` 的结果归属于该应用，发布前核对连接和账号绑定版本。应用停用时撤下该组工具，发出请求前复核当前绑定、应用状态和账号身份。启动时先登记可信的本地身份，再清理会话库中的工具引用。 [Composio 工具包限定](https://docs.composio.dev/docs/sessions/tool-access) · [SI 工具引用清理](../../../packages/server/src/webserver/index.ts#L360)
- 【修改】MCP 客户端建连。支持服务端传入 `session.mcp.headers`，复用 Streamable HTTP 的握手、`tools/list` 和 `tools/call`。Composio 该入口走 POST。Pi 传输已能处理 GET 返回 405，关闭客户端的协议请求按尽力处理。SI 主动刷新工具目录，云端 Session 单独使用 SDK 删除。 [Composio MCP 传输](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions#session-tool-execution) · [Pi 处理 GET 405](../../../pi/packages/mcp/src/transports/streamable-http.ts#L519)

**数据（沿用）**　聊天保存服务 ID、凭据引用和工具名。每个应用有稳定的内部服务 ID。换账号重建时只更新该应用的凭据引用，旧工具按现有发现流程重新加载。

#### Agent 会话 `AgentSession`【沿用】

内部运行项的工具走普通 MCP 的规则。普通权限下，聊天、定时任务和目标自动续跑可调用符合当前规则的 MCP 工具，包含服务商授权的写操作。Code Mode 走现有权限检查。子 Agent 只能使用父会话已加载且在其允许范围内的绑定。只读和计划模式按现有规则屏蔽外部 MCP。参数校验、中止及结果回填沿用现有执行链路。 [会话工具权限](../../../packages/coding-agent/src/agent-session.ts#L317) · [定时任务入口](../../../packages/server/src/webserver/index.ts#L427) · [Code Mode](../../../packages/coding-agent/src/agent-session.ts#L1855) · [委派](../../../packages/coding-agent/src/agent-session.ts#L2313)

### 3.3 停用应用或断开账号

用户操作 Gmail 开关或选择断开账号，SI 立即收回 Gmail 工具并退出对应 Session。其他应用继续使用自己的连接。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Apps as Composio 应用连接
    participant MCP as MCP 管理 McpManager
    participant Vendor as Composio
    User->>Apps: 停用 Gmail 或断开账号
    Apps->>Apps: 提交停用并作废未完成的授权尝试
    Apps->>MCP: 撤下 Gmail 工具并使旧绑定失效
    Apps->>MCP: 关闭 Gmail 的 MCP 客户端
    Apps->>Vendor: 删除 Gmail 的云端 Session
    opt 用户选择断开账号
        Apps->>Vendor: 解除所选 Gmail 账号连接
        Vendor-->>Apps: 返回断开结果
    end
    Apps-->>User: 更新应用状态
```

#### Composio 应用连接【新增】

**接口（新增 2 项，沿用 §3.2 同步应用会话）**

- 【新增】应用启停。停用先撤下该应用的本地工具，关闭该客户端，再删除对应的远端 Session。删除失败时记录该应用待清理的编号，供重试。重新开启时先明确旧会话的清理结果，再检查账号授权并创建新的连接。启用失败在应用详情提示，保持原开关状态。
- 【新增】断开账号。先停用工具，再用保存的 `connectedAccountId` 处理这条绑定。OAuth 按服务商支持的方式请求撤权，页面据实显示结果。ElevenLabs 解除 Composio 的凭据关联，密钥本身由 ElevenLabs 管理。远端确认后清除本地绑定。失败时保留待处理状态供重试，期间保持本地停用并阻止复用待断开绑定。Google 上游撤权可能影响同一 OAuth 项目中的其他连接，断开 Google 应用后重新核对相关账号状态。 [Composio 已连接账号](https://docs.composio.dev/docs/auth-configuration/connected-accounts) · [Google 撤销授权](https://developers.google.com/identity/protocols/oauth2/web-server#tokenrevoke)

**数据（沿用）**　停用保留账号授权。删除 Session 结束工具会话。已发给上游的动作仍可能完成，沿用 SI 的中止与结果未知处理。发信后若回执丢失，先查发件箱核实，避免再次发送。旧版本的后台更新无法重新发布已停用的工具。

## 4. 技术决策

### 【功能决策｜设置与应用】在「配置」页填写 Composio 项目密钥

已确认。复用原「网页工具」页作为「配置」页，在页内提供 Composio 供应商入口。用户在这里直接保存项目密钥，在「插件」页单独连接应用账号。首次连接和后续工具调用在各自入口反馈失败，沿用应用原有按钮和工具结果。OpenBot 同样将项目凭据和应用账号分开，并在实际请求时发现密钥问题。 [SI 供应商卡片](../../../web/src/components/SettingsDialog.tsx#L296) · [OpenBot 项目密钥处理](../../../OpenBot/docs/plugins/composio.md#the-key)

### 【功能决策｜应用与 MCP】每个启用的应用有一份 Session

已确认。每个已授权应用按自己的开关启动或关闭一份 Session MCP。停用保留账号，断开才解除授权关联。应用工具归属直接对应内部运行项，和 SI 当前按服务保存工具引用的方式一致。每份 Session 按各自工具包加载目录。代价是同时启用多个应用时，后台会维护多个远端 Session 和本地客户端。 [SI 工具身份](../../../packages/coding-agent/src/mcp/manager.ts#L458) · [Pi 连接管理](../../../pi/apps/p2/plugins/mcp/instances.ts#L75) · [Composio Session MCP](https://docs.composio.dev/docs/sessions-via-mcp)

### 【功能决策｜应用与 MCP】沿用 SI 现有 MCP 权限

已确认。SI 按工具包控制启停，每个应用的调用范围由 SI 已有 MCP 权限和该应用凭据决定。工具全量提供，普通权限的定时任务、Code Mode 或子 Agent 按各自现有规则使用。Gmail 保留指定邮箱读信和发信的真实验收。 [Gmail 工具目录](https://docs.composio.dev/toolkits/gmail) · [Composio 授权范围](https://docs.composio.dev/docs/authentication/controlling-scopes)

### 【工程决策｜Composio 与 MCP】内部注册，按应用识别工具归属

已确认。Composio 负责授权和云端 Session，把对应的地址、认证头和连接身份交给 SI 内部注册入口。`McpManager` 负责本地 MCP 生命周期和工具调用。更换某应用的账号时重建这份 Session，更新身份后重新发现该应用的工具。DSH 的动态注册和 Pi 的按需启停用于实现参考。 [DSH 动态注册](../../../deepseek-harness/packages/mcp/mcp-manager/src/index.ts#L233) · [Pi 按需启停](../../../pi/apps/p2/plugins/mcp/instances.ts#L75)

OpenBot 的部署可复用一个 Composio 项目密钥。启用应用时，它为每个应用写一条 `mcp_servers` 记录，以 `composio://<slug>` 标识该应用，再通过各自的账号绑定执行业务动作。SI 对齐这种按应用管理的粒度，使用 Composio Session MCP 返回的 HTTPS 地址作为实际传输端点。 [OpenBot 应用登记](../../../OpenBot/docs/plugins/composio.md#2-enable-the-app)

### 【功能决策｜首期范围】X 纳入后续计划

已确认。X 需要自定义开发者应用和授权配置，单列为后续接入项。首期的内置入口和验收清单覆盖其余十一项应用。 [Composio X 授权要求](https://docs.composio.dev/toolkits/twitter)

## 5. 风险与边界

### 5.1 工具出现在目录中，执行仍可能被 Google 拒绝

- **案例**　Composio 的默认 Gmail 授权可能覆盖完整邮箱，包含读取、撰写、发送和永久删除。Google 同意页的粒度由授权配置及服务商决定。目录中有些动作还需要特定授权方式、Workspace 管理权限或账号条件。
- **处理**　工具可见性以 Composio 返回的目录为准，执行权限以服务商实际授权为准。调用失败统一通过现有工具结果告知用户，保留应用开关和账号绑定。供应商的原始错误用于脱敏诊断。用实际工具列表与读取、发送结果验证此链路。 [Composio Gmail](https://docs.composio.dev/toolkits/gmail) · [控制 OAuth 权限](https://docs.composio.dev/docs/authentication/controlling-scopes) · [Google 授权范围](https://developers.google.com/workspace/gmail/api/auth/scopes)

### 5.2 项目密钥与邮件结果涉及不同的信任边界

- **案例**　MCP 认证头含项目密钥。SI 的 Bash 默认继承服务环境，同一系统用户运行的工具也可尝试读取本机文件。邮件工具入参和结果经过 Composio，其默认执行日志最多保留一年。
- **处理**　由服务端通过私有凭据文件读取密钥，避免全局环境变量继承。页面只读取配置状态，普通日志和聊天数据排除密钥、认证头、授权链接及原始供应商错误。建议使用专用项目的受限密钥，允许授权配置、账号、Session 管理和 Session 工具执行，按实际调用补充目录读取。凭据文件权限保护其他系统用户，同一系统用户运行的工具仍处于本机信任边界。Gmail 连接前说明邮件内容和动作参数经过 Composio。 [项目密钥权限](https://docs.composio.dev/reference/authenticating-to-composio/project-api-key-permissions) · [MCP 请求头](https://docs.composio.dev/docs/sessions-via-mcp#what-the-mcp-headers-carry) · [数据保留](https://docs.composio.dev/docs/security/token-custody) · [SI Bash 启动](../../../packages/coding-agent/src/tool-runtime.ts#L213)

### 5.3 授权、启停和远端清理可能异步完成

- **案例**　用户停用后，浏览器授权、工具目录刷新或远端 Session 更新才返回。远端删除也可能因断网失败。
- **处理**　本地先撤回工具，发布和发送时核对最新状态。失败时保留待清理编号及重试入口。首版适用于本机单用户，授权链接仅给本次发起者。多人部署需补 SI 用户隔离与 Composio 回跳身份校验。 [Composio 回跳验证](https://docs.composio.dev/reference/v3/api-reference/connected-accounts#callback-identity-verification) · [Session 生命周期](https://docs.composio.dev/docs/sessions/create-and-reuse)

### 5.4 SDK 版本和真实环境尚待验证

- **案例**　已核对的 `@composio/core@0.33.0` 需要 Node `>=22.22.3`，SI 目前兼容声明包含 `22.22.2`。
- **处理**　实施时固定 SDK 版本并调整运行环境要求。在测试项目验证实际 POST 握手、发现、调用、更新和删除，区分受控测试与实际 Gmail 授权。 [SI Node 约束](../../../package.json#L6) · [SDK 发布包](https://www.npmjs.com/package/@composio/core/v/0.33.0)

### 5.5 创建回执丢失时，远端可能已经创建 Session

- **案例**　断网时可能发生远端已创建 Session、SI 未收到编号的情况。Composio 的会话会持续保存。 [Composio 会话生命周期](https://docs.composio.dev/docs/sessions/create-and-reuse)
- **处理**　拿到 Session ID 后先持久化再开始 MCP 握手。握手失败可复用已知会话，创建结果未知时显示该应用的连接失败，由用户明确重试。其他应用继续各自运行。

### 5.6 部分应用的授权方式会影响真实能力

- **案例**　Discord 个人账号工具包提供读取个人资料和已加入服务器列表等能力。频道消息收发超出该工具包的能力范围。Google Photos Library API 的读取范围是应用创建的内容，已有照片的显式选择走 Google Photos Picker。 [Discord 工具目录](https://docs.composio.dev/toolkits/discord) · [Google Photos API 边界](https://developers.google.com/photos/support/updates)
- **处理**　Discord 使用个人测试账号授权并核对返回的账号身份。Google Photos 用 Library API 实际可访问的内容作为首期验收。

## 6. 验收标准

受控测试覆盖内置应用入口、凭据设置、工具归属、现有 MCP 权限、独立启停、换账号重建和断开。真实验收从 SI 网页授权 Gmail 测试邮箱，分别读取指定邮件及发送测试邮件到指定 QQ 邮箱。其余应用各验证一次真实授权和工具调用，再检查全部应用同时启用时的工具可用性和独立关闭行为。 [第三方应用连接验收标准](feature1-Gmail应用连接验收标准.md)

## 7. 预计变更文件

| 文件或位置 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| `packages/coding-agent/src/connectors/` | 新增 | 内置应用连接 | 保存应用开关和账号绑定，为各应用管理 Composio Session |
| `packages/credentials/src/` | 修改 | 保存项目密钥 | 通过现有本机凭据机制存储项目密钥 |
| `packages/coding-agent/src/mcp/manager.ts`、`packages/mcp/src/client.ts` | 修改 | 管理应用 MCP | 支持内部运行项、受控认证头、目录刷新和按应用退出 |
| `packages/server/src/webserver/`、`web/src/chat/client.ts` | 修改 | 网页与后端通信 | 提供密钥和应用连接状态及操作，禁止通过通用 MCP 接口管理内部运行项 |
| `web/src/components/SettingsDialog.tsx`、`web/src/i18n/`、`web/src/pages/PluginsPage.tsx` | 修改 | 设置和应用入口 | 更名「配置」页，新增 Composio 供应商卡片，在插件页管理各应用 |
| `packages/coding-agent/package.json`、根 `package.json` 与锁文件 | 修改 | 依赖及运行环境 | 固定 Composio SDK 和 Node 版本要求 |
| `packages/coding-agent/test/`、`packages/mcp/test/`、`web/tests/e2e/` | 修改 | 受控与真实验收 | 验证配置入口、独立启停、授权、普通 MCP 权限、工具归属、账号更换和各应用实际调用 |
| [第三方应用连接验收标准](feature1-Gmail应用连接验收标准.md) | 新增 | 验收与评审 | 定义案例和证据要求 |
