# scout 只读搜代码需求卡

2026-12-08 · 待确认

## 1. 需求理解与技术方案

**需求理解**

在 SI 里新增一个名为 `scout` 的个人子 Agent 角色。主 Agent 可以把定位文件、符号、调用位置或已有测试的任务交给它。`scout` 用低推理档搜代码，回传路径、行号和相关证据。遇到相互矛盾的线索时，交回证据和疑点，由主 Agent 继续判断。根因分析、审查和补丁交给主 Agent 或通用子 Agent。

**技术方案**

- 新增 `~/.si/agents/scout.md`，沿用 SI 现有的发现和派发机制。角色描述帮助主 Agent 选任务，正文规定如何搜索和回报。角色的工作工具限定为 `read`、`grep`、`find` 和 `ls`，并受当前会话权限约束。 [SI 角色指南](../../../docs/subagents.md#文件格式) · [Pi scout 示例](../../../pi/packages/coding-agent/examples/extensions/subagent/agents/scout.md)
- 角色配置 `model: zai/glm-5.3-flash`。SI 启动这个角色时使用模型目录里的默认档 `low`，并把档位传给模型 API。主会话选择 `high` 时，也能把同模型的搜索任务派给 `low` 的 `scout`。常规委派仍可选择通用子 Agent。 [SI 角色模型选择](../../../packages/coding-agent/src/subagents.ts#L244) · [GLM 默认档验收](../../里程碑2/feature1/feature1-多模型供应商与模型切换验收记录.md#L33)
- `scout` 需要本机已配置智谱该模型。模型不可用时，SI 返回现有的角色模型不可用提示，由主 Agent 决定下一步。 [现有模型校验](../../../packages/coding-agent/src/subagents.ts#L290)

## 2. 流程与模块变更

用户可以说「用 `scout` 找出自动压缩的入口」。主 Agent 也可以在拆任务时，根据角色描述选用 `scout`。

```mermaid
sequenceDiagram
    actor User as 用户
    participant Main as 主 Agent
    participant SI as SI 子 Agent 管理
    participant Scout as scout
    User->>Main: 请 scout 找出自动压缩入口
    Main->>SI: 派发给 scout
    SI->>SI: 读取角色配置和模型默认档
    alt 角色模型可用
        SI->>Scout: 用 low 启动搜索，只提供允许的工作工具
        Scout-->>Main: 回报文件、行号、证据和疑点
    else 角色模型不可用
        SI-->>Main: 返回模型不可用提示
    end
    Main-->>User: 汇总搜索结果或说明阻碍
```

### 个人子 Agent 角色配置

新增一份 Markdown。SI 读取角色描述供主 Agent 派发，按角色配置启动子会话并回传结果。本次交付是角色配置文件，复用现有工具和会话流程。 [SI 角色描述加载](../../../packages/coding-agent/src/agent-session.ts#L400)

## 3. 测试用例

### SI 能发现并派发给 scout

- **类型** 复用现有角色发现测试，补一次实际会话验证。
- **目的** 验证角色放入个人目录后可以从聊天入口使用。
- **怎么测** 保存角色后，在测试工作区请 `scout` 找一个已知函数和对应测试。检查委派工具记录选中了 `scout`，返回的路径和行号能打开并核对。 [现有角色发现测试](../../../packages/coding-agent/test/subagent-roles.test.ts#L22)

### 同一模型的主任务为 high，scout 为 low

- **类型** 受控模型请求验证。
- **目的** 核对档位实际随请求发出，搜索工具范围符合角色配置。
- **怎么测** 将主会话设为 GLM-5.3-Flash `high`，先派 `scout`，再以通用角色派发。检查两次子会话请求的 `reasoning_effort` 分别为 `low` 和 `high`。检查 `scout` 声明的工作工具为 `read`、`grep`、`find`、`ls`，常规团队协作工具由 SI 提供。 [现有档位传递](../../../packages/model/src/pi-stream.ts#L98) · [现有工具白名单](../../../packages/coding-agent/src/agent-session.ts#L339)
