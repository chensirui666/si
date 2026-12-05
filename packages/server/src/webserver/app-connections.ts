import { builtInApps, type AppConnections } from '@agent-learning/coding-agent'
import { isSettingsObject } from '../settings-file.js'

const appsPath = '/api/app-connections'
const keyPath = '/api/settings/composio'
const attemptIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i
const invalid = { status: 400, body: { error: '应用连接请求无效。' } }
const missing = { status: 404, body: { error: '未找到应用连接入口。' } }

export function isAppConnectionPath(path: string) {
  return path === keyPath || path === appsPath || path.startsWith(appsPath + '/')
}

export async function handleAppConnections(manager: AppConnections, path: string, method: string | undefined,
  readJson: () => Promise<unknown>): Promise<{ status: number; body: unknown }> {
  const ok = (body: unknown) => ({ status: 200, body })
  if (path === keyPath) {
    if (method === 'GET') return ok(manager.settings())
    if (method !== 'PUT') return missing
    const body = await readJson()
    if (!isSettingsObject(body) || Object.keys(body).length !== 1 || typeof body.apiKey !== 'string'
      || !/^[\x21-\x7e]{1,2048}$/.test(body.apiKey.trim())) return invalid
    return ok(await manager.setKey(body.apiKey))
  }
  if (path === appsPath && method === 'GET') return ok({ apps: manager.list() })
  const [, id, action, extra] = path.slice(appsPath.length).split('/')
  const app = builtInApps.find(item => item.id === id)
  if (!app || method !== 'POST' || extra !== undefined) return missing
  const body = await readJson()
  if (!isSettingsObject(body)) return invalid
  if (action === 'connect' || action === 'cancel' || action === 'authorization-closed') {
    const { attemptId, replaceAccount } = body
    if (typeof attemptId !== 'string' || !attemptIdPattern.test(attemptId)
      || Object.keys(body).some(key => key !== 'attemptId' && !(key === 'replaceAccount' && action === 'connect' && replaceAccount === true))) return invalid
    if (action === 'connect') return ok(await manager.connect(app, attemptId, replaceAccount === true))
    if (action === 'authorization-closed') return ok({ app: manager.authorizationClosed(app, attemptId) })
    return ok(await manager.cancel(app, attemptId))
  }
  if (Object.keys(body).length) return invalid
  if (action === 'disable') return ok({ app: await manager.disable(app) })
  if (action === 'disconnect') return ok({ app: await manager.disconnect(app) })
  if (action === 'retry-cleanup') return ok({ app: await manager.retryCleanup(app) })
  return missing
}
