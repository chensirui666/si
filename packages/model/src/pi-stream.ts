import { collectToolCalls } from './stream-tool-calls.js'
import type { ModelInteractionErrorCode } from './selection.js'
import { observeStreamTransport } from './stream-transport.js'
import { Credentials } from '@agent-learning/credentials'
import type { AssistantMessage as PiMessage } from '@earendil-works/pi-ai'
import { isContextOverflow } from '@earendil-works/pi-ai/utils/overflow'
import { toPiContext } from './context.js'
import { endpointFetch, ModelRegistry, outputBudget, registryFor } from './catalog.js'
import { classifyModelFailure, observeModelFetch, providerCodes, record } from './model-failure.js'
import { AssistantEventStream } from './event-stream.js'
import { trackModelRequests } from './request-metrics.js'
import type { AssistantMessage, ModelContext, ModelEventStream, ModelInfo, ModelStreamOptions, ModelUsage } from './types.js'

function assistant(message: PiMessage, usage: ModelUsage | undefined, content: AssistantMessage['content']): AssistantMessage {
  const { model, provider, api, timestamp, durationMs, responseId, responseModel, providerThinkingLevel, stopReason } = message
  return { content, role: 'assistant', model, provider, api, timestamp, durationMs, responseId, responseModel, providerThinkingLevel,
    stopReason: stopReason === 'deferred' ? 'error' : stopReason, ...(usage && { usage }) }
}

type Configuration = { fetch?: typeof fetch; baseURL?: string }

