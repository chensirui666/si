import { statSync } from 'node:fs'
import { backendPackages, serverEntry } from './backend-packages.mjs'

const artifacts = [
  ...backendPackages.map(path => path + (path === 'packages/server' ? '/dist/webserver/index.js' : '/dist/index.js')),
  serverEntry, 'web/dist/index.html',
]
const missing = artifacts.filter(path => !statSync(new URL(`../${path}`, import.meta.url), { throwIfNoEntry: false })?.isFile())
if (missing.length) {
  console.error(`启动失败：缺少构建产物（${missing.join('、')}）。请先运行 npm run build。`)
  process.exitCode = 1
} else {
  await import(`../${serverEntry}`)
}
