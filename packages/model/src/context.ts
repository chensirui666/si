import { createHash } from 'node:crypto'
import type OpenAI from 'openai'
import { convertMessages as convertCompletionsMessages } from '@earendil-works/pi-ai/api/openai-completions'
import { transformMessages } from '@earendil-works/pi-ai/api/transform-messages'
import { getCurrentSystemMessage, getCurrentTools, getInitialSystemMessage, normalizeContext, resolveTranscript, resolveTranscriptTools, toToolDeclaration } from '@earendil-works/pi-ai/utils/transcript'
import { hasApi } from '@earendil-works/pi-ai/models'
import { getSystemMessageText, renderSystemMessageUpdate } from '@earendil-works/pi-ai/utils/text'
import { piModels } from './catalog.js'
import type { Api, AssistantMessage as PiMessage, Context, Model } from '@earendil-works/pi-ai'
import type { ContextEstimate, ImageContent, ModelContext, ModelMessage, ModelInfo, ToolCall, UserMessage } from './types.js'
import { omittedRequestImages } from './request-images.js'
import { deepSeekToolState, isDeepSeekMessages } from './deepseek-messages.js'

const emptyUsage: PiMessage['usage'] = {
  input: 0, output: 0, cacheRead: 0, cacheWrite: 0, totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

function userContent(content: UserMessage['content'], omitted = 0): UserMessage['content'] {
  if (typeof content === 'string' || omitted === 0) return content
  return content.map(block => {
    if (block.type !== 'image' || omitted === 0) return block
    omitted--
    return { type: 'text', text: '[Image omitted due to the request budget.]' }
  })
}

function imagePart({ mimeType, data }: ImageContent): OpenAI.Chat.Completions.ChatCompletionContentPartImage {
  return { type: 'image_url', image_url: { url: `data:${mimeType};base64,${data}` } }
}

export function toPiContext(context: ModelContext, target?: Model<Api>): Context {
  // Gemini 4 rejects foreign tool records without a native thought signature.
  const gemini4 = target?.api === 'google-generative-ai' && target.id.startsWith('gemini-4-')
  const foreignToolIds = new Set<string>()
  const omittedImages = omittedRequestImages(context)
  const snapshotIndex = systemSnapshotIndex(context)
  const snapshot = context.messages[snapshotIndex]
  const messages = context.messages.flatMap((message, index): Context['messages'] => {
    if (message.role === 'toolResult') {
      const content = omittedImages.toolResults.has(index) ? [
        ...message.content.filter(block => block.type === 'text'),
        { type: 'text' as const, text: '[Image omitted due to the request budget.]' },
      ] : message.content
      if (gemini4 && foreignToolIds.delete(message.toolCallId)) {
        return [{
          role: 'user', timestamp: message.timestamp,
          content: [
            { type: 'text', text: `Previous tool ${message.toolName} (${message.toolCallId}) ${message.isError ? 'failed' : 'returned'}:` },
            ...content,
          ],
        }]
      }
      return [{ ...message, content }]
    }
    if (message.role === 'user') {
      const { uploadMessageId: _uploadMessageId, ...user } = message
      return [{ ...user, content: userContent(user.content, omittedImages.userMessages.get(index)) }]
    }
    if (message.role === 'system') return index > snapshotIndex ? [toPiSystemMessage(message)] : []
    const { usage, ...history } = message
    if (target && isDeepSeekMessages(target) && history.provider === target.provider && history.model === target.id && history.api === 'openai-completions') {
      history.api = target.api
      history.content = history.content.map(block => block.type === 'thinking' ? { ...block, thinkingSignature: '' } : block)
    }
    if (gemini4 && (history.provider !== target.provider || history.model !== target.id)) {
      const calls = history.content.filter(block => block.type === 'toolCall')
      if (calls.length) {
        for (const call of calls) foreignToolIds.add(call.id)
        history.content = [
          ...history.content.filter(block => block.type === 'text'),
          ...calls.map(call => ({
            type: 'text' as const,
            text: `Previous tool call ${call.name} (${call.id}): ${JSON.stringify(call.arguments)}`,
          })),
        ]
        history.stopReason = 'stop'
      }
    }
    const cacheRead = usage?.cacheRead ?? 0
    const cacheWrite = usage?.cacheWrite ?? 0
    return [{
      ...history, usage: {
        ...emptyUsage, input: Math.max(0, (usage?.input ?? 0) - cacheRead - cacheWrite),
        cacheRead, cacheWrite, output: usage?.output ?? 0, totalTokens: usage?.total ?? 0,
      },
    }]
  })
  if (snapshot?.role === 'system') return { messages: [toPiSystemMessage(snapshot), ...messages] }
  return {
    systemPrompt: context.systemPrompt, tools: context.tools, messages,
  }
}

function toPiSystemMessage({ snapshot: _snapshot, ...message }: Extract<ModelMessage, { role: 'system' }>) {
  return message
}

function systemSnapshotIndex(context: ModelContext): number {
  for (let index = context.messages.length - 1; index >= 0; index--) {
    const message = context.messages[index]
    if (message.role === 'system' && message.snapshot) return index
  }
  return -1
}

export function getContextTools(context: ModelContext) {
  const snapshotIndex = systemSnapshotIndex(context)
  const messages = context.messages.slice(Math.max(0, snapshotIndex)).filter(message => message.role === 'system')
  return getCurrentTools(normalizeContext({ messages, ...(snapshotIndex === -1 && { tools: context.tools }) }).messages)
}

export function foldContextSystem(messages: readonly ModelMessage[]) {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'system' && message.snapshot) return getCurrentSystemMessage(messages.slice(index))
  }
}

