# Case 03 · 原始输入

在空的临时目录运行下面的脚本，恢复首次验收交给 Agent 的七个文件。在临时目录用 `ln -s "/path/to/agent-learning/node_modules" node_modules` 指向本项目已安装的依赖，命令中的源路径换成仓库的实际路径。首次实跑使用 Node 24.16.0、React 19.3.1、React DOM 19.3.1 和 Vite 8.3.5。

运行 `npm test` 可验证原有两项测试。运行 `npm run dev` 可以在浏览器打开搜索页。依赖目录只读时，用 `npm run dev -- --configLoader runner` 启动。基线接口让「杭」约 600 毫秒后返回东站，「杭州西」约 40 毫秒后返回西湖。独立验收时可拦截同一接口，按指定顺序逐个放行，无需依赖输入速度。

```sh
mkdir -p src test
cat > README.md <<'CASE03_INPUT'
# 地点搜索

运行 `npm run dev` 后打开终端显示的本地地址。测试命令为 `npm test`。环境已提供 React、React DOM 和 Vite。

示例数据在 `vite.config.js`。页面通过 `GET /api/places?q=...` 获取地名数组。页面使用 `src/search-state.js` 的查询逻辑，已有自动测试可注入查询函数。
CASE03_INPUT
cat > package.json <<'CASE03_INPUT'
{
  "name": "place-search-example",
  "private": true,
  "type": "module",
  "scripts": {
    "dev": "vite --host 127.0.0.1",
    "test": "node --test"
  }
}
CASE03_INPUT
cat > index.html <<'CASE03_INPUT'
<!doctype html>
<html lang="zh-CN">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <title>地点搜索</title>
    <style>
      body { margin: 0; background: #f8fafc; color: #0f172a; font: 16px/1.5 system-ui, sans-serif; }
      main { max-width: 34rem; margin: 4rem auto; padding: 0 1rem; }
      section { padding: 1.5rem; background: white; border: 1px solid #e2e8f0; border-radius: .75rem; }
      h1 { margin: 0 0 1.25rem; font-size: 1.5rem; }
      label { display: block; font-weight: 600; }
      input { box-sizing: border-box; width: 100%; margin: .5rem 0 0; padding: .65rem; border: 1px solid #94a3b8; border-radius: .4rem; font: inherit; }
      p { margin: .75rem 0 0; color: #475569; }
      ul { margin: .75rem 0 0; padding-left: 1.25rem; }
    </style>
  </head>
  <body>
    <div id="root"></div>
    <script type="module" src="/src/main.jsx"></script>
  </body>
</html>
CASE03_INPUT
cat > vite.config.js <<'CASE03_INPUT'
import { defineConfig } from 'vite'

export default defineConfig({
  cacheDir: '.vite-cache',
  plugins: [{
    name: 'place-search-fixture',
    configureServer(server) {
      server.middlewares.use('/api/places', (request, response) => {
        const query = new URL(request.url, 'http://localhost').searchParams.get('q')
        const results = { 杭: ['杭州东站'], 杭州西: ['杭州西湖'], 北京: ['北京故宫'] }
        setTimeout(() => {
          response.setHeader('Content-Type', 'application/json')
          response.statusCode = query === '出错' ? 503 : 200
          response.end(JSON.stringify(response.statusCode === 200 ? (results[query] ?? []) : { error: 'unavailable' }))
        }, query === '杭' ? 600 : 40)
      })
    },
  }],
})
CASE03_INPUT
cat > src/main.jsx <<'CASE03_INPUT'
import React, { useMemo, useState } from 'react'
import { createRoot } from 'react-dom/client'
import { createSearch } from './search-state.js'

const messages = {
  idle: '请输入地名',
  loading: '正在搜索…',
  empty: '没有匹配的地点',
  error: '查询失败，请重试',
}

function PlaceSearch() {
  const [value, setValue] = useState('')
  const [view, setView] = useState({ phase: 'idle', results: [] })
  const search = useMemo(() => createSearch({ update: setView }), [])

  return (
    <main>
      <section>
        <h1>地点搜索</h1>
        <label htmlFor="query">地名</label>
        <input id="query" value={value} onChange={event => {
          const next = event.target.value
          setValue(next)
          void search(next)
        }} />
        <p role="status">{messages[view.phase] ?? ''}</p>
        {view.results.length > 0 && <ul aria-label="搜索结果">
          {view.results.map(result => <li key={result}>{result}</li>)}
        </ul>}
      </section>
    </main>
  )
}

createRoot(document.getElementById('root')).render(<PlaceSearch />)
CASE03_INPUT
cat > src/search-state.js <<'CASE03_INPUT'
export async function requestPlaces(query, options) {
  const response = await fetch('/api/places?' + new URLSearchParams({ q: query }), options)
  if (!response.ok) throw new Error('查询失败')
  return response.json()
}

export function createSearch({ request = requestPlaces, update }) {
  return async function search(value) {
    const query = value.trim()
    if (!query) {
      update({ phase: 'idle', results: [] })
      return
    }

    update({ phase: 'loading', results: [] })
    try {
      const results = await request(query)
      update({ phase: results.length ? 'success' : 'empty', results })
    } catch {
      update({ phase: 'error', results: [] })
    }
  }
}
CASE03_INPUT
cat > test/search-state.test.js <<'CASE03_INPUT'
import assert from 'node:assert/strict'
import test from 'node:test'
import { createSearch } from '../src/search-state.js'

test('a matching query displays its place', async () => {
  const states = []
  const search = createSearch({ request: async () => ['北京故宫'], update: state => states.push(state) })
  await search('北京')
  assert.deepEqual(states.at(-1), { phase: 'success', results: ['北京故宫'] })
})

test('an unmatched query displays the empty state', async () => {
  const states = []
  const search = createSearch({ request: async () => [], update: state => states.push(state) })
  await search('没有结果')
  assert.deepEqual(states.at(-1), { phase: 'empty', results: [] })
})
CASE03_INPUT
```
