import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'

type SiPlugin = 'browser' | 'gitlab' | 'atlassian'
type Entry = { name: SiPlugin; source: { source: string; url: string; path: string; sha: string } }
type TreeEntry = { path: string; type: 'tree' | 'blob'; mode: string; sha: string; size?: number }

const repository = 'chensirui666/SI-plugin'
const treeApi = `https://api.github.com/repos/${repository}/git/trees/`
const raw = `https://raw.githubusercontent.com/${repository}/`
const releaseCatalog = new URL('../../../marketplace.json', import.meta.url)
const fixtures = new URL('../../../resources/plugins/', import.meta.url)
const files = ['plugin.json', 'mcp.json', 'assets/icon.svg']

const directory = (path: string, key: string): TreeEntry => ({
  path, type: 'tree', mode: '040000', sha: createHash('sha1').update(key).digest('hex'),
})

export async function siPluginSourceFixture(names: SiPlugin[]) {
  const catalog: { plugins: Entry[] } = JSON.parse(await readFile(releaseCatalog, 'utf8'))
  const entries = names.map(name => {
    const entry = catalog.plugins.find(plugin => plugin.name === name)
    if (!entry || entry.source.source !== 'git-subdir' || entry.source.url !== `https://github.com/${repository}.git`
      || entry.source.path !== `./plugins/${name}` || !/^[a-f0-9]{40}$/.test(entry.source.sha)) {
      throw new Error(`The official ${name} package must use the pinned SI GitHub source.`)
    }
    return entry
  })
  const trees = new Map<string, TreeEntry[]>()
  const blobs = new Map<string, Uint8Array<ArrayBuffer>>()
  for (const { name, source: { sha } } of entries) {
    const folder = directory('plugins', `${sha}:plugins`)
    const plugin = directory(name, `${sha}:plugins/${name}`)
    trees.set(treeApi + sha, [folder])
    const children = trees.get(treeApi + folder.sha) ?? []
    trees.set(treeApi + folder.sha, [...children, plugin])
    const members = await Promise.all(files.map(async path => {
      const bytes = Uint8Array.from(await readFile(new URL(`${name}/${path}`, fixtures)))
      blobs.set(`${raw}${sha}/plugins/${name}/${path}`, bytes)
      const checksum = createHash('sha1').update(`blob ${bytes.byteLength}\0`).update(bytes).digest('hex')
      return { path, type: 'blob', mode: '100644', sha: checksum, size: bytes.byteLength } satisfies TreeEntry
    }))
    trees.set(treeApi + plugin.sha + '?recursive=1', members)
  }
  return {
    entries,
    respond(input: Parameters<typeof fetch>[0]) {
      const url = input instanceof Request ? input.url : String(input)
      const tree = trees.get(url)
      if (tree) return Response.json({ tree, truncated: false })
      const bytes = blobs.get(url)
      if (bytes) return new Response(bytes)
    },
  }
}