export function convertMessages(context: ModelContext, includeThinking = Boolean(context.tools?.length), repairTools = true, model?: ModelInfo): OpenAI.Chat.Completions.ChatCompletionMessageParam[] {
  const messages: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = []
  if (context.systemPrompt !== undefined) messages.push({ role: 'system', content: context.systemPrompt })
  let pending: ToolCall[] = []
  const received = new Set<string>()
  const wireIds = new Map<string, string>()
  const heldSystems: OpenAI.Chat.Completions.ChatCompletionMessageParam[] = []
  const omittedImages = omittedRequestImages(context)
  let attachments: OpenAI.Chat.Completions.ChatCompletionContentPart[] = []
  const closeTools = () => {
    for (const call of pending) {
      if (repairTools && !received.has(call.id)) messages.push({ role: 'tool', tool_call_id: wireIds.get(call.id) ?? call.id, content: 'No result provided' })
    }
    pending = []
    received.clear()
    wireIds.clear()
    // Attach images after every tool call in the batch has its paired result.
    if (attachments.length) messages.push({ role: 'user', content: attachments })
    attachments = []
    messages.push(...heldSystems)
    heldSystems.length = 0
  }
  for (const [index, message] of context.messages.entries()) {
    if (message.role === 'assistant' || message.role === 'user') closeTools()
    if (message.role === 'system') {
      const content = typeof message.content === 'string' ? message.content : message.content.map((block) => block.text).join('')
      if (pending.length) heldSystems.push({ role: 'system', content })
      else messages.push({ role: 'system', content })
    } else if (message.role === 'user') {
      const content = userContent(message.content, omittedImages.userMessages.get(index))
      messages.push({ role: 'user', content: typeof content === 'string' ? content
        : content.some(block => block.type === 'image')
          ? content.map(block => block.type === 'text' ? { type: 'text', text: block.text } : imagePart(block))
          : content.flatMap(block => block.type === 'text' ? [block.text] : []).join('') })
    } else if (message.role === 'toolResult') {
      received.add(message.toolCallId)
      const text = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('')
      const omitted = omittedImages.toolResults.has(index)
      const attached = omitted ? [] : message.content.filter(block => block.type === 'image')
      const content = omitted ? `${text}\n[Image omitted due to the request budget.]`.trimStart() : text
      messages.push({ role: 'tool', tool_call_id: wireIds.get(message.toolCallId) ?? message.toolCallId, content })
      if (attached.length) {
        attachments.push({ type: 'text', text: `Image returned by ${message.toolName} (${message.toolCallId}). ${text}` })
        attachments.push(...attached.map(imagePart))
      }
    } else {
      const text = message.content.filter((block) => block.type === 'text').map((block) => block.text).join('')
      const tools = message.content.filter((block) => block.type === 'toolCall')
      pending = tools
      if (!text && !tools.length) continue
      const assistant: OpenAI.Chat.Completions.ChatCompletionAssistantMessageParam & { reasoning_content?: string } = {
        role: 'assistant', content: text || null,
      }
      const sameModel = !model || message.provider === model.provider && message.model === model.id && message.api === model.api
      if (includeThinking) {
        assistant.reasoning_content = sameModel
          ? message.content.filter((block) => block.type === 'thinking').map((block) => block.thinking).join('') : ''
      }
      if (tools.length) {
        assistant.tool_calls = tools.map(tool => {
          const id = sameModel || /^[a-zA-Z0-9_-]{1,40}$/.test(tool.id)
            ? tool.id : 'call_' + createHash('sha256').update(tool.id).digest('hex').slice(0, 32)
          wireIds.set(tool.id, id)
          return { id, type: 'function', function: { name: tool.name, arguments: JSON.stringify(tool.arguments) } }
        })
      }
      messages.push(assistant)
    }
  }
  closeTools()
  return messages
}


