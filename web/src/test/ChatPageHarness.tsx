import { useCallback, useState } from 'react'
import type { ConversationSnapshot, SessionSummary } from '@agent-learning/server/protocol'
import type { ModelSelection } from '@agent-learning/model'
import type { ChatState, Subscribe } from '../chat/state'
import { recentSessionKey } from '../chat/drafts'
import { ChatPage } from '../pages/ChatPage'

const getModels = async () => ({ configVersion: 'test-version', models: [], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], status: { state: 'missing' as const } }] })
const getConfiguredModels = async () => ({ configVersion: 'test-version', models: [{ id: 'deepseek-flash', name: 'DeepSeek Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 1_048_576, maxTokens: 65_536 }], providers: [{ id: 'deepseek', name: 'DeepSeek', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' as const } }], defaultSelection: { provider: 'deepseek', modelId: 'deepseek-flash' } })

const workspace = { id: 'workspace-1', path: '/tmp/workspace', name: 'workspace', available: true }
const getEmptyWorkspaces = async () => ({ workspaces: [] })
const getConfiguredWorkspaces = async () => ({ workspaces: [workspace] })
const primarySession = { id: 'session-a', workspaceId: workspace.id, name: '会话 1', createdAt: '2026-11-09T08:00:00Z' }
const primarySessions = [primarySession]

// 只供组件测试；实际后端与服务商链路由 E2E 验证。
export function ChatPageHarness({ messages = [], modelConfigured = false, useWorkspaceApi = false, useModelApi = false, sessions = primarySessions, modelSelections, modelUsages }: {
  messages?: string[]; modelConfigured?: boolean; useWorkspaceApi?: boolean; useModelApi?: boolean; sessions?: SessionSummary[]; modelSelections?: Record<string, ModelSelection>
  modelUsages?: Record<string, NonNullable<ConversationSnapshot['modelUsage']>>
}) {
  useState(() => {
    if (!useWorkspaceApi && sessions === primarySessions && !localStorage.getItem(recentSessionKey)) {
      localStorage.setItem(recentSessionKey, primarySession.id)
    }
  })
  const getSessions = useCallback(async () => sessions, [sessions])
  const subscribe: Subscribe = useCallback((onState, onModelsChanged) => {
    let sessionId: string | null = null
    const snapshot: ConversationSnapshot = {
      seq: 0,
      permissionMode: 'normal',
      messages: messages.map((content, index) => ({ id: `history-${index}`, message: { role: 'user', content, timestamp: index } })),
      running: null,
      compactions: [], contextUsage: null, activeContent: [],
    }
    const setSession = (id: string | null) => {
      sessionId = id
      onState({ sessionId, connection: 'ready', snapshot: id ? {
        ...snapshot, modelSelection: modelSelections?.[id], modelUsage: modelUsages?.[id],
      } : null, slow: false, error: null })
    }
    const update = (event: Event) => {
      const next = (event as CustomEvent<ChatState>).detail
      onState({ ...next, sessionId: next.sessionId ?? sessionId })
    }
    window.addEventListener('chat-test-state', update)
    const updateModels = () => onModelsChanged?.()
    window.addEventListener('chat-test-models', updateModels)
    return Object.assign(() => {
      window.removeEventListener('chat-test-state', update)
      window.removeEventListener('chat-test-models', updateModels)
    }, { setSession })
  }, [messages, modelSelections, modelUsages])
  return <ChatPage subscribe={subscribe} getModels={useModelApi ? undefined : modelConfigured ? getConfiguredModels : getModels}
    getWorkspaces={useWorkspaceApi ? undefined : modelConfigured ? getConfiguredWorkspaces : getEmptyWorkspaces}
    getSessions={useWorkspaceApi ? undefined : getSessions} />
}