export function createModelStream(source: ModelRegistry | Credentials | Pick<Credentials, 'readApiKey'>, configuration: Configuration = {}): typeof stream {
  const registry = source instanceof ModelRegistry ? source : source instanceof Credentials ? registryFor(source)
    : new ModelRegistry({ credentials: {
        read: async id => ({ type: 'api_key', key: await source.readApiKey(id) }),
        list: async () => [],
        modify: async () => { throw new Error('Credential source is read-only.') },
        delete: async () => { throw new Error('Credential source is read-only.') },
      } })
  const initialize = source instanceof Credentials ? () => registry.initialize() : undefined
  return (model, context, options) => {
    const current = registry.snapshot
    const events = new AssistantEventStream(options?.snapshotPartials)
    const controller = new AbortController()
    const signal = options?.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal
    const requests = trackModelRequests(model, options)
    let output: AssistantMessage = {
      role: 'assistant', content: [], api: model.api, provider: model.provider, model: model.id,
      stopReason: 'pending', timestamp: Date.now(),
    }
    let timer: ReturnType<typeof setTimeout> | undefined
    let timedOut = false
    const transport: Parameters<typeof observeModelFetch>[1] = { onDispatch: requests.dispatch, onTransportEnd: requests.transportEnded }
    let wire: ReturnType<typeof observeStreamTransport> | undefined
    let reading = false
    let streamFailure: unknown
    const resetTimeout = () => {
      clearTimeout(timer)
      timer = setTimeout(() => { timedOut = true; controller.abort() }, 300_000)
      timer.unref()
    }
    const fail = (error?: PiMessage, setup?: { message: string; code?: ModelInteractionErrorCode }, raw?: unknown) => {
      const reason = options?.signal?.aborted ? 'aborted' : 'error'
      const upstream = error?.errorMessage ?? ''
      const status = /^(?:HTTP )?(\d{3})\b|["'](?:status|code)["']\s*:\s*(\d{3})\b/.exec(upstream)
      const code = transport.status && transport.status >= 400 ? transport.status : Number(status?.[1] ?? status?.[2])
      const overflow = reason === 'error' && !timedOut && error &&
        (!Number.isFinite(code) || [400, 413, 422].includes(code)) && !/rate limit|too many requests/i.test(upstream) &&
        (isContextOverflow(error) || /\b(?:input|request|prompt)\b.{0,120}\bexceeds\b.{0,60}\bcontext (?:window|length)\b/i.test(upstream))
      const authFailure = !transport.sent && /provider is not configured|credential store (?:read|modify) failed|api key auth failed|oauth (?:refresh|auth derivation) failed|oauth requires/i.test(upstream)
      const errorMessage = reason === 'aborted' ? '本次模型调用已取消。'
        : timedOut ? '模型连续五分钟没有返回数据，调用已超时。'
        : setup?.message ?? (overflow ? '模型服务报告输入超出容量。'
          : authFailure ? '所选提供方的认证不可用，请检查设置或重新授权。'
          : code === 401 || code === 403 ? `模型认证失败（HTTP ${code}），请检查 API Key。`
          : /invalid.api.key|api.key.{0,32}(?:not valid|invalid)|unauthenticated|authentication_error/i.test(upstream) ? '模型认证失败，请检查 API Key。'
          : code === 404 ? '模型在当前服务入口不可用（HTTP 404）。'
          : code === 429 ? '模型请求受限（HTTP 429），请稍后手动重试。'
          : /rate.limit|resource_exhausted/i.test(upstream) ? '模型请求受限，请稍后手动重试。'
          : /tool.call|tool.result|conversation history|message.*(?:format|invalid)|invalid.*message/i.test(upstream) ? '模型服务拒绝了消息历史或工具记录。'
          : code >= 400 && code < 600 ? `模型服务请求失败（HTTP ${code}）。` : '模型请求或响应读取失败，请检查配置与网络。')
      const failure = reason === 'error' && !overflow ? classifyModelFailure({
        phase: reading || transport.responded && (transport.status ?? 0) < 400 ? 'stream' : transport.sent ? 'request' : 'setup',
        raw: transport.error ?? raw, status: transport.status, retryAt: transport.retryAt, message: upstream,
        codes: providerCodes(streamFailure), streamFailure: streamFailure !== undefined, timedOut,
        fallback: setup || authFailure ? 'configuration' : undefined,
      }) : undefined
      requests.settle(reason)
      const usage = requests.usage
      const errorCode = reason === 'error' ? setup?.code ?? (overflow ? 'context_overflow' : undefined) : undefined
      events.push({ type: 'error', reason, error: { ...output, stopReason: reason, errorMessage, ...(usage && { usage }),
        ...(failure && { failure }), ...(errorCode && { errorCode }) } })
    }
    void (async () => {
      try {
        signal.throwIfAborted()
        if (initialize) await initialize()
        const snapshot = initialize ? registry.snapshot : current
        const route = snapshot.models.getModel(model.provider, model.id)
        if (!route || route.api !== model.api) {
          fail(undefined, { message: '不支持所选模型。', code: 'model_reselection_required' }); return
        }
        signal.throwIfAborted()
        const currentModel = registry.findModel(route.provider, route.id)
        if (options?.reasoningEffort && !currentModel?.reasoningEfforts?.includes(options.reasoningEffort)) {
          fail(undefined, { message: '所选推理档位已不可用，请重新选择。', code: 'model_reselection_required' }); return
        }
        const custom = !snapshot.native.has(route.provider)
        if (custom && !route.input.includes('image')) {
          const currentIds = context.currentTurnUserMessageIds ?? (context.currentUserMessageId && [context.currentUserMessageId])
          const pending = currentIds
            ? context.messages.filter(item => item.role === 'user' && item.uploadMessageId && currentIds.includes(item.uploadMessageId))
            : [context.messages.at(-1)]
          if (pending.some(item => item?.role === 'user' && Array.isArray(item.content) && item.content.some(block => block.type === 'image'))) {
            fail(undefined, { message: '所选模型不支持图片，请移除图片或更换模型。', code: 'model_image_unsupported' }); return
          }
        }
        resetTimeout()
        const effort = options?.reasoningEffort ?? currentModel?.defaultReasoningEffort
        const maxTokens = Math.min(outputBudget(route), model.maxTokens)
        const target = { ...route, maxTokens, ...(!custom && configuration.baseURL && { baseUrl: configuration.baseURL }) }
        let responseModel: string | undefined
        const messages = target.api === 'anthropic-messages'
        const google = target.api === 'google-generative-ai' || target.api === 'google-vertex'
        const tools = collectToolCalls(target.api)
        const fetcher = !custom && Object.hasOwn(snapshot.config.providers, route.provider)
          ? endpointFetch(configuration.fetch) : configuration.fetch
        wire = observeStreamTransport(transport, target.api, fetcher, requests, signal, options)
        const observed = wire
        const upstream = snapshot.models.streamSimple(target, toPiContext(context, target), {
          ...observed.streamOptions,
          signal, maxTokens, maxRetries: 0, timeoutMs: 300_000,
          // Replay the locally owned transcript, even when Pi can continue a provider thread.
          ...(messages && { disableContinuation: true }),
          ...(effort && effort !== 'off' && { reasoning: effort }),
          onProviderStreamEvent: async value => {
            const receivedAt = Date.now()
            if (options?.snapshotPartials) await new Promise<void>(resolve => setImmediate(resolve))
            observed.observeNonFetch()
            resetTimeout()
            requests.observe(value, receivedAt)
            if (options?.onProviderStreamEvent) {
              await options.onProviderStreamEvent(value)
              signal.throwIfAborted()
            }
            const event = record(value)
            tools.observeToolArguments(event)
            if (event.type === 'response.failed' || event.type === 'error' || event.error !== undefined) {
              streamFailure = event.type === 'response.failed' ? event.response ?? {} : event
            }
            if (google) {
              const version = record(value).modelVersion
              if (typeof version === 'string') responseModel ??= version
            }
          },
        })
        for await (const event of upstream) {
          resetTimeout()
          if (event.type === 'done') {
            observed.observeNonFetch()
            output = assistant(event.message, requests.usage, tools.contentOf(event.message, undefined, true))
            output.responseModel ??= responseModel
            if (signal.aborted) fail()
            else if (event.reason === 'deferred') fail(undefined, { message: '模型未返回同步结果。' })
            else {
              requests.settle(event.reason)
              events.push({ type: 'done', reason: event.reason, message: output })
            }
            return
          }
          if (event.type === 'error') {
            observed.recordWebSocketAttempts(false)
            output = assistant(event.error, requests.usage, tools.contentOf(event.error, undefined, true))
            fail(event.error)
            return
          }
          if (event.type === 'toolcall_delta') tools.append(event.contentIndex, event.delta)
          observed.observeNonFetch(event.type === 'toolcall_end' || (event.type === 'text_delta' || event.type === 'thinking_delta') && !!event.delta)
          if (event.type === 'start') reading = true
          output = assistant(event.partial, requests.usage, tools.contentOf(event.partial, event.type === 'toolcall_end' ? event.contentIndex : undefined))
          if (event.type === 'toolcall_end') {
            const call = output.content[event.contentIndex]
            if (call?.type === 'toolCall') events.push({ ...event, toolCall: call, partial: output })
          } else events.push({ ...event, partial: output })
        }
        fail()
      } catch (error) { fail(undefined, undefined, error) }
      finally {
        clearTimeout(timer)
        controller.abort()
        wire?.close()
      }
    })()
    return events
  }
}

const defaultStream = createModelStream(new Credentials())
export function stream(model: ModelInfo, context: ModelContext, options?: ModelStreamOptions): ModelEventStream {
  return defaultStream(model, context, options)
}