export function convertTools(tools: ModelContext['tools']) {
  return tools?.map((tool) => ({
    type: 'function' as const,
    function: { name: tool.name, description: tool.description, parameters: { ...tool.parameters } },
  })) ?? []
}

// shortcut: fixed character density can undercount Chinese and JSON; use reported input usage when available.
function estimateSerialized(value: unknown): number {
  return 4 + Math.ceil(JSON.stringify(value).length / 4)
}

export function estimateTextTokens(text: string): number {
  return estimateSerialized(text)
}

function estimateVisibleMessage(message: OpenAI.Chat.Completions.ChatCompletionMessageParam): number {
  if (message.role !== 'user' || !Array.isArray(message.content)) return estimateSerialized(message)
  const text = message.content.filter(block => block.type === 'text')
  // DeepSeek Flash uses at most 1024 tokens per image based on its dimensions.
  return estimateSerialized({ ...message, content: text }) + (message.content.length - text.length) * 1024
}

function targetModel(model?: ModelInfo) {
  return model ? piModels.getModel(model.provider, model.id) : undefined
}

function completionsMessages(context: ReturnType<typeof normalizeContext>, target: Model<'openai-completions'>) {
  // Pi's converter only reads message compatibility flags. The other flags govern request options.
  const compat = {
    requiresReasoningContentOnAssistantMessages: target.provider === 'deepseek' || target.baseUrl.toLowerCase().includes('deepseek.com'),
    ...target.compat,
  } as Parameters<typeof convertCompletionsMessages>[2]
  return convertCompletionsMessages(target, context, compat)
}

function estimatePiMessage(message: ReturnType<typeof toPiContext>['messages'][number]): number {
  const { role, content } = message
  if ((role === 'toolResult' || role === 'user') && Array.isArray(content)) {
    const text = content.filter(block => block.type !== 'image')
    const result = role === 'toolResult' ? { toolCallId: message.toolCallId, toolName: message.toolName, isError: message.isError } : {}
    return estimateSerialized({ role, content: text, ...result }) + (content.length - text.length) * 1024
  }
  if (role === 'system') return estimateSerialized({ role, content: getSystemMessageText(message) })
  if (role === 'assistant') return estimateSerialized({ role, content: content.map(block =>
    block.type === 'toolCall' ? { ...block, argumentsError: undefined } : block) })
  return estimateSerialized({ role, content })
}

export function estimateMessageTokens(message: ModelMessage, includeThinking: boolean, model?: ModelInfo): number {
  const target = targetModel(model)
  if (target && hasApi(target, 'openai-completions')) return completionsMessages(normalizeContext(toPiContext({ messages: [message] }, target)), target)
    .reduce((tokens, visible) => tokens + estimateVisibleMessage(visible), 0)
  if (target) return transformMessages(toPiContext({ messages: [message] }, target).messages, target).reduce((sum, entry) => sum + estimatePiMessage(entry), 0)
  return convertMessages({ messages: [message] }, includeThinking && model?.defaultReasoningEffort !== 'off', false, model)
    .reduce((tokens, visible) => tokens + estimateVisibleMessage(visible), 0)
}

