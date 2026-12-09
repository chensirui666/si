# Model

保存模型消息和流式事件的共享类型。`@agent-learning/model` 使用 pi-ai 的原生提供方目录，结合本机 `models.json` 中的自定义提供方和模型覆盖。网页通过 `import type` 共享类型。

`discoverModels()` 或 `discoverModels(registry)` 返回可用模型、提供方认证状态、默认选择和本机配置版本。生产环境使用 `Credentials`，测试可向 `ModelRegistry` 注入实现 `read`、`list`、`modify` 和 `delete` 的凭据源。目录查询检查认证状态，不生成模型回复。

`registry.findModel(providerId, modelId)` 同步查当前目录快照。目录可包含内置模型、动态模型和本机自定义模型。存储的选择包含提供方、模型 ID、推理档位（如适用）和目录版本。

目录保留模型的上下文窗口，并将一次请求的输出预算限制为模型原生上限、65,536 和上下文窗口四分之一取整后的最小值。上下文比例计算至少保留 1 token。推理档位与图片输入能力取自当前模型。

`estimateMessageTokens(message, includeThinking)` 为近期消息切分估算完整消息；`estimateContextTokens(context)` 返回 `ContextEstimate {systemTokens, toolsTokens, messageTokens}`。估算复用实际请求的消息与工具转换，计序列化内容与结构开销，包含缺失工具结果的协议补位，不计时间、来源、用量或页面编号。最后一个非空系统提示归系统；旧系统消息、正文、适用思考、工具调用与结果归对话；工具一项只含声明。每四字符约一个 token 是参考 Pi/dsh 的近似值，中文与 JSON 可能低估，服务商真实用量才是实测值。估算不发网络请求、不修改原文，也不表示三类是服务商报告的拆分。

`createModelStream(registry)` 创建使用共享目录的流入口，默认 `stream(model, context, options)` 使用本机目录。调用立即返回 `ModelEventStream`，由 pi-ai 按模型协议解析当次认证并发送请求。调用方提供消息、可选系统提示与工具声明。Model 负责协议转换和流式事件，Agent 负责工具执行和会话历史。

完整工具调用中缺少结果时，在请求输入中补充 `No result provided`，不修改传入历史或真实执行记录，不重新执行工具。按每批调用独立配对，系统消息暂缓到结果之后，跨批复用编号不会串联；失败或中止的未完成回复仍由 Agent 在准备历史时排除。

```typescript
const response = stream(model, { messages })
for await (const event of response) {
  // 根据 start、text/thinking/toolcall 的 start/delta/end、done/error 更新调用方状态。
}
const finalMessage = await response.result()
```

`Tool<TParameters extends TSchema = TSchema>` 是通用声明，包含 `name`、`description`、TypeBox `parameters`。调用方显式传入 `tools` 时，Model 将其转换为 SDK 函数工具声明；省略或传空数组时不发送 `tools` 字段，也不自动选择默认工具。Agent 每轮传入已注册的工具声明与有效历史。

```typescript
const response = stream(model, { messages, tools })
for await (const event of response) {
  // 展示进度，不在 toolcall_end 时提前执行。
}
const finalMessage = await response.result()
const calls = finalMessage.stopReason === 'stop' || finalMessage.stopReason === 'toolUse'
  ? finalMessage.content.filter(block => block.type === 'toolCall')
  : []
```

`calls` 仍是待校验请求：未知名称、缺少必填字段和带 `argumentsError` 的参数都会保留，不强制转换成本地参数类型。截断、失败和取消时不交付调用，但最终消息仍保留内容供核对。本期独立验收使用各自上下文，不执行工具、不回填结果、不写普通聊天历史。

事件与 `result()` 属于同一次调用；反复等待结果不会再次请求。`partial` 是同一个持续变化的回复对象，不能当作某次事件的历史快照。需要恢复状态的调用方应独立应用 delta，并在块结束和最终回复时校准。正文和思考按连续输出区间建块，切换类型或收到工具数据时先结束当前正文/思考块；再次输出正文或思考会新建块。工具块按响应位置归集，位置缺失时用调用编号回查。不同位置即使用了同一编号也保留独立工具块，供 Agent 拒绝整批调用。编号缺失先留空，后续再补，同一调用的后续参数继续写原工具块，整流收尾时只结束一次。

正常终止为 `stop`、`length` 或 `toolUse`；请求、协议、断流、尾部失败或超时为 `error`，明确取消为 `aborted`。准备失败可以直接产生 error；生成失败保留部分内容。最终结果 Promise 正常返回失败消息，不以拒绝 Promise 替代 error 事件。有效结束原因与正常读完整个 SDK 流必须同时成立，终止后不再发送片段。`usage` 仅保留服务商报告的字段，不补零；错误说明不包含原始异常或服务商错误正文。明确的上下文超限在脱敏前归类为 `errorCode: 'context_overflow'`；仅接受 400/413/422 中明确的上下文错误码或超限特征，普通参数、认证、限流和网络失败不归类，不增加 SDK 重试。

Model 层关闭 SDK 的通用请求重试，提供方仍可按协议回退传输。连续五分钟没有模型数据会中止。超时和调用方取消均中止上游并清理计时器。

提供方直接发送参数对象时也校验对象类型。未收到参数值、文本为空或仅含空白时按 `{}` 接收。其他文本严格使用 `JSON.parse` 并要求结果是非 null、非数组对象。不合法参数保留工具块、原文和 `argumentsError`，模型流仍可正常结束，由 Agent 阻止执行。

`createModelStream(registry, { fetch?, baseURL? })` 支持受控测试。生产自定义地址来自 `models.json`，带绑定的 Key 只用于对应地址与协议。会话释放或服务关闭时调用 `cleanupSessionResources()` 清理传输连接。

在仓库根目录安装 workspace 依赖后：

```sh
npm --prefix packages/credentials run build
npm --prefix packages/model run build
npm --prefix packages/model test
```

测试在临时路径保存、替换和删除假 Key，发现测试不访问网络。流测试通过真实 SDK 读取受控 fetch Response/SSE，覆盖三类内容、十二类事件、五种终止、工具声明转换、工具参数、当前 Key、取消、断流和五分钟滚动超时，不访问用户配置或真实服务商。完整网页与真实 DeepSeek 验收由 Server/E2E 执行。

真实工具验收从 Feature4 的正式服务入口执行，运行命令和凭据设置见 [开发指南](../../docs/development.md#校验)。
