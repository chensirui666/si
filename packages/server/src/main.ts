import { WebServer } from './webserver/index.js'
import { defaultPort, parseServerPort, portFallbackNotice } from './webserver/listen.js'

try {
  const port = parseServerPort(process.env.AGENT_LEARNING_SERVER_PORT)
  const server = new WebServer({
    port,
    browserSecretPath: process.env.AGENT_LEARNING_BROWSER_AUTH_FILE,
    modelAuthPath: process.env.AGENT_LEARNING_MODEL_AUTH_FILE,
    modelsConfigPath: process.env.AGENT_LEARNING_MODELS_CONFIG_FILE,
    ...(process.env.AGENT_LEARNING_MIGRATE_LEGACY_MODELS === '1' && { migrateLegacyModelProviders: true }),
    sessionPath: process.env.AGENT_LEARNING_SESSION_FILE,
    mcpClientMetadataBaseUrl: process.env.AGENT_LEARNING_MCP_CLIENT_METADATA_BASE_URL ?? 'https://si-mcp-identity.vercel.app/oauth',
  })
  const started = await server.start()
  const actualPort = Number(new URL(started.url).port)
  if (actualPort > defaultPort && (port === undefined || process.env.AGENT_LEARNING_DEV_PORT_FALLBACK === String(actualPort))) {
    console.log(portFallbackNotice(actualPort))
  }
  console.log(`打开聊天：${started.authUrl}`)
  let closing = false
  const close = () => {
    if (closing) return
    closing = true
    void server.close().catch(() => { console.error('退出时资源清理失败。'); process.exitCode = 1 })
  }
  process.on('SIGINT', close)
  process.on('SIGTERM', close)
} catch (error) {
  console.error(`服务启动失败：${error instanceof Error ? error.message : String(error)}`)
  process.exitCode = 1
}