export function estimateContextTokens(context: ModelContext, model?: ModelInfo): ContextEstimate {
  const target = targetModel(model)
  if (target) {
    const normalized = normalizeContext(toPiContext(context, target))
    if (hasApi(target, 'openai-completions')) {
      let systemTokens = 0, messageTokens = 0
      for (const message of completionsMessages(normalized, target)) {
        if (message.role === 'system' || message.role === 'developer') systemTokens += estimateSerialized(message)
        else messageTokens += estimateVisibleMessage(message)
      }
      const native = target.compat?.supportsMidConvoSystemMessages && target.compat.supportsMidConvoToolAdditions
      const { requestTools } = resolveTranscriptTools(normalized.messages, native ? 'additions' : 'none')
      const definitions = convertTools(requestTools)
      return { systemTokens, messageTokens, toolsTokens: definitions.length ? estimateSerialized(definitions) : 0 }
    }
    const compat = target.compat
    const midConversation = !!compat && 'supportsMidConvoSystemMessages' in compat && compat.supportsMidConvoSystemMessages === true
    const transcript = resolveTranscript(normalized, midConversation)
    const initial = getInitialSystemMessage(transcript.messages)
    const opening = initial && getSystemMessageText(initial)
    const flash = isDeepSeekMessages(target) ? deepSeekToolState(transcript.messages) : undefined
    const native = midConversation && target.api === 'anthropic-messages' && !!compat && 'supportsMidConvoToolChanges' in compat
      && compat.supportsMidConvoToolChanges && !!initial?.toolsAdded?.length
    const tools = native ? initial.toolsAdded! : getCurrentTools(transcript.messages)
    let systemTokens = opening ? estimateSerialized(opening) : 0
    let toolsTokens = tools.length ? estimateSerialized(tools.map(tool => ({
      ...toToolDeclaration(tool), ...(flash?.deferred.has(tool.name) && { defer_loading: true }),
    }))) : 0
    for (const [index, message] of transcript.messages.entries()) {
      if (message.role !== 'system' || message === initial) continue
      const text = renderSystemMessageUpdate(message)
      if (text) systemTokens += estimateSerialized({ role: 'system', content: [{ type: 'text', text }] })
      if (native) {
        const added = (message.toolsAdded ?? []).map(tool => ({
          type: 'tool_addition', tool: { type: 'tool_definition', definition: toToolDeclaration(tool) },
        }))
        const removed = (message.toolsRemoved ?? []).filter(tool => !message.toolsAdded?.some(candidate => candidate.name === tool.name))
          .map(({ name }) => ({ type: 'tool_removal', tool: { type: 'tool_reference', name } }))
        if (added.length || removed.length) toolsTokens += estimateSerialized([...removed, ...added])
      }
      const deferred = flash?.additions.get(index)
      if (deferred) toolsTokens += estimateSerialized(deferred.map(name => ({ type: 'tool_addition', tool: { type: 'tool_reference', name } })))
    }
    const messageTokens = transformMessages(transcript.messages, target).reduce((sum, entry) => sum + (entry.role === 'system' ? 0 : estimatePiMessage(entry)), 0)
    return { systemTokens, toolsTokens, messageTokens }
  }
  const messages = convertMessages(context, model?.defaultReasoningEffort !== 'off' && Boolean(context.tools?.length), true, model)
  let lastSystem = -1
  for (const [index, message] of messages.entries()) {
    if (message.role === 'system' && message.content !== '') lastSystem = index
  }
  let systemTokens = 0
  let messageTokens = 0
  for (const [index, message] of messages.entries()) {
    if (index === lastSystem) systemTokens += estimateSerialized(message)
    else messageTokens += estimateVisibleMessage(message)
  }
  const tools = convertTools(context.tools)
  return { systemTokens, toolsTokens: tools.length ? estimateSerialized(tools) : 0, messageTokens }
}
