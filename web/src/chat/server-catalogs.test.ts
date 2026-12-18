import { createElement, StrictMode } from 'react'
import { act, fireEvent, render, renderHook, screen } from '@testing-library/react'
import { afterEach, beforeEach, expect, it, vi } from 'vitest'
import type { ModelDiscovery } from '@agent-learning/model'
import type { McpServerView, PluginView, SessionSummary } from '@agent-learning/server/protocol'
import { ChatPage } from '../pages/ChatPage'
import { writePageLocation } from '../pages/page-location'
import * as client from './client'
import { writeFirstSend } from './drafts'
import { useServerCatalogs } from './server-catalogs'
import { initialState, type Subscribe, type Subscription } from './state'

const models: ModelDiscovery = {
  configVersion: 'current', providers: [], defaultSelection: { provider: 'deepseek', modelId: 'flash' },
  models: [{ id: 'flash', name: 'Flash', provider: 'deepseek', api: 'openai-completions', contextWindow: 8192, maxTokens: 1024 }],
}
const workspaces = { workspaces: [{ id: 'w', name: 'Workspace', path: '/tmp/w', available: true }] }
const webSettings = { searchProvider: 'tavily', fetchProvider: 'tavily', providers: [] }
const session: SessionSummary = { id: 's', workspaceId: 'w', name: 'Session', createdAt: '2026-12-17T00:00:00Z' }
const server: McpServerView = {
  id: 'a', name: 'A', enabled: true, hasCredential: false, status: 'connected', tools: [],
  transport: 'stdio', command: 'example', args: [], cwd: '/tmp',
}
const plugin: PluginView = {
  id: 'plugin', name: 'Plugin', description: '', available: true, installed: true, enabled: true,
  source: { kind: 'local', path: 'plugins/example', revision: 'v1' }, skills: [], mcp: [], connectors: [],
}

beforeEach(() => {
  vi.spyOn(client, 'getModels').mockResolvedValue(models)
  vi.spyOn(client, 'getWorkspaces').mockResolvedValue(workspaces)
  vi.spyOn(client, 'getWebSettings').mockResolvedValue(webSettings)
  vi.spyOn(client, 'getDefaultPermission').mockResolvedValue('normal')
  vi.spyOn(client, 'getSessions').mockResolvedValue([])
  vi.spyOn(client, 'getMcpServers').mockResolvedValue([])
  vi.spyOn(client, 'getPlugins').mockResolvedValue([])
  vi.spyOn(client, 'getSchedules').mockResolvedValue([])
})

afterEach(() => {
  vi.restoreAllMocks()
  localStorage.clear()
  sessionStorage.clear()
})

function catalogs(isPluginsActive = () => false) {
  return renderHook(() => useServerCatalogs({ isPluginsActive }))
}

it('完整应用工作区和网页设置会清错并后台刷新，被替代的核对请求不返回旧值', async () => {
  const { result } = catalogs()
  const { refreshWorkspaces, refreshWebSettings, applyWorkspaces, applyWebSettings } = result.current
  vi.mocked(client.getWorkspaces).mockRejectedValueOnce(new Error('offline'))
  vi.mocked(client.getWebSettings).mockRejectedValueOnce(new Error('offline'))
  await act(async () => { await Promise.all([refreshWorkspaces(), refreshWebSettings()]) })
  expect(result.current.workspaceError?.key).toBe('chat.workspaceReadFailed')
  expect(result.current.webSettingsError?.key).toBe('chat.webSettingsReadFailed')

  const saved = { workspaces: [] }
  const settings = { ...webSettings, searchProvider: 'updated' }
  const oldWorkspace = refreshWorkspaces({ requireCurrent: true })
  const oldSettings = refreshWebSettings({ requireCurrent: true })
  act(() => { applyWorkspaces(saved); applyWebSettings(settings) })
  expect(result.current.workspaces).toBe(saved)
  expect(result.current.webSettings).toBe(settings)
  expect(result.current.workspaceError).toBeNull()
  expect(result.current.webSettingsError).toBeNull()
  await act(async () => {
    expect(await Promise.all([oldWorkspace, oldSettings])).toEqual([undefined, undefined])
  })
  expect(client.getWorkspaces).toHaveBeenCalledTimes(3)
  expect(client.getWebSettings).toHaveBeenCalledTimes(3)
  expect(result.current.workspaces).toBe(workspaces)
  expect(result.current.webSettings).toBe(webSettings)
})

