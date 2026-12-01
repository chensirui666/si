import { readFileSync } from 'node:fs'

const logo = readFileSync(new URL('../si-mark.png', import.meta.url))
const logoPath = '/oauth/si-mark.png'
const publicCache = { 'Cache-Control': 'public, max-age=300' }

export default {
  fetch(request) {
    const url = new URL(request.url)
    const match = /^\/oauth\/(?:([A-Za-z0-9_-]{12})\/)?client\.json$/.exec(url.pathname)
    const host = process.env.VERCEL_PROJECT_PRODUCTION_URL
    if ((!match && url.pathname !== logoPath) || !host || url.host !== host || url.href !== url.origin + url.pathname) {
      return new Response(null, { status: 404 })
    }
    if (request.method !== 'GET') return new Response(null, { status: 405, headers: { Allow: 'GET' } })

    if (url.pathname === logoPath) return new Response(logo, { headers: { ...publicCache, 'Content-Type': 'image/png' } })

    const callback = 'http://127.0.0.1/api/mcp/oauth/callback'
    return Response.json({
      // Vercel terminates TLS before invoking this function.
      client_id: `https://${host}${url.pathname}`,
      client_name: 'SI',
      logo_uri: `https://${host}${logoPath}`,
      application_type: 'native',
      redirect_uris: [match[1] ? `${callback}/${match[1]}` : callback],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'none',
    }, { headers: publicCache })
  },
}
