import { AsyncLocalStorage } from 'node:async_hooks'
import { randomUUID } from 'node:crypto'
import { channel } from 'node:diagnostics_channel'
import { supportsModelOAuth, type ModelRegistry } from '@agent-learning/model'
import type { ModelLoginNotice, ModelLoginPrompt, ModelLoginState, ModelOAuthErrorCode } from './protocol.js'

type Models = ModelRegistry['snapshot']['models']
type Interaction = Parameters<Models['login']>[2]
type AuthEvent = Parameters<Interaction['notify']>[0]
type AuthPrompt = Parameters<Interaction['prompt']>[0]
type PromptAnswer = { id: string; resolve(value: string): void }
type Attempt = {
  state: ModelLoginState
  controller: AbortController
  listeners: Set<(state: ModelLoginState) => void>
  answer?: PromptAnswer
  task?: Promise<void>
  expiry?: ReturnType<typeof setTimeout>
}

function link(value?: string): string | undefined {
  if (!value) return
  try {
    const url = new URL(value)
    if (['http:', 'https:'].includes(url.protocol) && !url.username && !url.password) return value
  } catch { /* Invalid provider link. */ }
}

function notice(event: AuthEvent): ModelLoginNotice {
  switch (event.type) {
    case 'auth_url': return { type: event.type, url: link(event.url), message: event.instructions ?? '' }
    case 'device_code': return {
      type: event.type, url: link(event.verificationUri), code: event.userCode, message: '',
    }
    case 'info': return { type: event.type, url: link(event.links?.[0]?.url), message: event.message }
    case 'progress': return { type: event.type, message: event.message }
  }
}

function failureCode(error: unknown): ModelOAuthErrorCode {
  for (let i = 0; i < 6 && error instanceof Error; i++) {
    if ((error as NodeJS.ErrnoException).code === 'EADDRINUSE' || /EADDRINUSE/i.test(error.message)) return 'port_busy'
    if (error.message.startsWith('Credential store modify failed for ')) return 'write_failed'
    error = error.cause
  }
  return 'failed'
}

const codexAttempt = new AsyncLocalStorage<Attempt>()
const listenErrors = channel('tracing:net.server.listen:error')
const headlessLoginMethod = new Map([
  ['openai-codex', 'device_code'], ['anthropic', 'copy_code'], ['radius', 'device-code'],
])

export class ModelOAuthError extends Error {
  constructor(message: string, readonly code: Extract<ModelOAuthErrorCode, 'provider_busy' | 'closed' | 'unsupported' | 'expired' | 'invalid'> = 'invalid') {
    super(message)
  }
}

export class ModelOAuth {
  private readonly attempts = new Map<string, Attempt>()
  private readonly credentialWrites = new Set<string>()
  private closing = false

  constructor(private readonly registry: ModelRegistry, private readonly onSaved: (provider: string) => Promise<void>,
    private readonly timing = { timeoutMs: 5 * 60_000, retainMs: 60_000 }) {}

  assertIdle(providerId: string) {
    if (this.credentialWrites.has(providerId)
      || [...this.attempts.values()].some(({ state }) => state.status === 'waiting' && state.providerId === providerId)) {
      throw new ModelOAuthError('该提供方正在登录或更新凭据，请等待当前操作结束后重试。', 'provider_busy')
    }
  }

  beginCredentialWrite(providerId: string): () => void {
    this.assertIdle(providerId)
    this.credentialWrites.add(providerId)
    return () => { this.credentialWrites.delete(providerId) }
  }

  start(providerId: string): ModelLoginState {
    if (this.closing) throw new ModelOAuthError('服务正在关闭。', 'closed')
    const { models, native } = this.registry.snapshot
    if (!native.has(providerId) || !supportsModelOAuth(models.getProvider(providerId))) {
      throw new ModelOAuthError('该提供方不支持 OAuth 登录。', 'unsupported')
    }
    this.assertIdle(providerId)
    const loginId = randomUUID()
    const attempt: Attempt = {
      state: { loginId, providerId, status: 'waiting', version: 1 },
      controller: new AbortController(), listeners: new Set(),
    }
    this.attempts.set(loginId, attempt)
    attempt.task = this.run(models, attempt)
    return attempt.state
  }

