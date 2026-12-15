const aliases = new Map<string, string>()
for (const group of [
  'typescript ts mts cts', 'javascript js mjs cjs', 'tsx', 'jsx', 'json jsonl ndjson', 'jsonc',
  'shellscript shell sh bash zsh', 'python py pyw pyi', 'ruby rb', 'go', 'rust rs', 'java',
  'c h', 'cpp c++ cc cxx hpp hh', 'csharp cs c#', 'kotlin kt kts', 'swift', 'php',
  'yaml yml', 'toml', 'ini cfg conf properties', 'dotenv env', 'markdown md', 'mdx',
  'html htm xhtml', 'css', 'scss', 'less', 'sql', 'xml svg xsl xsd plist', 'csv', 'tsv',
  'diff patch', 'vue', 'svelte', 'graphql gql', 'lua', 'powershell ps1', 'dockerfile', 'make makefile mk',
]) {
  const names = group.split(' ')
  for (const name of names) aliases.set(name, names[0])
}

export function codeLanguage(hint?: string | null) {
  return hint ? aliases.get(hint.toLowerCase()) : undefined
}

export function fileLanguage(path: string) {
  const name = path.slice(path.lastIndexOf('/') + 1)
  return codeLanguage(name.slice(name.lastIndexOf('.') + 1))
}

export function withinHighlightSize(text: string) {
  const limit = 200 * 1024
  return text.length <= limit && new TextEncoder().encode(text).length <= limit
}

export function canHighlight(text: string) {
  if (!withinHighlightSize(text)) return false
  const lines = text.split(/\r\n|\r|\n/, 5001)
  return lines.length <= 5000 && lines.every(line => line.length <= 1000)
}
