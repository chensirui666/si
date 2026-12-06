# 支持 MiniMax M4 需求卡

状态：已接入，真实网页与逐型号验收通过。 [验收记录](./feature1-多模型供应商与模型切换验收记录.md#2026-12-05-minimax-m4-接入)

## 1. 需求理解与技术方案

**需求理解**　用户在「设置 → 模型」配置具备 M4 权限的 MiniMax 中国区 API Key 后，可以在聊天里选用 `MiniMax-M4`，发送文字或图片、看到逐步输出的回复，并让 Agent 使用现有工具完成任务。已有这类 Key 的用户可直接选用。

**技术方案**　Pi 从 models.dev 生成 MiniMax 目录，官网已列出中国区 M4。SI 当前固定使用的 `pi-ai` 1.5.2，以及已核对的 1.8.0 发布包，目录里都还没有 M4。沿用 SI 补入 Gemini 型号的做法，按 Pi 官网补一条 M4 记录，复用现有 MiniMax 中国区的 Anthropic 兼容接口。 [Pi 目录生成源码](https://github.com/earendil-works/pi/blob/d1250bce0f2369d3a918f7dc8c257707e379dacd/packages/ai/catalog/providers/minimax.ts#L7) · [Pi 模型目录](https://pi.dev/models/minimax-cn/minimax-m4) · [SI 模型目录](../../../packages/model/src/catalog.ts)

**服务地址**　Pi 与 SI 当前使用 `api.minimaxi.com`，MiniMax 新文档使用 `api.minimax.cn`。先实测现有地址。若该地址未开通 M4，再用同一把 Key 验证文档地址，按实测结果确定 M4 的地址。 [Pi 模型目录](https://pi.dev/models/minimax-cn/minimax-m4) · [MiniMax 中国区调用说明](https://platform.minimax.cn/docs/guides/text-generation)

## 2. 流程与模块变更

**模型目录 `packages/model`**　登记 M4 的文字和图片能力、100 万 token 的上下文窗口，以及五档推理强度 `low`、`medium`、`high`、`xhigh`、`max`。SI 按现有规则默认选 `medium`，提供方省略档位时默认用 `max`。官方接口拒绝关闭思考的请求，因此网页只展示这五档。Pi 目录标注单次最多输出 262,144 token，SI 沿用 65,536 token 的单次输出上限，其中包含思考和正文。 [Pi 模型目录](https://pi.dev/models/minimax-cn/minimax-m4) · [MiniMax 兼容接口](https://platform.minimax.cn/docs/api-reference/text-anthropic-api) · [SI 目录规则](../../../packages/model/src/catalog.ts#L67)

**现有聊天链路**　服务端在 Key 配置后把 M4 加入可选列表，网页用同一个模型选择器展示型号与档位。模型请求沿用现有流式适配器。工具执行后，下一次请求带回 M4 原先的思考内容、工具调用及对应结果，模型据此继续回答。 [网页模型选择器](../../../web/src/components/ModelPicker.tsx#L45) · [SI 模型请求](../../../packages/model/src/pi-stream.ts#L89) · [MiniMax 多轮工具调用要求](https://platform.minimax.cn/docs/api-reference/text-anthropic-api)

## 3. 测试用例

### 配置 MiniMax 中国区 Key 后，M4 可选

- **类型**　更新模型目录测试。
- **目的**　验证现有 Key 能发现 M4，并把正确的能力交给网页。
- **怎么测**　分别模拟未配置和已配置 Key。已配置时应同时列出 M4、M3 和 M3.1 Flash，并核对 M4 支持图片、默认 `medium`、五档可选及输出上限。 [模型目录测试](../../../packages/model/test/model-discovery.test.ts#L77)

### 网页选的档位和工具结果正确送回 M4

- **类型**　补充受控模型请求测试。
- **目的**　验证出站请求和工具回填。
- **怎么测**　模拟 M4 返回思考内容和一次 `read` 调用。检查请求发给 `MiniMax-M4`、`output_config.effort` 等于所选档位，下一轮保留思考内容且工具结果 ID 与调用 ID 一致。 [模型流测试](../../../packages/model/test/model-stream.test.ts#L693)

### 从网页用真实 M4 完成任务

- **类型**　网页端到端实测并复用逐型号真实验收脚本。
- **目的**　确认实际账号、服务地址和聊天功能都能用。
- **怎么测**　用具备 M4 权限的 Key，在网页选中 M4，核对实际请求的型号。让它依次读取两个测试文件并返回第二个文件的验收编号，再上传一张有明确识别目标的图片，检查流式输出和最终答案。复跑逐型号用例，核对压缩后还能答出编号、停止后任务正确结束、无效 Key 返回认证错误。再从已有的 DeepSeek 会话切到 M4，确认它能接续同一项任务。 [逐型号真实验收](../../../docs/development.md#L96)