  private async run(models: Models, attempt: Attempt) {
    const { controller, state: { providerId, loginId } } = attempt
    let timedOut = false
    let portBusy = false
    const codex = providerId === 'openai-codex'
    const listenFailed = (event: unknown) => {
      if (codexAttempt.getStore() !== attempt || !event || typeof event !== 'object' || !('error' in event)) return
      const error = event.error as (NodeJS.ErrnoException & { port?: number }) | undefined
      if (error?.code === 'EADDRINUSE' && error.port === 1455) portBusy = true
    }
    const timeout = setTimeout(() => {
      timedOut = true
      controller.abort()
    }, this.timing.timeoutMs)
    timeout.unref()
    try {
      controller.signal.throwIfAborted()
      const login = () => models.login(providerId, 'oauth', {
        signal: controller.signal,
        notify: event => { if (!controller.signal.aborted) this.update(attempt, { notice: notice(event) }) },
        prompt: async prompt => {
          controller.signal.throwIfAborted()
          prompt.signal?.throwIfAborted()
          const headless = headlessLoginMethod.get(providerId)
          if (headless && prompt.type === 'select' && prompt.options.length === 2
            && prompt.options.some(option => option.id === 'browser') && prompt.options.some(option => option.id === headless)) {
            return 'browser'
          }
          // Pi swallows the callback bind error and issues the usual manual prompt.
          if (prompt.type === 'manual_code' && portBusy && !controller.signal.aborted) {
            this.update(attempt, { noticeCode: 'port_busy_manual' })
          }
          return this.prompt(attempt, prompt)
        },
      })
      if (codex) {
        listenErrors.subscribe(listenFailed)
        try { await codexAttempt.run(attempt, login) }
        finally { listenErrors.unsubscribe(listenFailed) }
      } else await login()
      clearTimeout(timeout)
      // Pi resolves only after persistence. Cancellation may have arrived during the final rename.
      await this.onSaved(providerId).catch(() => undefined)
      this.update(attempt, { status: 'done', prompt: undefined, notice: undefined })
    } catch (error) {
      const errorCode = timedOut ? 'expired' : controller.signal.aborted ? 'cancelled' : failureCode(error)
      this.update(attempt, {
        status: errorCode === 'cancelled' ? 'cancelled' : 'failed',
        prompt: undefined, notice: undefined, errorCode,
      })
    } finally {
      clearTimeout(timeout)
      attempt.expiry = setTimeout(() => this.attempts.delete(loginId), this.timing.retainMs)
      attempt.expiry.unref()
    }
  }

  private prompt(attempt: Attempt, prompt: AuthPrompt): Promise<string> {
    const interrupted = prompt.signal ? AbortSignal.any([attempt.controller.signal, prompt.signal]) : attempt.controller.signal
    interrupted.throwIfAborted()
    const promptId = randomUUID()
    // Pi accepts a blank Copilot domain as github.com without marking the prompt optional.
    const allowEmpty = attempt.state.providerId === 'github-copilot' && prompt.type === 'text'
      && prompt.message === 'GitHub Enterprise URL/domain (blank for github.com)'
    const view: ModelLoginPrompt = { promptId, type: prompt.type, message: prompt.message,
      ...('placeholder' in prompt && { placeholder: prompt.placeholder }),
      ...('options' in prompt && { options: prompt.options.map(({ id, label, description }) => ({ id, label, description })) }),
      ...(allowEmpty && { allowEmpty }),
    }
    return new Promise((resolve, reject) => {
      const clear = () => {
        interrupted.removeEventListener('abort', abort)
        if (attempt.answer?.id === promptId) {
          attempt.answer = undefined
          this.update(attempt, { prompt: undefined })
        }
      }
      const abort = () => { clear(); reject(interrupted.reason) }
      attempt.answer = { id: promptId, resolve: value => { clear(); resolve(value) } }
      interrupted.addEventListener('abort', abort, { once: true })
      this.update(attempt, { prompt: view })
      if (interrupted.aborted) abort()
    })
  }

  private update(attempt: Attempt, patch: Partial<ModelLoginState>) {
    if (attempt.state.status !== 'waiting') return
    attempt.state = { ...attempt.state, ...patch, version: attempt.state.version + 1 }
    for (const listener of attempt.listeners) listener(attempt.state)
  }

  private get(loginId: string): Attempt {
    const attempt = this.attempts.get(loginId)
    if (!attempt) throw new ModelOAuthError('此登录已失效，请重新开始。', 'expired')
    return attempt
  }

  state(loginId: string) { return this.get(loginId).state }

  respond(loginId: string, promptId: string, answer: string) {
    const attempt = this.get(loginId)
    if (attempt.state.status !== 'waiting' || attempt.controller.signal.aborted || attempt.answer?.id !== promptId) return attempt.state
    const prompt = attempt.state.prompt
    if (prompt?.type === 'select' && !prompt.options?.some(option => option.id === answer)) {
      throw new ModelOAuthError('请选择当前提示提供的选项。')
    }
    attempt.answer.resolve(answer)
    return attempt.state
  }

  subscribe(loginId: string, listener: (state: ModelLoginState) => void) {
    const attempt = this.get(loginId)
    attempt.listeners.add(listener)
    listener(attempt.state)
    return () => { attempt.listeners.delete(listener) }
  }

  async cancel(loginId: string) {
    const attempt = this.get(loginId)
    if (attempt.state.status === 'waiting') {
      attempt.controller.abort()
      await attempt.task
    }
    return attempt.state
  }

  async close() {
    this.closing = true
    for (const attempt of this.attempts.values()) if (attempt.state.status === 'waiting') attempt.controller.abort()
    await Promise.allSettled([...this.attempts.values()].flatMap(attempt => attempt.task ? [attempt.task] : []))
    for (const attempt of this.attempts.values()) clearTimeout(attempt.expiry)
    this.attempts.clear()
  }
}
