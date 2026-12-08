import { lookup } from 'node:dns/promises'
import { BlockList, isIP } from 'node:net'
import { addAbortListener } from 'node:events'
import type { ToolRuntime } from './tool-runtime.js'
import type { JsonObject } from '@agent-learning/model'

export type WebSearchHit = { title: string; url: string; description: string }
export type WebFetchPage = { url: string; title?: string } & ({ content: string; error?: never } | { content?: never; error: string })
export type WebProvider = {
  id: string
  name: string
  search?(query: string, limit: number, signal: AbortSignal): Promise<WebSearchHit[]>
  fetch?(urls: string[], signal: AbortSignal): Promise<WebFetchPage[]>
}

type WebToolContext = { signal: AbortSignal; recordDetails?: (details: unknown) => void }
export type WebTools = Record<'web_search' | 'web_fetch', (args: JsonObject, context: WebToolContext) => Promise<string>>

const fetchPresentation = Symbol('web fetch presentation')
type FetchPresentation = { previewText?: string; notice?: string }

export function getFetchPresentation(details: readonly unknown[]) {
  for (const detail of details) {
    if (detail && typeof detail === 'object' && fetchPresentation in detail) {
      return (detail as { [fetchPresentation]: FetchPresentation })[fetchPresentation]
    }
  }
}

