import { getAuth } from '@/lib/auth'
import { env } from '@/lib/env'
import { finishProxyOAuth, upstreamCallbackUri } from '@/lib/mcp-proxy/oauth'
import { href, MCP_PROXY_OAUTH_CALLBACK } from '@/lib/prefix'

export const dynamic = 'force-dynamic'
const headers = { 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Robots-Tag': 'noindex' }

export async function GET(request: Request) {
  try {
    const auth = await getAuth().api.getSession({ headers: request.headers })
    if (auth?.user.twoFactorEnabled) {
      const redirectUri = upstreamCallbackUri(env().BASE_URL, MCP_PROXY_OAUTH_CALLBACK)
      const result = await finishProxyOAuth(new URL(request.url).searchParams, auth.user.id, auth.session.id, redirectUri)
      if (result) {
        const next = new URL(href('/admin/mcp-proxy'), redirectUri)
        next.searchParams.set('source', result.alias)
        next.searchParams.set('oauth', result.connected ? 'connected' : 'failed')
        return new Response(null, { status: 303, headers: { ...headers, Location: next.href } })
      }
    }
  } catch {
    // Do not log the request URL (OAuth code and state).
  }
  return new Response('OAuth callback unavailable. Restart the connection from MCP Proxy.', { status: 400, headers })
}
