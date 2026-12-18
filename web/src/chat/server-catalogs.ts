import { useCallback, useMemo, useRef, useState } from 'react'
import type { ModelDiscovery } from '@agent-learning/model'
import type { PluginView, SessionSummary } from '@agent-learning/server/protocol'
import { errorNotice, type Notice } from '../i18n/messages'
import {
  getDefaultPermission as queryDefaultPermission, getMcpServers, getModels as queryModels,
  getPlugins, getSessions as querySessions, getWebSettings, getWorkspaces as queryWorkspaces,
} from './client'

function useServerView<T>(load: () => Promise<T>, failure: Notice['key'], onLoaded?: () => void) {
  const [view, setView] = useState<T | null>(null)
  const [error, setError] = useState<Notice | null>(null)
  const version = useRef(0)
  const invalidate = useCallback(() => { version.current++ }, [])
  const apply = useCallback((value: T) => {
    invalidate()
    setView(value)
    setError(null)
  }, [invalidate])
  const refresh = useCallback(async ({ requireCurrent }: { requireCurrent?: boolean } = {}) => {
    const request = ++version.current
    try {
      const value = await load()
      if (request === version.current) {
        apply(value)
        onLoaded?.()
      } else if (requireCurrent) return
      return value
    } catch (error) {
      if (request !== version.current) return
      setError(errorNotice(failure, error))
    }
  }, [apply, failure, load, onLoaded])
  const applyAndRefresh = useCallback((value: T) => {
    apply(value)
    void refresh()
  }, [apply, refresh])
  // A local edit supersedes older reads, but cannot confirm the whole directory.
  const update = useCallback((change: (current: T | null) => T | null) => {
    invalidate()
    setView(change)
  }, [invalidate])
  return { view, error, applyAndRefresh, refresh, invalidate, update }
}

type CatalogOptions = {
  isPluginsActive: () => boolean
  getModels?: typeof queryModels
  getWorkspaces?: typeof queryWorkspaces
  getSessions?: typeof querySessions
  getDefaultPermission?: typeof queryDefaultPermission
}

