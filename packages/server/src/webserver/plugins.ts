import { McpSettingsError, type PluginManager } from '@agent-learning/coding-agent'
import { isSettingsObject } from '../settings-file.js'

const pluginPath = '/api/plugins'
const skillPath = '/api/skills'
const pluginId = '[a-z0-9][a-z0-9.-]{0,127}'
const pluginAction = new RegExp(`^${pluginPath}/(${pluginId})(?:/(install|update|enabled)|/mcp/([A-Za-z0-9_.-]{1,128})/prepare)?$`)
const skillAction = /^\/api\/skills\/([a-f0-9]{64})(?:\/(enabled|icon))?$/
const pluginAsset = new RegExp(`^${pluginPath}/(${pluginId})/assets/(logo|logo-dark|composer-icon)$`)
type ImageResponse = { status: 200; body: Buffer; contentType: string }
type JsonResponse = { status: number; body: unknown; contentType?: never }


export function isPluginSettingsPath(path: string): boolean {
  return path === pluginPath || path.startsWith(pluginPath + '/') || path.startsWith(skillPath + '/')
}

async function readEnabled(readJson: () => Promise<unknown>): Promise<boolean> {
  const input = await readJson()
  if (!isSettingsObject(input) || Object.keys(input).length !== 1 || typeof input.enabled !== 'boolean') {
    throw new McpSettingsError('请提交有效的启停状态。')
  }
  return input.enabled
}

export async function handlePluginSettings(manager: PluginManager, path: string, method: string | undefined,
  readJson: () => Promise<unknown>): Promise<JsonResponse | ImageResponse> {
  if (method === 'GET') {
    if (path === pluginPath) return { status: 200, body: { plugins: await manager.listPlugins() } }
    if (path === skillPath + '/personal') return { status: 200, body: { skills: await manager.personalSkills() } }
    const asset = pluginAsset.exec(path)
    const variant = asset?.[2]
    if (asset && (variant === 'logo' || variant === 'logo-dark' || variant === 'composer-icon')) {
      const image = await manager.pluginImage(asset[1]!, variant)
      if (image) return { status: 200, body: image.bytes, contentType: image.contentType }
      return { status: 404, body: { error: '未找到插件图标。' } }
    }
  }
  const skill = skillAction.exec(path)
  if (skill) {
    if (!skill[2] && method === 'GET') return { status: 200, body: await manager.skill(skill[1]!) }
    if (skill[2] === 'icon' && method === 'GET') {
      const image = await manager.skillImage(skill[1]!)
      if (image) return { status: 200, body: image.bytes, contentType: image.contentType }
      return { status: 404, body: { error: '未找到 Skill 图标。' } }
    }
    if (skill[2] === 'enabled' && method === 'PUT') {
      return { status: 200, body: await manager.setSkillEnabled(skill[1]!, await readEnabled(readJson)) }
    }
  }
  const plugin = pluginAction.exec(path)
  if (plugin) {
    const id = plugin[1]!
    const action = plugin[2]
    const component = plugin[3]
    if (!action && !component && method === 'DELETE') return { status: 200, body: await manager.uninstall(id) }
    if (action === 'install' && method === 'POST') return { status: 202, body: { plugin: await manager.install(id) } }
    if (action === 'update' && method === 'POST') return { status: 202, body: { plugin: await manager.update(id) } }
    if (action === 'enabled' && method === 'PUT') return { status: 200, body: { plugin: await manager.setEnabled(id, await readEnabled(readJson)) } }
    if (component && method === 'POST') {
      const input = await readJson()
      if (!isSettingsObject(input) || Object.keys(input).some(key => key !== 'confirm' && key !== 'token')
        || (input.confirm !== undefined && typeof input.confirm !== 'boolean')
        || (input.token !== undefined && typeof input.token !== 'string')) throw new McpSettingsError('请提交有效的 MCP 设置。')
      return { status: 202, body: { plugin: await manager.prepareComponent(id, component, {
        confirm: typeof input.confirm === 'boolean' ? input.confirm : undefined,
        token: typeof input.token === 'string' ? input.token : undefined,
      }) } }
    }
  }
  return { status: 404, body: { error: '未找到插件或 Skill 设置入口。' } }
}