const nonPublic = new BlockList()
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3],
] as const) nonPublic.addSubnet(network, bits)
for (const [network, bits] of [['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]] as const) {
  nonPublic.addSubnet(network, bits, 'ipv6')
}
const benchmarkNetwork = new BlockList()
benchmarkNetwork.addSubnet('198.18.0.0', 15)
const globalIPv6 = new BlockList()
globalIPv6.addSubnet('2000::', 3, 'ipv6')

async function publicUrl(value: string, signal: AbortSignal) {
  if (value.length > 2048) throw new Error('URL exceeds 2048 characters.')
  const url = URL.parse(value)
  if (!url || !['http:', 'https:'].includes(url.protocol) || url.username || url.password) throw new Error('Use a public HTTP(S) URL without credentials.')
  const host = url.hostname.replace(/^\[|\]$|\.$/g, '')
  if (!isIP(host) && (!host.includes('.') || /(?:^|\.)(localhost|local|internal|test|invalid|home\.arpa)$/i.test(host))) {
    throw new Error('Only public URLs are allowed.')
  }
  let subscription: ReturnType<typeof addAbortListener> | undefined
  try {
    signal.throwIfAborted()
    const addresses = await Promise.race([
      lookup(host, { all: true }),
      new Promise<never>((_, reject) => { subscription = addAbortListener(signal, () => reject(signal.reason)) }),
    ])
    if (!isIP(host) && addresses.some(({ address, family }) => family === 4 && benchmarkNetwork.check(address))) {
      throw new Error('Local DNS returned a proxy placeholder. The URL could not be verified as public.')
    }
    if (!addresses.length || addresses.some(({ address, family }) => family === 4
      ? nonPublic.check(address)
      : !globalIPv6.check(address, 'ipv6') || nonPublic.check(address, 'ipv6'))) {
      throw new Error('Only public URLs are allowed.')
    }
  } finally { subscription?.[Symbol.dispose]() }
}

function safeHead(text: string, size: number) {
  const last = text.charCodeAt(size - 1)
  return text.slice(0, last >= 0xd800 && last <= 0xdbff ? size - 1 : size)
}

function safeTail(text: string, size: number) {
  const start = text.length - size
  const first = text.charCodeAt(start)
  return text.slice(first >= 0xdc00 && first <= 0xdfff ? start + 1 : start)
}

export function createWebTools(
  settings: { provider(capability: 'search' | 'fetch'): Promise<WebProvider> },
  runtime: Pick<ToolRuntime, 'saveTemporary'>,
  sessionId?: string,
): WebTools {
  return {
    async web_search(args, { signal }) {
      const { query, limit = 5 } = args
      if (Object.keys(args).some(key => key !== 'query' && key !== 'limit') || typeof query !== 'string' || !query.trim()) {
        throw new Error('Search query must be a nonempty string.')
      }
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 1) throw new Error('limit must be a positive integer.')
      const provider = await settings.provider('search')
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(30_000)])
      const hits = await provider.search!(query, limit, requestSignal)
      const output = hits.slice(0, limit).map((hit, i) => `${i + 1}. ${hit.title}\n${hit.url}\n${hit.description}`).join('\n\n')
      return output || 'No relevant web pages found.'
    },
    async web_fetch(args, { signal, recordDetails }) {
      const { urls, char_limit: limit = 15_000 } = args
      if (Object.keys(args).some(key => key !== 'urls' && key !== 'char_limit') || !Array.isArray(urls) || urls.length < 1 || urls.length > 5) {
        throw new Error('Provide one to five URLs.')
      }
      if (typeof limit !== 'number' || !Number.isSafeInteger(limit) || limit < 2_000 || limit > 500_000) {
        throw new Error('char_limit must be an integer from 2000 to 500000.')
      }
      const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(120_000)])
      const entries = await Promise.all(urls.map(async value => {
        if (typeof value !== 'string') return { url: 'Invalid URL', error: 'URL must be a string.' }
        try { await publicUrl(value, requestSignal); return { url: value, error: '' } }
        catch (error) {
          if (requestSignal.aborted && error === requestSignal.reason) throw error
          return { url: safeHead(value, 240), error: error instanceof Error ? error.message : 'Could not verify the URL.' }
        }
      }))
      const eligible = [...new Set(entries.filter(entry => !entry.error).map(entry => entry.url))]
      const pages = new Map<string, WebFetchPage>()
      let requestError = ''
      if (eligible.length) {
        try {
          const provider = await settings.provider('fetch')
          for (const page of await provider.fetch!(eligible, requestSignal)) pages.set(page.url, page)
        } catch (error) {
          if (requestSignal.aborted && error === requestSignal.reason) throw error
          requestError = error instanceof Error ? error.message : 'Could not fetch page text.'
        }
      }
      const output: { header: string; content?: string; notice?: string }[] = []
      let successes = 0
      for (const entry of entries) {
        if (!requestError) signal.throwIfAborted()
        const page = entry.error ? undefined : pages.get(entry.url)
        const url = safeHead(entry.url, 2048)
        if (!page?.content) {
          output.push({ header: `${url}\nFailed: ${safeHead(entry.error || requestError || page?.error || 'No page text returned.', 400)}` })
          continue
        }
        successes++
        const header = `${url}\n${safeHead(page.title ?? '', 160)}\nSucceeded\n`
        output.push({ header, content: page.content })
      }
      if (recordDetails) {
        // The session can only choose a preview or save a file after its extensions see this full result.
        const missing = entries.length - successes
        const presentation: FetchPresentation = {}
        if (missing) presentation.notice = `[No text was retrieved for ${missing} pages. The archive contains only retrieved text and fetch statuses.]`
        if (output.some(({ content }) => content !== undefined && content.length > limit)) {
          const half = Math.floor(limit / 2)
          presentation.previewText = output.map(({ header, content }) => header + (content === undefined ? ''
            : content.length <= limit ? content : safeHead(content, half) + '\n[Page text shortened]\n' + safeTail(content, half))).join('\n\n')
        }
        recordDetails({ [fetchPresentation]: presentation })
        const text = output.map(({ header, content }) => header + (content ?? '')).join('\n\n')
        if (!successes) throw new Error(text)
        return text
      }
      const pageBudget = Math.min(limit, Math.floor(85_000 / entries.length))
      for (const page of output) {
        if (!requestError) signal.throwIfAborted()
        if (page.content === undefined || page.content.length <= pageBudget) continue
        let notice: string
        try {
          const cache = await runtime.saveTemporary(safeHead(page.content, 2_000_000), sessionId)
          notice = `Text truncated. Saved to ${cache}${page.content.length > 2_000_000 ? ' (up to 2 million characters)' : ''}`
        } catch { notice = 'Text truncated. Could not save full text.' }
        page.notice = `\n[… ${notice} …]\n`
      }
      const reserved = output.reduce((size, item) => size + item.header.length + (item.content === undefined ? 0 : (item.notice?.length ?? 32)) + 2, 0)
      const available = Math.min(pageBudget, Math.max(0, Math.floor((100_000 - reserved) / Math.max(1, successes))))
      const text = output.map(({ header, content, notice }) => {
        if (content === undefined) return header
        if (content.length <= available) return header + content
        const half = Math.floor(available / 2)
        return header + safeHead(content, half) + (notice ?? '\n[Batch text limit reached]\n') + safeTail(content, half)
      }).join('\n\n')
      if (!successes) throw new Error(text)
      return text
    },
  }
}