export function useServerCatalogs({
  isPluginsActive, getModels = queryModels, getWorkspaces = queryWorkspaces,
  getSessions = querySessions, getDefaultPermission = queryDefaultPermission,
}: CatalogOptions) {
  const [discovery, setDiscovery] = useState<ModelDiscovery | null>(null)
  const discoveryRef = useRef(discovery)
  const settingsDiscovery = useRef<ModelDiscovery | null>(null)
  const [modelError, setModelError] = useState<Notice | null>(null)
  const requestVersion = useRef(0)
  const invalidateModels = useCallback(() => { requestVersion.current++ }, [])
  const receiveModels = useCallback((result: ModelDiscovery | null) => {
    discoveryRef.current = result
    if (result) settingsDiscovery.current = result
    setDiscovery(result)
  }, [])
  const refreshModels = useCallback(async () => {
    const version = ++requestVersion.current
    try {
      const result = await getModels()
      if (version !== requestVersion.current) return
      receiveModels(result)
      setModelError(null)
      return result
    } catch (error) {
      if (version !== requestVersion.current) return
      setModelError(errorNotice('model.loadFailed', error))
    }
  }, [getModels, receiveModels])
  const applyModels = useCallback((result: ModelDiscovery) => {
    invalidateModels()
    receiveModels(result)
    setModelError(null)
    void refreshModels()
  }, [invalidateModels, receiveModels, refreshModels])
  const refreshChangedSelection = useCallback((source?: 'schedule') => {
    if (source !== 'schedule') receiveModels(null)
    void refreshModels()
  }, [receiveModels, refreshModels])

  const { view: workspaces, error: workspaceError, applyAndRefresh: applyWorkspaces, refresh: refreshWorkspaces, invalidate: invalidateWorkspaces } =
    useServerView(getWorkspaces, 'chat.workspaceReadFailed')
  const { view: webSettings, error: webSettingsError, applyAndRefresh: applyWebSettings, refresh: refreshWebSettings, invalidate: invalidateWebSettings } =
    useServerView(getWebSettings, 'chat.webSettingsReadFailed')
  const { view: defaultPermission, error: permissionReadError, refresh: refreshPermission, invalidate: invalidatePermission, update: updatePermission } =
    useServerView(getDefaultPermission, 'permission.readFailed')
  const resetPermission = useCallback(() => {
    updatePermission(() => null)
    void refreshPermission()
  }, [updatePermission, refreshPermission])

  const { view: mcpServers, error: mcpError, refresh: refreshMcpServers, invalidate: invalidateMcpServers, update: updateMcpServers } =
    useServerView(getMcpServers, 'mcp.readFailed')
  const { view: plugins, error: pluginError, refresh: refreshPluginCatalog, invalidate: invalidatePluginCatalog, update: updatePlugins } =
    useServerView(getPlugins, 'plugins.readFailed')
  const [skillRevision, setSkillRevision] = useState(0)
  const invalidateSkills = useCallback(() => setSkillRevision(revision => revision + 1), [])
  const applyPlugin = useCallback((next: PluginView) => {
    updatePlugins(current => current?.some(plugin => plugin.id === next.id)
      ? current.map(plugin => plugin.id === next.id ? next : plugin)
      : [...(current ?? []), next])
  }, [updatePlugins])
  const removeMcpServer = useCallback((id: string) => {
    updateMcpServers(servers => servers?.filter(server => server.id !== id) ?? null)
  }, [updateMcpServers])
  const refreshPlugins = useCallback(() => {
    void refreshMcpServers()
    if (isPluginsActive()) void refreshPluginCatalog()
  }, [refreshMcpServers, refreshPluginCatalog, isPluginsActive])
  const onMcpSettingsChanged = useCallback(() => {
    refreshPlugins()
    invalidateSkills()
  }, [refreshPlugins, invalidateSkills])

  const [scheduleRevision, setScheduleRevision] = useState(0)
  const [sessionDirectoryLoaded, setSessionDirectoryLoaded] = useState(false)
  const markSessionDirectoryLoaded = useCallback(() => setSessionDirectoryLoaded(true), [])
  const { view: sessions, error: listError, refresh: refreshSessions, invalidate: invalidateSessions, update: updateSessions } =
    useServerView(getSessions, 'chat.sessionListReadFailed', markSessionDirectoryLoaded)
  const appendSession = useCallback((created: SessionSummary) => {
    updateSessions(previous => previous?.some(item => item.id === created.id) ? previous : [...previous ?? [], created])
  }, [updateSessions])
  const refreshSessionDirectory = useCallback(() => {
    void refreshSessions()
    setScheduleRevision(value => value + 1)
  }, [refreshSessions])

  const notifications = useMemo(() => ({
    loadInitial() {
      void refreshModels()
      void refreshWorkspaces()
      void refreshWebSettings()
      void refreshSessions()
      void refreshPermission()
    },
    onReady() {
      void refreshModels()
      void refreshWorkspaces()
      void refreshWebSettings()
      onMcpSettingsChanged()
      refreshSessionDirectory()
      void refreshPermission()
    },
    onModelsChanged: refreshModels,
    onWorkspacesChanged: refreshWorkspaces,
    onWebSettingsChanged: refreshWebSettings,
    onSessionsChanged: refreshSessionDirectory,
    onPermissionSettingsChanged: refreshPermission,
    onMcpSettingsChanged,
    refreshSessions,
    invalidateAll() {
      invalidateModels()
      invalidateWorkspaces()
      invalidateWebSettings()
      invalidateMcpServers()
      invalidatePluginCatalog()
      invalidateSessions()
      invalidatePermission()
    },
  }), [
    refreshModels, refreshWorkspaces, refreshWebSettings, refreshSessions, refreshPermission,
    onMcpSettingsChanged, refreshSessionDirectory, invalidateModels, invalidateWorkspaces,
    invalidateWebSettings, invalidateMcpServers, invalidatePluginCatalog, invalidateSessions, invalidatePermission,
  ])

  return {
    notifications,
    discovery, discoveryRef, settingsDiscovery: discovery ?? settingsDiscovery.current, modelError,
    refreshModels, applyModels, refreshChangedSelection,
    workspaces, workspaceError, refreshWorkspaces, applyWorkspaces,
    webSettings, webSettingsError, refreshWebSettings, applyWebSettings,
    defaultPermission, permissionReadError, refreshPermission, resetPermission,
    mcpServers, mcpError, refreshMcpServers, removeMcpServer,
    plugins, pluginError, refreshPluginCatalog, applyPlugin, refreshPlugins, skillRevision, invalidateSkills,
    sessions, listError, refreshSessions, appendSession, sessionDirectoryLoaded, refreshSessionDirectory, scheduleRevision,
  }
}