it('默认权限清空后重新读取，过期核对与普通读取各自保留返回约定', async () => {
  const { result } = catalogs()
  const { refreshPermission, resetPermission } = result.current
  await act(async () => { expect(await refreshPermission({ requireCurrent: true })).toBe('normal') })
  const read = refreshPermission()
  const confirm = refreshPermission({ requireCurrent: true })
  vi.mocked(client.getDefaultPermission).mockResolvedValueOnce('read-only')
  act(resetPermission)
  expect(result.current.defaultPermission).toBeNull()
  await act(async () => { expect(await Promise.all([read, confirm])).toEqual(['normal', undefined]) })
  expect(result.current.defaultPermission).toBe('read-only')
})

it('模型变更同步更新发送时读取的值，旧响应失效，刷新失败仍保留设置页目录', async () => {
  const { result } = catalogs()
  const { refreshModels, applyModels, discoveryRef, refreshChangedSelection } = result.current
  const saved = { ...models, configVersion: 'saved' }
  const old = refreshModels()
  vi.mocked(client.getModels).mockRejectedValue(new Error('offline'))
  await act(async () => {
    applyModels(saved)
    expect(discoveryRef.current).toBe(saved)
    expect(await old).toBeUndefined()
  })
  expect(result.current.modelError?.key).toBe('model.loadFailed')
  expect(result.current.discovery).toBe(saved)
  await act(async () => {
    refreshChangedSelection()
    expect(discoveryRef.current).toBeNull()
  })
  expect(result.current.discovery).toBeNull()
  expect(result.current.settingsDiscovery).toBe(saved)
})

it('插件、MCP 和会话局部更新使旧读取失效，保留错误且不额外请求或提前标记会话目录已加载', async () => {
  const { result } = catalogs()
  const { refreshPluginCatalog, refreshMcpServers, refreshSessions, applyPlugin, removeMcpServer, appendSession } = result.current
  const other = { ...server, id: 'b' }
  vi.mocked(client.getMcpServers).mockResolvedValueOnce([server, other])
  await act(async () => { await refreshMcpServers() })
  const failure = new Error('offline')
  vi.mocked(client.getPlugins).mockRejectedValueOnce(failure)
  vi.mocked(client.getMcpServers).mockRejectedValueOnce(failure)
  vi.mocked(client.getSessions).mockRejectedValueOnce(failure)
  await act(async () => { await Promise.all([refreshPluginCatalog(), refreshMcpServers(), refreshSessions()]) })
  const updated = { ...plugin, enabled: false }
  const extra = { ...plugin, id: 'extra' }
  await act(async () => {
    const reads = [refreshPluginCatalog(), refreshMcpServers(), refreshSessions()]
    applyPlugin(plugin)
    applyPlugin(extra)
    applyPlugin(updated)
    removeMcpServer(server.id)
    appendSession(session)
    appendSession({ ...session, name: 'Duplicate' })
    await Promise.all(reads)
  })
  expect(result.current.plugins).toEqual([updated, extra])
  expect(result.current.mcpServers).toEqual([other])
  expect(result.current.sessions).toEqual([session])
  expect(result.current.pluginError?.key).toBe('plugins.readFailed')
  expect(result.current.mcpError?.key).toBe('mcp.readFailed')
  expect(result.current.listError?.key).toBe('chat.sessionListReadFailed')
  expect(client.getPlugins).toHaveBeenCalledTimes(2)
  expect(client.getMcpServers).toHaveBeenCalledTimes(3)
  expect(client.getSessions).toHaveBeenCalledTimes(2)
  expect(result.current.sessionDirectoryLoaded).toBe(false)
  await act(async () => { await refreshSessions() })
  expect(result.current.sessionDirectoryLoaded).toBe(true)
  expect(result.current.listError).toBeNull()
  expect(result.current.scheduleRevision).toBe(0)
})

