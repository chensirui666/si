# content

## 用处

压缩成功后，把较早对话的摘要放在保留原文之前，交给模型继续当前任务。

## 位置

普通任务通过 `AgentSession.contextFromHistory` 组装消息。`buildModelHistory` 用一条 `UserMessage` 把可复用的摘要放在保留的对话原文之前。复原的开场 `system` 快照可以排在摘要之前。关闭长期记忆时，只有确认生成时已关闭长期记忆的摘要才能继续回填。 [会话组装](../../../packages/coding-agent/src/agent-session.ts#L1632) · [历史与摘要](../../../packages/coding-agent/src/compaction.ts#L256)

```ts
const message: UserMessage = {
  role: 'user', // 以用户消息的格式带回摘要。
  timestamp: latest.finishedAt, // 本次压缩完成时间。
  content: '…', // 下方的续接模板，summary 包含摘要正文和可选的文件操作清单。
}
```

## 原文

```text
Earlier conversation is summarized below. Continue from the recent messages and apply any newer corrections.

<summary>
${summary}
</summary>
```
