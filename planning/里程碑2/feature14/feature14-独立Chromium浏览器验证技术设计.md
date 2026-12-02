# 里程碑 2 Feature 14 独立 Chromium 浏览器验证技术设计

状态为**已通过**。用户已确认整份技术设计。现有实现以工作区 `dc144d5` 为核对基线，待发消息、子 Agent、Code Mode 等相邻功能参考本地 `main` 的 `d2e59af`。 [设计讨论记录](feature14-设计讨论记录.md)

## 1. 总结

**需求理解。** 用户从「定时任务」下方的「插件」进入管理页，主动安装官方「浏览器操控」，也可添加自定义 HTTP 或本机 MCP 服务。Agent 对正在运行的项目打开页面、点击控件、读取结果，并在修复问题后回到实际页面复验。一个聊天可以继续操作自己打开的页面。不同聊天使用独立的浏览器状态。停止后台会话时，SI 释放它的运行资源。 [里程碑要求](../README.md#第十四步独立-chromium-浏览器验证)

**技术方案。** 官方插件声明本机或 HTTP MCP 配置。「浏览器操控」按需准备本机依赖，Notion、Vercel 等官方 HTTP 应用通过托管 MCP 接续 OAuth。SI 通过 `stdio`，即子进程的标准输入和输出，读取并保存本机服务的工具定义。`tool_search` 使用清单发现工具，实际调用才为当前会话启动本机进程。官方插件和自定义 MCP 共用启停流程。后台会话连续 5 分钟无人查看、无调用、无任务后回收，之后可以从现有会话存储恢复。工具清单使用独立 JSON，回收状态保存在内存，本期无需新增 SQLite 表。

## 2. 系统变化说明

**Before。** MCP 位于设置中，支持 Streamable HTTP。用户保存配置后另行启用，SI 连接后读取工具目录，使用 `tool_search` 按需提供工具。打开过的后端会话可继续驻留，SI 退出时统一关闭。 [现有设置入口](../../../web/src/components/SettingsDialog.tsx#L46) · [现有会话管理](../../../packages/coding-agent/src/sessions.ts#L163)

**After。** 「插件」页统一显示官方插件和自定义 MCP。自定义配置保存后自动启用，已有 HTTP 服务继续使用原连接、访问令牌和 OAuth。官方的「浏览器操控」和自定义本机服务通过标准命令启动，按会话建立连接。官方 HTTP 应用使用厂商托管的 MCP 服务，授权并读到可用工具后才完成安装。用户可以临时停用或删除服务。后台会话回收后仍以原编号打开，浏览器会在下次实际使用时建立新状态。

## 3. 系统设计

### 3.1 回收并恢复后台会话

最后一名查看者离开且当前调用和任务均已结束后，SI 开始计时。连续空闲 5 分钟触发回收，查看、发送和定时任务到点可恢复原会话。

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

**职责**　将网页订阅和需要运行会话的请求关联到对应的后台实例。

**接口（新增 0，修改 2）**

- 【修改】会话接入（内部方法）。每个有效的 WebSocket 订阅算一个查看者，切换、取消订阅和断线时释放该订阅。订阅遇到旧实例收尾时保持「正在恢复」，会话可用后沿同一订阅推送结果。切走或断线即结束本次查看。发送和其他一次性请求仍限时等待，超时后走原错误路径。
- 【修改】定时任务接入（内部方法）。复用原会话的任务先检查旧实例是否仍在清理，若是则立即向调度器返回暂缓。取得可用会话后，持有该实例直至配置准备与提交完成。旧实例清理完毕时，通知已有调度器重新扫描待提交项。

**数据（新增 0，修改 0）**

- 【沿用】会话编号与订阅编号。订阅编号区分来自同一网页的先后两次订阅。

#### 会话管理 Sessions

**职责**　跟踪会话活动，决定何时可以释放和恢复。

**接口（新增 1，修改 0）**

##### 【新增】取得和释放会话（内部接口，拟议）

**用途**　为查看、发送、后台任务等入口取得一个可用的会话实例，并在操作结束时归还。

**主要流程**　查看者、调用和任务同时为零时开始计时。任一活动恢复即取消。已接收且尚在执行或收尾的请求、当前及排队待执行的任务、后台 Bash 和子任务算活动。尚未到点的定时任务按调度记录恢复。到期时重新确认实例身份和活动状态，然后关闭新工作入口。各资源模块继续清理，任何一项失败时仍收尾其余彼此独立的资源。旧实例收尾得到确认后，才可从已保存的记录恢复原会话。

新请求若赶在释放开始前到达，继续用原实例。释放已经开始时，新的请求共享同一次关闭等待。旧实例确认退出后，只为仍有需求的会话恢复一个新实例。活跃订阅自动接上恢复结果；订阅全部离开且没有其他需求时，让回收正常结束。一次性发送请求若在接收前超时，保留现有错误路径。确认恢复本身失败才提示错误。定时任务由已有调度器持有待提交记录。

**数据（新增 1，修改 0）**

- 【新增】会话活动与回收状态。分别跟踪每个实例的活动数量、空闲起点和未完成的清理，由 `Sessions` 在内存管理。

**构造示例**

```typescript
const idleSession = {
  sessionId: 'chat-a',
  viewerCount: 0,
  activeCallCount: 0,
  activeTaskCount: 0,
  status: 'idle',
  idleSince: '2026-11-30T10:00:00+08:00',
}
```

#### 定时调度 ScheduleRunner

**职责**　登记到期轮次，在原会话可用后提交任务。

**接口（新增 0，修改 2）**

- 【修改】`deliver()`（内部方法）。如果原会话正在清理，本次执行保留 `pending`（待提交），本轮扫描继续处理其他计划。取得可用会话后沿用原执行编号提交，接收仍由原事务确认。同一计划在上一轮待提交期间再到点，沿用重叠跳过规则。暂停、删除或改时间按现有规则使尚未接收的轮次作废。确认无法恢复时沿用失败处理，例如原会话已被删除。
- 【修改】`scan()`（后端内部接口）。收到回收完成通知后调用现有调度扫描。已有扫描正在执行时，合并通知并在扫描结束后再扫一次。周期扫描和重启恢复也会读取同一个待提交记录。

**数据（新增 0，修改 0）**

- 【沿用】`scheduled_runs` 的待提交记录、原定时刻和执行编号。SQLite 按原编号核对接收结果。

#### 后台会话 AgentSession

**职责**　报告任务活动，关闭自身持有的运行资源。

**接口（新增 0，修改 1）**

- 【修改】`close()`（内部方法）。复用现有关闭入口，区分空闲回收与 SI 退出。释放本实例的订阅、回调、计时器、执行对象及会话临时状态。空闲回收保留已保存的待发消息。

**数据（新增 0，修改 0）**

- 【沿用】已有运行记录和持久化状态。已保存并暂停的事项从原记录恢复。

#### 会话工具资源 McpManager 与 ToolRuntime

**职责**　关闭归属旧实例的本机 MCP、浏览器和其他工具运行资源。

**接口（新增 2，修改 0）**

- 【新增】按会话实例释放 MCP（内部接口，拟议）。对该实例启动的各本机服务，关闭连接、按进程退出情况收尾，并通知会话管理器。和 §3.4 的按服务停用遇到同一个进程时，共用一次关闭。
- 【新增】按会话实例释放工具资源（内部接口，拟议）。清理它的进程引用、缓存日志和临时资源。独立资源分别收尾，未完成项继续由原模块跟踪。

**数据（新增 1，修改 0）**

- 【新增】会话本机连接的归属。MCP 管理器按后台会话实例、服务编号和配置标识管理进程、启动等待、实际工具目录及关闭结果。

#### 会话存储 SessionStore

**职责**　按原编号提供对话和已保存状态。

**接口（新增 0，修改 0）**

- 【沿用】`loadSession()`（内部查询）。回收完成后，按原编号恢复已保存记录。

**数据（新增 0，修改 0）**

- 【沿用】现有 SQLite 会话数据。回收中的计时和清理进度由 `Sessions` 管理。

### 3.2 安装插件、保存自定义服务并读取工具清单

用户安装官方插件或保存自定义服务时，SI 准备对应服务并报告最终可用状态，供 §3.3 搜索和调用。官方 HTTP 安装在授权、连接和读取工具就绪后提交。自定义服务沿用保存后接续启用。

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

**职责**　主导航「定时任务」下方进入插件区。插件侧栏顶部回到目录，下方列出已安装插件及登记的自定义服务。右侧显示官方插件列表、安装前详情或已安装详情。 [页面交互设计](feature14-设计讨论记录.md#插件页面与侧栏)

| 页面 | 展示与操作 |
| --- | --- |
| 官方插件列表 | 显示全量官方插件及各自的真实应用图标、名称、简介和安装状态。点击进入对应详情。右上角提供添加自定义 MCP 的入口。 |
| 安装前详情 | 显示应用图标、简介、基本信息、使用示例和能力预览。主操作是「安装」，安装期间显示服务端进度。 |
| 已安装详情 | 复用详情正文，增加已连接服务的实际工具信息。页头以一个左右滑动开关切换启用或暂停，按连接状态提供「重新连接」，更多操作中可删除。自定义服务可编辑。 |

详情组件由目录信息及服务端的安装状态驱动。当前插件安装成功时，保留详情内容并切换页头，左侧同步新增已安装项。删除官方插件后，详情回到可安装状态。三处界面使用同一份本地图标资产。已安装详情复用 SI 的 `Switch`，以滑块右侧表示启用、左侧表示暂停。启停状态只通过滑块位置表示，保留屏幕阅读器名称和键盘操作。开关以服务端返回的启用状态为准。 [SI 开关组件](../../../web/src/components/ui/switch.tsx#L5)

**接口（新增 1，修改 1）**

- 【新增】官方目录及安装（页面操作）。提交插件编号，状态随服务端更新，授权需要用户操作时打开浏览器。官方 HTTP 插件在服务登记提交后加入左侧已安装列表。授权取消或安装失败时，官方卡片恢复原「安装」。
- 【修改】自定义 MCP 设置（页面操作）。迁入现有访问令牌、OAuth 与管理交互。HTTP 表单用名称、地址和授权信息，本机表单用名称、程序和逐项参数。新建或编辑后点一次「保存」，保存成功自动启用。需要 OAuth 时，同一次流程打开授权页或显示授权链接。本机启用失败时保留配置，继续使用服务详情的启用开关。

**数据（新增 0，修改 0）**

- 【沿用】来自服务端的设置状态。已安装、已启用和连接或授权进度各有明确含义。

#### 设置入口 WebServer

**职责**　提供插件和自定义 MCP 的设置操作，并同步处理进度。

**接口（新增 3，修改 1）**

- 【新增】官方目录、安装和删除（HTTP 接口）。按插件编号从服务端目录取预设。安装返回已受理状态，后续进度可查询，也可取消进行中的授权。OAuth 回调按有效的安装或服务授权尝试路由。删除登记提交后返回已删除，见 §3.4。
- 【修改】自定义服务设置（HTTP 接口）。保存有效配置后接续启用。复用服务启停和 OAuth 入口。HTTP 的令牌、连接和授权继续沿用。校验启动配置后将本机准备交给 MCP 管理器，页面通过现有设置变动通知重新查询状态。

**数据（新增 1，修改 1）**

- 【新增】官方插件定义。包括插件编号、应用图标、本地化名称、简介、厂商与官网等可用信息、使用示例、预览能力和 MCP 预设。本机预设可附带依赖准备命令，「浏览器操控」声明固定版本的 Playwright MCP、浏览器选择和隔离参数。HTTP 预设统一声明厂商地址和 OAuth。首批包括 Notion、Vercel、Linear、Sentry、Supabase、ClickUp、GitLab.com、Atlassian、Cloudflare 和 Stripe。Vercel 使用共用的公开客户端身份并验证图标要求。 [HTTP 应用目录与依据](feature14-设计讨论记录.md#官方-http-应用目录)
- 【修改】目录与设置视图。官方插件根据登记判断安装状态并关联当前服务视图。预览来自官方目录。已连接的 HTTP 服务显示当前工具名和说明。断线显示连接状态，暂停通过开关表示。已登记的本机服务从匹配的清单提供工具信息。目录和详情读取卡片内容时使用现有服务状态与本机清单。

#### MCP 管理器 McpManager

**职责**　按传输类型准备服务，发布可供使用的目录，并防止过期操作使工具重新可见。

**接口（新增 3，修改 3）**

##### 【新增】准备本机 MCP 清单（内部接口，拟议）

**用途**　由官方安装和自定义本机启用共用，验证配置并准备 `tool_search` 使用的定义。

**主要流程**　官方安装只在用户提交安装后执行预设。预设需要额外依赖时，先运行它声明的准备命令。随后用登记的程序和参数临时启动服务。握手后按支持的能力读完 `tools/list` 的全部分页。合法的空清单显示为无可用工具。成功读到的定义暂存，关闭探测进程后发布清单并提交安装或启用。启动、发现和清理设有等待上限。失败时报告具体阶段，过期或失败的探测结束后收尾。

对「浏览器操控」，`npx` 按需获取固定版本的 MCP 包。预设优先选择后端所在机器已有的 Chrome。缺少 Chrome 时，用户在安装卡片中确认后，由该版本匹配的 Playwright 命令准备 Chromium。所选浏览器写入正式启动配置。安装探测做 MCP 握手和工具发现，浏览器实例由首次实际操作页面的工具启动。所选版本若支持 `--idle-timeout`，预设使用 `--idle-timeout=0`，让浏览器随会话统一收尾。 [Playwright MCP 空闲配置](https://github.com/microsoft/playwright/blob/main/docs/src/getting-started-mcp.md#idle-timeout)

##### 【新增】准备并提交官方 HTTP 安装（内部接口，拟议）

**用途**　复用 HTTP 连接及 OAuth 能力，在工具可用后登记官方插件。

**主要流程**　安装按钮先显示检查进度。同一插件的在途安装共享一次尝试。需要授权时，用户在安装卡片中点击服务商登录按钮，后端从登录链接生成起等待回调 10 分钟。授权结束后验证连接并读取工具清单，遇到短暂连接故障最多自动重试两次。卡片也允许用户在临时授权有效时手动重试连接。工具可用且本次尝试仍有效时，保存凭据并提交已启用的服务登记，随后发布连接和工具。

在安装写入前关闭 SI 的安装卡片会取消尝试并拒绝迟到回调。浏览器授权页可以关闭，SI 按后台状态继续等待回调或验证连接。授权失败或超时后，用户可在卡片中再次点击原登录按钮。 [SI 授权暂存](../../../packages/coding-agent/src/mcp/oauth.ts#L8)

- 【新增】读取已启用的本机清单（内部接口，拟议）。匹配服务身份、启动配置和环境，供 §3.3 组装候选目录。
- 【修改】`start()`（内部接口）。后端启动时校验缓存文件和各条工具定义，并对照服务编号、配置和运行环境。有效清单直接加载。缺失、损坏或不匹配的清单由后台按顺序重建，只处理已启用的本机服务。文件无法解析时，按所有已启用本机服务的清单缺失处理。恢复复用现有探测，使用已经登记的命令，读完并关闭临时进程后原子保存清单。恢复成功时只更新缓存。浏览器等官方依赖准备仍由安装流程触发。

  同一服务和配置的恢复与其他准备请求共享正在进行的探测。首次探测失败时，确认临时进程已退出且配置仍有效后，后台自动再连接一次。恢复最终失败且登记仍是当前配置时，使用现有停用流程保存「已停用」。页面以原启用开关的左侧位置表示停用。故障原因供后端日志诊断。网页和其他服务照常可用，后续搜索读取已就绪的清单。 [SI 启动入口](../../../packages/coding-agent/src/mcp/manager.ts#L143) · [SI 停用状态保存](../../../packages/coding-agent/src/mcp/manager.ts#L265)
- 【修改】保存服务（内部接口）。保存成功后自动启用。只改已启用服务的显示名称时复用现有连接或目录。保存影响工具的启动配置时，撤下旧配置在各会话中的工具并关闭相应实例。SI 对新配置探测一次并写入共享 JSON，尚未建立新连接的会话共用这份清单。各会话下一次实际调用时按新配置建立连接。
- 【修改】服务启停（内部接口）。同一服务的重复准备共享操作结果。停用、删除及再次修改配置会使原探测失效。启用失败保留已保存的自定义配置，官方首次安装失败后仍从原卡片执行「安装」。自动恢复耗尽后进入停用，后续开启原开关时沿用该登记发起新的探测。

**数据（新增 1，修改 0）**

- 【新增】服务操作状态。按服务或插件归属记录当前操作、配置标识、准备进度和失败。官方 HTTP 安装的临时配置、授权状态和待提交连接由管理器在内存持有。正式登记和启用状态写入 `mcp.json`，工具可用性还需核对当前连接。

#### MCP 客户端

**职责**　完成协议握手、工具发现、调用和关闭。

**接口（新增 0，修改 1）**

- 【修改】客户端连接（内部接口）。采用 Pi 的 `StdioTransport` 启动登记的程序和参数数组。探测和会话调用沿用相同客户端能力。HTTP 继续使用原传输。

**数据（新增 0，修改 1）**

- 【修改】连接配置。HTTP 携带地址与授权相关信息，本机携带程序、参数和确定的启动环境。

#### 配置与工具清单

**职责**　保存正式登记和可重建的工具清单。

**接口（新增 1，修改 1）**

- 【新增】本机工具清单读写与移除（内部接口，拟议）。以服务编号、启动配置指纹和环境标识匹配。并发写入串行合并并原子替换文件。暂存内容在准备完成后才发布，服务是否可用仍由正式启用状态判断。
- 【修改】`McpSettingsStore` 的服务登记（内部接口）。旧 HTTP 记录按原格式读取。官方插件在登记中记录来源，自定义编辑作用于用户登记的服务。HTTP 凭据沿用凭据存储。

**数据（新增 1，修改 1）**

- 【新增】`~/.agent-learning/cache/mcp-tools.json`。每个 SI 数据目录保存一份文件，按服务保存本机 `stdio` 工具清单，供会话连接前搜索。同版本和启动环境可复用。SI 启动时加载有效清单，并自动补齐已启用服务的无效或缺失清单。
- 【修改】`mcp.json` 的服务记录。本机登记增加启动配置与配置标识，官方来源用于展示、启停与移除。HTTP 工具目录仍由既有连接维护。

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
          "description": "返回输入的文字",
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

### 3.3 搜索 MCP 工具并按需启动本机服务

模型可以先发现工具，再发送实际调用。只有实际调用会为当前会话启动服务。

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

**职责**　按当前会话权限为每轮模型请求组装工具，以及将结果按原调用编号回填。

**接口（新增 0，修改 1）**

- 【修改】`availableTools()` 与其既有工具入口（内部接口）。向 MCP 管理器提供当前会话实例，按原有权限过滤。`tool_search` 可以同时搜索已连接的 HTTP 工具和本机清单。已选工具从下一次模型请求起可用。Code Mode 和子 Agent 从自己的已授权候选及会话归属取得工具，经同一校验和调用流程。

**数据（新增 0，修改 0）**

- 【沿用】工具调用编号、会话编号和每轮授权。只读或计划模式继续使用现有权限约定。

#### MCP 管理器 McpManager

**职责**　为当前会话选择工具定义，按需建立并复用本机连接。

**接口（新增 0，修改 3）**

- 【修改】`listToolsForAgent()` 和 `isCurrentTool()`（内部接口）。按当前会话核对工具身份。尚未连接时使用匹配的共享清单。已有连接时，按服务返回的完整清单查找工具，新增和移除都随实际清单生效。实际清单在会话内存中维护，随会话释放。查清单本身不会启动进程。

##### 【修改】`callTool()`（内部接口）

**用途**　按模型给出的工具和实参执行一次调用。

**主要流程**　对服务状态、工具归属和会话权限进行校验，同一实例对同一服务的首次并发调用共用一次启动。连接建立时读实际定义。某个实例发出变更通知后，SI 通过该实例的现有连接自动刷新，结果只用于对应会话。同一连接的通知沿用现有串行合并方式。刷新失败时保留该连接上次成功的目录，后续通知或重连再读取。对于登记级配置变更，共享清单由 §3.2 的一次探测统一更新。发送前重新核对权限、配置和实际参数规则。工具已撤下或参数不兼容时，按相同编号返回失败，下一轮使用当前目录。单个等待者中止时退出自身等待，最后一个等待者取消且启动尚未结束时清理本次启动。已发出但结果无法确认的调用回填「结果未知」。

**数据（新增 0，修改 1）**

- 【修改】工具绑定。包含服务编号、配置身份和服务工具名。HTTP 使用原凭据引用；本机以稳定的配置标识区分登记，变更启动配置时更新。连接、运行清单及关闭归属沿用 §3.1。

#### 会话存储 SessionStore

**职责**　保存搜索结果关联的工具选择，供后续模型请求和恢复使用。

**接口（新增 0，修改 1）**

- 【沿用】`listMcpToolLoads()` 和工具结果的已有保存路径。按当前有效清单核对选中记录。
- 【修改】已选记录清理（内部接口）。服务删除或替换启动配置时清理旧引用。当前会话发现的工具变化只影响它自己的候选，其他会话的引用由各自运行目录核对。

**数据（新增 0，修改 1）**

- 【修改】已有 `session_mcp_tool_loads` 记录的引用取值。现有 `credential_ref` 列继续保存 HTTP 凭据引用，也用于存本机服务的配置标识。表结构沿用原定义。

### 3.4 停用 MCP 服务与删除插件

用户从已安装插件或自定义服务详情停用、重新启用或删除。停用后保留登记。删除提交后立即从列表撤下，旧进程由后端收尾。重新启用回到 §3.2 的共享流程。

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

**职责**　官方插件详情和自定义服务详情都提供启用开关和删除。停用的官方插件仍显示在「已安装」中。

**接口（新增 0，修改 1）**

- 【沿用】官方插件删除入口。用插件来源定位它登记的服务。
- 【修改】服务启停和自定义删除（HTTP 接口）。官方和自定义开关使用同一 MCP 服务启停入口。删除登记写入成功后刷新左侧列表，官方卡片恢复「安装」。只有登记写入失败时，页面显示删除失败和原因。

**数据（新增 0，修改 0）**

- 【沿用】§3.2 的插件编号、服务编号、安装和启用状态。

#### MCP 管理器 McpManager

**职责**　使目标服务退出工具目录，并收尾该登记拥有的所有运行实例。

**接口（新增 0，修改 1）**

- 【沿用】服务启停。先提交停用，随后阻止新调用和新启动。等待发送的调用按编号回填失败。已发出且能取得结果的调用正常回填，结果无法确认时报告「结果未知」。暂停保留正式登记、工具准备所需配置和有效凭据。恢复启用或重新连接走现有入口，HTTP 在连接并发现工具后重新提供给 Agent。
- 【修改】`removeServer()`（内部接口）。沿用现有设置移除入口。登记移除后撤下该服务的工具，阻止旧绑定发起新调用，并让在途探测结果失效。按原服务编号清理工具清单和旧选择引用。临时探测和各会话实例复用同一次关闭，后台依次等待正常退出和执行有界终止。等待超时后保留未退出进程的归属，收到退出确认再释放。清理异常记入后端日志。被其他登记复用的程序由各自包管理器维护。

**数据（新增 0，修改 1）**

- 【修改】已停用状态由 `mcp.json` 保留。删除以该文件中的登记为准，后台按原服务编号持有旧进程直至关闭。重新安装使用新的服务编号，旧的收尾仍按原编号执行。残留清单和选择引用仅在登记存在且身份有效时可用。启动时用当前登记清理已删除服务的残留记录。HTTP 停用和删除继续使用现有流程。

## 4. 技术决策

### 【功能决策｜插件页、MCP】插件提交预设，自定义服务保存后自动启用

Codex 将 MCP 作为插件可声明的能力，安装或删除后刷新运行时。SI 本期沿用预设与通用服务管理分工。官方和自定义开关并用，官方安装动作触发依赖准备。HTTP 迁移使用现有配置和凭据。Codex 本地卸载先移除插件缓存和配置，再发出运行时刷新请求。SI 同样以删除登记为完成条件，并立即撤下工具，由后台关闭该登记的进程。 [Codex 插件清单](../../../codex/codex-rs/plugin/src/manifest.rs#L17) · [Codex 插件启停](https://learn.chatgpt.com/docs/plugins#plugin-browser-in-codex-cli) · [Codex 卸载刷新](../../../codex/codex-rs/app-server/src/request_processors/plugins.rs#L2118)

### 【工程决策｜Coding Agent、MCP】按配置启动本机进程，读清单和实际调用各有触发

Pi 以程序和参数配置本机服务，通过标准输入输出握手并读取工具。SI 采用同一接入方式，保存清单后才启用。Hermes 复用有效的 JSON 缓存，读不到时回到实际连接发现并写回。SI 沿用自动恢复方式，使用应用级临时探测并在恢复后关闭。Codex 的目录缓存也可用于推迟连接。SI 在搜索时读已有清单，首次实际调用才为会话启动服务；以连接返回的定义约束真实请求，并处理 MCP 可选的目录变更通知。Feature 5 的本机传输重新评估条件由 Feature 14 触发。 [Pi 配置与发现](../../../pi/packages/coding-agent/src/extensions/mcp/runtime.ts#L100) · [Hermes 缓存读取](../../../hermes/tools/mcp_schema_cache.py#L41) · [Hermes 回退发现](../../../hermes/tools/mcp_tool_discovery.py#L413) · [Codex 延迟启动](../../../codex/codex-rs/codex-mcp/src/connection_manager.rs#L773) · [Feature 5 取舍](../../设计妥协记录.md#传输范围集中在远程-streamable-http)

### 【工程决策｜会话、服务端】本机实例归会话，空闲 5 分钟统一回收

DSH 使用独立会话管理浏览器。Pi p2 在无人查看、无调用、无任务且超时时停止工作进程，并在真正停止前再检查一次。SI 采用相同的回收条件，时长定为 5 分钟，在当前 Node 后端关闭对应的 `AgentSession` 及其资源。浏览器和普通本机 MCP 共用同一释放流程。 [DSH 会话所有权](../../../deepseek-harness/docs/subsystems/browser-use.zh.md#session-所有权) · [Pi p2 空闲停止](../../../pi/packages/chord/src/node/workers/workers.ts#L785) · [Pi p2 恢复测试](../../../pi/apps/p2/test/p2/m1.test.ts#L140)

Pi p2 将会话的重新启动排在旧工作进程退出之后。SI 让仍在查看的订阅等到同一次回收完成并自动恢复。到点的定时任务复用 Feature 7 的持久化待提交记录，会话可用后用原轮次编号接续。 [Pi p2 工作进程启动排队](../../../pi/packages/chord/src/node/workers/workers.ts#L360) · [Pi p2 停止等待退出](../../../pi/packages/chord/src/node/workers/workers.ts#L760) · [SI 待提交记录](../../../packages/scheduler/src/schedule-store.ts#L175) · [Feature 7 原编号恢复验收](../feature7/feature7-定时任务验收标准.md#case-20)

## 5. 风险与边界

### 风险 1：MCP 可列出工具，实际浏览器仍可能无法启动

- **案例**　干净环境有 Node，但缺少 Chrome。只连接 MCP 可能读到完整清单，首次打开页面才发现缺少浏览器或系统依赖。
- **解决方案**　官方预设按需准备与所选版本匹配的 Chromium。验收分别覆盖可复用 Chrome、无浏览器及首次操作失败。实际版本、命令参数及冷启动时限按实测定值。 [Playwright 浏览器依赖](https://playwright.dev/docs/browsers#install-browsers) · [Playwright MCP 启动参数](https://github.com/microsoft/playwright-mcp#configuration)

### 风险 2：实际工具定义和已保存清单发生变化

- **案例**　服务升级之后，缓存中仍有旧参数。某个运行中的服务也可能改变工具列表。
- **解决方案**　握手后读取当前定义并在发送前校验。服务支持变更通知时及时刷新，影响范围限于该会话。保存新配置时自动重新探测。启动时发现已启用服务的缓存失效则后台重建，自动恢复最终失败时将该服务置为停用。

### 风险 3：会话回收与服务删除同时到达，或旧进程没有及时退出

- **案例**　关闭一个会话的同时，用户删除该插件，或在关闭过程中切回旧会话。
- **解决方案**　每个进程由同一记录跟踪，重叠操作共用关闭。超时后保留归属，由后端继续跟踪未退出的进程。旧实例退出后才能恢复同一会话。删除以保存登记变更为准，晚到的退出确认只结束后台收尾。验证迟到退出与重复请求。

### 风险 4：已经发出的页面操作可能完成，连接却在返回前关闭

- **案例**　Agent 点击「保存」后连接断开，SI 收不到服务返回。
- **解决方案**　按原调用编号回填「结果未知」，让模型先读取实际页面状态，再决定是否重试。

## 6. 验收标准

使用受控本机 MCP 验证通用安装、目录发现、搜索、按需启动和失败收尾。通过插件页手动注册上游 Everything MCP，在聊天里调用 `echo` 后删除，验证通用 `stdio` 从配置到进程退出的完整链路。使用真实 Chromium 与真实模型，从 SI 的正常聊天入口完成本地项目的打开、操作、定位问题和修复复验。页面验收覆盖插件侧栏、官方目录、安装前后详情、真实图标和工具能力。HTTP 回归核对插件页迁移和「保存即启用」的入口变化。官方 HTTP 使用受控端点验证授权取消、工具发现失败、暂停和重新连接，并从官方目录对每个厂商复验真实授权、发现和工具调用。原有 HTTP、OAuth 协议行为以及 Code Mode、定时任务和会话行为由各自已有自动化覆盖。 [独立验收标准](feature14-独立Chromium浏览器验证验收标准.md) · [自定义 stdio 完整操作](feature14-独立Chromium浏览器验证验收标准.md#case-41)

## 7. 文件变更

以下为拟实施的文件范围。

### 插件页

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [ChatPage.tsx](../../../web/src/pages/ChatPage.tsx)、[SettingsDialog.tsx](../../../web/src/components/SettingsDialog.tsx) | 修改 | 网页导航 | 设置中的 MCP 管理 → 从主侧栏「插件」统一进入。 |
| `web/src/pages/PluginsPage.tsx` | 新增 | 插件侧栏、目录和共享详情 | 提供官方列表、安装前后详情，以及安装、授权、启停、重新连接和删除操作。 |
| `web/public/plugins/` | 新增 | 官方应用图标 | 保存目录、侧栏与详情共用的应用图标及素材来源。 |
| [McpSettings.tsx](../../../web/src/components/McpSettings.tsx) | 修改 | 自定义服务表单 | 设置中的 HTTP 表单 → 迁入插件页，保留 OAuth 交互并加入本机配置。 |
| [client.ts](../../../web/src/chat/client.ts)、[state.ts](../../../web/src/chat/state.ts)、[zh-CN.ts](../../../web/src/i18n/zh-CN.ts)、[en.ts](../../../web/src/i18n/en.ts) | 修改 | 请求与状态反馈 | 现有相关状态 → 同步安装进度、启停和会话恢复失败。 |
| `web/tests/e2e/browser-use.spec.ts`、`web/tests/e2e/browser-use.live.spec.ts` | 新增 | 浏览器端到端验收 | 验证网页安装和回收、真实浏览器交互及真实模型修复闭环。 |
| [mcp.spec.ts](../../../web/tests/e2e/mcp.spec.ts)、[SettingsDialog.browser.test.tsx](../../../web/src/components/SettingsDialog.browser.test.tsx)、[SettingsDialog.test.tsx](../../../web/src/components/SettingsDialog.test.tsx) | 修改 | 迁移回归 | 既有设置入口 → 通过插件页复跑配置、授权和调用场景，覆盖官方 HTTP 取消授权和真实 Notion 安装。 |

### 会话入口 WebServer

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [index.ts](../../../packages/server/src/webserver/index.ts)、[mcp.ts](../../../packages/server/src/webserver/mcp.ts)、[protocol.ts](../../../packages/server/src/webserver/protocol.ts) | 修改 | 管理和会话接入 | MCP 设置与会话订阅 → 支持插件管理、安装中的授权回调、自动启用、活动登记和恢复反馈。 |
| [webserver.test.ts](../../../packages/server/test/webserver.test.ts) | 修改 | 入口验证 | 会话订阅 → 覆盖回收等待与重新接入。 |

### 定时调度 ScheduleRunner

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [schedule-runner.ts](../../../packages/scheduler/src/schedule-runner.ts) | 修改 | 待提交轮次接续 | 到期登记并准备提交 → 原会话清理期间保留待提交，释放后按原编号提交。 |
| [schedule-webserver.test.ts](../../../packages/server/test/schedule-webserver.test.ts) | 修改 | 调度回归 | 调度入口与去重 → 覆盖原会话回收导致的暂缓与接续。 |

### 会话管理 Sessions 与 AgentSession

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [sessions.ts](../../../packages/coding-agent/src/sessions.ts)、[agent-session.ts](../../../packages/coding-agent/src/agent-session.ts)、[tool-runtime.ts](../../../packages/coding-agent/src/tool-runtime.ts) | 修改 | 活动、工具装配与收尾 | 已加载会话管理 → 按 5 分钟空闲规则释放，按当前会话装配 MCP 工具并恢复持久记录。 |
| [sessions.test.ts](../../../packages/coding-agent/test/sessions.test.ts)、[agent-session.test.ts](../../../packages/coding-agent/test/agent-session.test.ts) | 修改 | 会话验收 | 加载和工具结果 → 验证回收、原会话恢复和本机工具权限。 |

### MCP 管理器与配置

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| `packages/coding-agent/src/mcp/official-plugins.ts`、`packages/coding-agent/src/mcp/tool-catalog-cache.ts` | 新增 | 官方预设和清单 | 提供预设配置，管理本机清单的持久化与失效。 |
| [manager.ts](../../../packages/coding-agent/src/mcp/manager.ts)、[settings.ts](../../../packages/coding-agent/src/mcp/settings.ts)、[tools.ts](../../../packages/coding-agent/src/mcp/tools.ts) | 修改 | MCP 应用管理 | HTTP 配置与工具绑定 → 支持本机配置、安装探测、会话进程和按归属收尾。 |
| [mcp-manager.test.ts](../../../packages/coding-agent/test/mcp-manager.test.ts)、[mcp-settings.test.ts](../../../packages/coding-agent/test/mcp-settings.test.ts) | 修改 | 管理验收 | 连接与配置 → 核对本机启动、清单、竞态和旧 HTTP 记录。 |

### MCP 客户端

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [client.ts](../../../packages/mcp/src/client.ts)、[client.test.ts](../../../packages/mcp/test/client.test.ts) | 修改 | 协议传输及验收 | Streamable HTTP → 增加本机标准输入输出，验证进程退出与实际定义。 |

### 会话存储 SessionStore

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [session-store.ts](../../../packages/coding-agent/src/session-store.ts)、[session-store.test.ts](../../../packages/coding-agent/test/session-store.test.ts) | 修改 | 工具选择记录与验收 | HTTP 工具引用 → 兼容本机配置标识，按登记清理引用。 |

### 其他

| 文件 | 类型 | 用途 | 变更 |
| --- | --- | --- | --- |
| [技术设计](feature14-独立Chromium浏览器验证技术设计.md)、[验收标准](feature14-独立Chromium浏览器验证验收标准.md) | 新增 | 设计与可执行验收 | 记录跨层行为、技术依据与验收条件。 |
| [设计讨论记录](feature14-设计讨论记录.md) | 修改 | 决策记录 | 单项流程讨论 → 记录已确认取舍，并关联整稿。 |
| [里程碑 2](../README.md) | 修改 | 项目规划入口 | 功能定义 → 关联设计与验收。 |