it('切换插件页保留通知引用，进入页面只读取目录，隐藏时通知与重连只刷新 MCP 和技能', async () => {
  let active = false
  const { result, rerender } = catalogs(() => active)
  const { notifications, refreshPlugins } = result.current
  await act(async () => { notifications.onMcpSettingsChanged() })
  expect(client.getPlugins).not.toHaveBeenCalled()
  expect(result.current.skillRevision).toBe(1)
  active = true
  rerender()
  await act(async () => { refreshPlugins() })
  expect(result.current.skillRevision).toBe(1)
  await act(async () => { notifications.onMcpSettingsChanged() })
  expect(client.getPlugins).toHaveBeenCalledTimes(2)
  active = false
  rerender()
  await act(async () => { notifications.onReady() })
  expect(client.getPlugins).toHaveBeenCalledTimes(2)
  expect(client.getMcpServers).toHaveBeenCalledTimes(4)
  expect(result.current.skillRevision).toBe(3)
  expect(result.current.notifications).toBe(notifications)
  expect(result.current.refreshPlugins).toBe(refreshPlugins)
})

it('清理订阅时七类未完成的读取全部失效，迟到的错误也不写入', async () => {
  const { result } = catalogs(() => true)
  const { notifications } = result.current
  vi.mocked(client.getWebSettings).mockRejectedValueOnce(new Error('stale'))
  await act(async () => {
    notifications.onReady()
    notifications.invalidateAll()
  })
  expect(result.current).toMatchObject({
    discovery: null, settingsDiscovery: null, workspaces: null, webSettings: null, webSettingsError: null,
    sessions: null, sessionDirectoryLoaded: false, mcpServers: null, plugins: null, defaultPermission: null,
  })
})

it('StrictMode 重订阅后忽略上一轮模型响应，最终卸载停止当前订阅', async () => {
  let resolveOld!: (value: ModelDiscovery) => void
  vi.mocked(client.getModels).mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
  const stops: Subscription[] = []
  const subscribe = vi.fn<Subscribe>(() => {
    const stop = Object.assign(vi.fn(), { setSession: vi.fn() })
    stops.push(stop)
    return stop
  })
  const view = render(createElement(StrictMode, null, createElement(ChatPage, { subscribe })))
  await screen.findByText('Flash')
  expect(subscribe).toHaveBeenCalledTimes(2)
  expect(stops[0]).toHaveBeenCalledTimes(1)
  expect(stops[1]).not.toHaveBeenCalled()
  await act(async () => { resolveOld({ ...models, models: [] }) })
  expect(screen.getByRole('combobox', { name: '模型' })).toHaveTextContent('Flash')
  view.unmount()
  expect(stops[0]).toHaveBeenCalledTimes(1)
  expect(stops[1]).toHaveBeenCalledTimes(1)
})

it('StrictMode 清理首轮订阅后，第二轮尚未 ready 时丢弃迟到的 MCP 目录', async () => {
  let resolveOld!: (servers: McpServerView[]) => void
  let resolveCurrent!: (servers: McpServerView[]) => void
  vi.mocked(client.getMcpServers)
    .mockReturnValueOnce(new Promise(resolve => { resolveOld = resolve }))
    .mockReturnValueOnce(new Promise(resolve => { resolveCurrent = resolve }))
  const subscribe = vi.fn<Subscribe>(() => Object.assign(vi.fn(), { setSession: vi.fn() }))
    .mockImplementationOnce(onState => Object.assign(vi.fn(), {
      setSession: () => onState({ ...initialState, connection: 'ready' }),
    }))
  render(createElement(StrictMode, null, createElement(ChatPage, { subscribe })))
  expect(subscribe).toHaveBeenCalledTimes(2)
  expect(client.getMcpServers).toHaveBeenCalledTimes(1)
  await act(async () => { resolveOld([{ ...server, id: 'stale', name: '旧服务' }]) })

  // 进入插件页会再次读取 MCP，先挂起这次读取，避免新结果掩盖旧响应。
  fireEvent.keyDown(screen.getByRole('combobox', { name: '内容区' }), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { name: '插件' }))
  fireEvent.click(await screen.findByRole('button', { name: '插件设置' }))
  fireEvent.click(screen.getByRole('tab', { name: 'MCP' }))
  expect(client.getMcpServers).toHaveBeenCalledTimes(2)
  const panel = screen.getByRole('tabpanel', { name: 'MCP' })
  expect(panel).not.toHaveTextContent('旧服务')
  await act(async () => { resolveCurrent([{ ...server, name: '当前服务' }]) })
  expect(panel).toHaveTextContent('当前服务')
})

