import { randomUUID } from 'node:crypto'
import { join } from 'node:path'
import { readCredentialFile, withCredentialFileLock, writeCredentialFile } from '@agent-learning/credentials'
import { builtInApps, type AppId } from './apps.js'

export type ProjectKey = { version: string; apiKey: string }
export type Binding = { authConfigId: string; accountId: string; credentialRef: string; keyVersion: string }
export type CloudSession = { id: string; keyVersion: string; credentialRef: string; authConfigId: string }
export type AppRecord = {
  binding?: Binding
  enabled: boolean
  activationVersion?: number
  session?: CloudSession
  pendingSessions?: CloudSession[]
  cleanup: CloudSession[]
  disconnectPending?: boolean
  requireAuthorization?: boolean
}
type ConnectorState = {
  format: 1
  userId: string
  project?: ProjectKey
  previousKeys: Record<string, string>
  apps: Partial<Record<AppId, AppRecord>>
}

const blank = (): ConnectorState => ({ format: 1, userId: 'si_' + randomUUID(), previousKeys: {}, apps: {} })
export const emptyApp = (): AppRecord => ({ enabled: false, cleanup: [] })
const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === 'object' && !Array.isArray(value)
const id = (value: unknown): value is string => typeof value === 'string' && /^[\w-]{1,200}$/.test(value)
const key = (value: unknown): value is string => typeof value === 'string' && /^[\x21-\x7e]{1,2048}$/.test(value)
const session = (value: unknown) => object(value) && id(value.id) && id(value.keyVersion) && id(value.credentialRef) && id(value.authConfigId)
const binding = (value: unknown) => object(value) && id(value.authConfigId) && id(value.accountId)
  && id(value.credentialRef) && id(value.keyVersion)
const optionalFlag = (value: unknown) => value === undefined || typeof value === 'boolean'
function validState(value: unknown): value is ConnectorState {
  return object(value) && value.format === 1 && id(value.userId) &&
    (value.project === undefined || object(value.project) && id(value.project.version) && key(value.project.apiKey)) &&
    object(value.previousKeys) && Object.entries(value.previousKeys).every(([version, apiKey]) => id(version) && key(apiKey)) &&
    object(value.apps) && Object.entries(value.apps).every(([appId, app]) => builtInApps.some(item => item.id === appId) &&
      object(app) && typeof app.enabled === 'boolean' && (app.binding === undefined || binding(app.binding)) &&
      (app.activationVersion === undefined || typeof app.activationVersion === 'number' &&
        Number.isSafeInteger(app.activationVersion) && app.activationVersion >= 0) &&
      (!app.enabled || !!app.binding) && (app.session === undefined || session(app.session)) &&
      (app.pendingSessions === undefined || Array.isArray(app.pendingSessions) && app.pendingSessions.every(session)) &&
      Array.isArray(app.cleanup) && app.cleanup.every(session) &&
      optionalFlag(app.disconnectPending) && optionalFlag(app.requireAuthorization))
}

export class AppConnectionStore {
  private readonly filename: string
  state = blank()

  constructor(directory: string) {
    this.filename = join(directory, 'app-connections.json')
  }

  async load() {
    this.state = await this.read() ?? this.state
  }

  get(app: AppId): AppRecord {
    return this.state.apps[app] ?? emptyApp()
  }

  projectKey(version: string): string | undefined {
    return this.state.project?.version === version ? this.state.project.apiKey
      : Object.hasOwn(this.state.previousKeys, version) ? this.state.previousKeys[version] : undefined
  }

  async update(change: (state: ConnectorState) => boolean, afterCommit?: () => void) {
    let committed = false
    try {
      await withCredentialFileLock(this.filename, async () => {
        const state = await this.read() ?? this.state
        const draft = structuredClone(state)
        if (!change(draft)) return
        const retained = new Set(Object.values(draft.apps).flatMap(app =>
          [app.binding?.keyVersion, app.session?.keyVersion, ...app.cleanup.map(item => item.keyVersion),
            ...(app.pendingSessions ?? []).map(item => item.keyVersion)]))
        for (const version of Object.keys(draft.previousKeys)) {
          if (!retained.has(version)) delete draft.previousKeys[version]
        }
        await writeCredentialFile(this.filename, JSON.stringify(draft) + '\n')
        this.state = draft
        committed = true
        afterCommit?.()
      })
    } catch (error) {
      if (!committed) throw error
    }
  }

  async setKey(apiKey: string, interrupted: Iterable<AppId>) {
    if (!key(apiKey)) throw new Error('请输入有效的 Composio 项目 API Key。')
    let changed = false
    await this.update(state => {
      if (state.project?.apiKey === apiKey) return false
      if (state.project) state.previousKeys[state.project.version] = state.project.apiKey
      state.project = { version: randomUUID(), apiKey }
      for (const app of interrupted) {
        const record = state.apps[app] ??= emptyApp()
        if (!record.binding) record.requireAuthorization = true
      }
      changed = true
      return true
    })
    return changed
  }

  private async read(): Promise<ConnectorState | undefined> {
    const contents = await readCredentialFile(this.filename)
    if (contents === undefined) return
    let parsed: unknown
    try { parsed = JSON.parse(contents) } catch { /* Report the fixed local error below. */ }
    if (!validState(parsed)) throw new Error('本机应用连接配置无效。')
    return parsed
  }
}
