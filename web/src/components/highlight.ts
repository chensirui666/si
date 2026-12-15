import { createCssVariablesTheme, createHighlighterCoreSync, type LanguageRegistration } from 'shiki/core'
import { createJavaScriptRegexEngine } from 'shiki/engine/javascript'
import typescript from '@shikijs/langs/typescript'
import shellscript from '@shikijs/langs/shellscript'
import json from '@shikijs/langs/json'

const theme = 'project'
const highlighter = createHighlighterCoreSync({
  themes: [createCssVariablesTheme({ name: theme, variablePrefix: '--shiki-' })],
  engine: createJavaScriptRegexEngine({ forgiving: true }),
  langs: [typescript, shellscript, json],
})

const loaders = new Map<string, () => Promise<{ default: LanguageRegistration[] }>>([
  ['javascript', () => import('@shikijs/langs/javascript')],
  ['tsx', () => import('@shikijs/langs/tsx')],
  ['jsx', () => import('@shikijs/langs/jsx')],
  ['jsonc', () => import('@shikijs/langs/jsonc')],
  ['python', () => import('@shikijs/langs/python')],
  ['ruby', () => import('@shikijs/langs/ruby')],
  ['go', async () => {
    // DSH's Go workaround (go-syntax#25). The repeated struct-field
    // matcher in 4.6.1 can stall even on short comments containing braces.
    const { default: go } = await import('@shikijs/langs/go')
    const grammars = go.map(grammar => {
      const fields = grammar.repository.struct_variables_types_fields
      if (grammar.name !== 'go' || !fields?.patterns) return grammar
      const patterns = fields.patterns.map(rule => typeof rule.match === 'string' && rule.match.includes('[^"/`\\s]+;?')
        ? { ...rule, match: '(?<=\\{)([^/`"]*[^\\s/`"])\\s*(?=\\})' } : rule)
      return { ...grammar, repository: { ...grammar.repository, struct_variables_types_fields: { ...fields, patterns } } }
    })
    return { default: grammars }
  }],
  ['rust', () => import('@shikijs/langs/rust')],
  ['java', () => import('@shikijs/langs/java')],
  ['c', () => import('@shikijs/langs/c')],
  ['cpp', () => import('@shikijs/langs/cpp')],
  ['csharp', () => import('@shikijs/langs/csharp')],
  ['kotlin', () => import('@shikijs/langs/kotlin')],
  ['swift', () => import('@shikijs/langs/swift')],
  ['php', () => import('@shikijs/langs/php')],
  ['yaml', () => import('@shikijs/langs/yaml')],
  ['toml', () => import('@shikijs/langs/toml')],
  ['ini', () => import('@shikijs/langs/ini')],
  ['dotenv', () => import('@shikijs/langs/dotenv')],
  ['markdown', () => import('@shikijs/langs/markdown')],
  ['mdx', () => import('@shikijs/langs/mdx')],
  ['html', () => import('@shikijs/langs/html')],
  ['css', () => import('@shikijs/langs/css')],
  ['scss', () => import('@shikijs/langs/scss')],
  ['less', () => import('@shikijs/langs/less')],
  ['sql', () => import('@shikijs/langs/sql')],
  ['xml', () => import('@shikijs/langs/xml')],
  ['csv', () => import('@shikijs/langs/csv')],
  ['tsv', () => import('@shikijs/langs/tsv')],
  ['diff', () => import('@shikijs/langs/diff')],
  ['vue', () => import('@shikijs/langs/vue')],
  ['svelte', () => import('@shikijs/langs/svelte')],
  ['graphql', () => import('@shikijs/langs/graphql')],
  ['lua', () => import('@shikijs/langs/lua')],
  ['powershell', () => import('@shikijs/langs/powershell')],
  ['dockerfile', () => import('@shikijs/langs/dockerfile')],
  ['make', () => import('@shikijs/langs/make')],
])
const loading = new Map<string, Promise<void>>()

export async function highlight(text: string, language: string) {
  try {
    if (!highlighter.getLoadedLanguages().includes(language)) {
      const load = loaders.get(language)
      if (!load) return
      const pending = loading.get(language) ?? load().then(module => highlighter.loadLanguageSync(module.default))
      loading.set(language, pending)
      await pending
    }
    const tokens = highlighter.codeToTokensBase(text, { lang: language, theme })
    // Never replace source with an incomplete token stream.
    if (tokens.map(line => line.map(token => token.content).join('')).join('\n') === text) return tokens
  } catch { /* Keep the original text if a language cannot be loaded or parsed. */ }
}