it('首次连接和每次恢复只刷新一次，切到插件页后沿用原订阅与最新页面状态', async () => {
  const stop = Object.assign(vi.fn(), { setSession: vi.fn() })
  const subscribe = vi.fn<Subscribe>(() => stop)
  render(createElement(ChatPage, { subscribe }))
  const [onState, , , , , , , onMcpSettingsChanged] = subscribe.mock.calls[0]
  for (const load of [client.getModels, client.getWorkspaces, client.getWebSettings, client.getSessions, client.getDefaultPermission]) {
    expect(load).toHaveBeenCalledBefore(subscribe)
  }
  expect(subscribe).toHaveBeenCalledBefore(stop.setSession)
  expect(client.getMcpServers).not.toHaveBeenCalled()
  const ready = { ...initialState, connection: 'ready' as const }
  await act(async () => { onState(ready); onState(ready) })
  expect(client.getModels).toHaveBeenCalledTimes(2)
  expect(client.getMcpServers).toHaveBeenCalledTimes(1)
  expect(client.getPlugins).not.toHaveBeenCalled()

  fireEvent.keyDown(screen.getByRole('combobox', { name: '内容区' }), { key: 'ArrowDown' })
  fireEvent.click(await screen.findByRole('option', { name: '插件' }))
  await screen.findByRole('combobox', { name: '内容区' })
  expect(client.getPlugins).toHaveBeenCalledTimes(1)
  expect(client.getMcpServers).toHaveBeenCalledTimes(2)
  await act(async () => {
    onMcpSettingsChanged?.()
    onState({ ...initialState, connection: 'disconnected' })
    onState(initialState)
    onState(ready)
    onState(ready)
  })
  expect(client.getPlugins).toHaveBeenCalledTimes(3)
  expect(client.getMcpServers).toHaveBeenCalledTimes(4)
  expect(client.getModels).toHaveBeenCalledTimes(3)
  expect(subscribe).toHaveBeenCalledTimes(1)
  expect(stop).not.toHaveBeenCalled()
})

it('会话活动通知只读会话列表，会话目录变更还会刷新当前定时任务', async () => {
  writePageLocation({ section: 'scheduled', homeSessionId: null })
  const subscribe = vi.fn<Subscribe>(() => Object.assign(vi.fn(), { setSession: vi.fn() }))
  render(createElement(ChatPage, { subscribe }))
  const [, , , , onSessionsChanged, , , , onSessionActivityChanged] = subscribe.mock.calls[0]
  await act(async () => { onSessionActivityChanged?.() })
  expect(client.getSessions).toHaveBeenCalledTimes(2)
  expect(client.getSchedules).toHaveBeenCalledTimes(1)
  await act(async () => { onSessionsChanged?.() })
  expect(client.getSessions).toHaveBeenCalledTimes(3)
  expect(client.getSchedules).toHaveBeenCalledTimes(2)
  expect(subscribe).toHaveBeenCalledTimes(1)
})

it.each([undefined, 'schedule'] as const)('首发来源 %s 遇到 model_selection_changed 时仅普通聊天清空模型', async source => {
  writeFirstSend({ workspaceId: 'w', clientMessageId: 'first', modelId: 'flash', text: 'Hello' }, source)
  const subscribe: Subscribe = onState => Object.assign(vi.fn(), {
    setSession: () => onState({ ...initialState, connection: 'ready' }),
  })
  const startSession = vi.fn().mockRejectedValue(Object.assign(new Error('changed'), { status: 409, code: 'model_selection_changed' }))
  render(createElement(ChatPage, { subscribe, startSession }))
  const retry = await screen.findByRole('button', { name: '重试首次发送' })
  const picker = await screen.findByLabelText('模型')
  expect(picker).toHaveTextContent('Flash')
  vi.mocked(client.getModels).mockReturnValueOnce(new Promise(() => {}))
  await act(async () => { fireEvent.click(retry) })
  expect(startSession).toHaveBeenCalledTimes(1)
  expect(client.getModels).toHaveBeenCalledTimes(3)
  expect(picker).toHaveTextContent(source === 'schedule' ? 'Flash' : '正在查询模型')
})
