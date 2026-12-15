import { act, fireEvent, render, screen, waitFor, within } from '@testing-library/react'
import { afterEach, expect, it, vi } from 'vitest'
import { useFilePreview } from '../chat/file-preview'
import { useDirectories } from '../chat/file-directories'
import { FileBreadcrumbs } from './ProjectFiles'
import { PresentedFiles } from './PresentedFiles'
import { FilePreview } from './FilePreview'
import { Button } from './ui/button'

function Browser() {
  const controller = useFilePreview('workspace:demo', null)
  return <>
    <Button onClick={event => controller.togglePanel(event.currentTarget)}>Browse</Button>
    <Button onClick={event => controller.open({ path: './code.txt', line: 2 }, event.currentTarget)}>Line link</Button>
    <FilePreview workspace="/project" {...controller} />
  </>
}

afterEach(() => { vi.unstubAllGlobals() })

it('shares directory requests, navigates one menu, and restores focus on Escape', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  const requests: string[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input, 'http://local.test')
    const path = url.searchParams.get('path')!
    requests.push(url.pathname + ':' + path)
    if (url.pathname.endsWith('/list')) return Response.json({
      path: '/project' + path.slice(1), truncated: false, entries: path === '.'
        ? [{ name: 'src', kind: 'directory' }, { name: 'hello.html', kind: 'file' }]
        : [{ name: 'a.ts', kind: 'file' }, { name: 'gone.ts', kind: 'file' }],
    })
    if (path.endsWith('/gone.ts')) return Response.json({ code: 'outside_workspace' }, { status: 403 })
    if (url.pathname.endsWith('/metadata')) return Response.json({
      path: '/project' + path.slice(1), name: path.split('/').at(-1), size: 10, version: '1', kind: 'text',
      desktopAvailable: true, canOpen: path.endsWith('.html'),
    })
    return new Response(path.endsWith('.html') ? '<main>source</main>' : 'const value = 1')
  })
  render(<Browser />)
  const browse = screen.getByText('Browse')
  fireEvent.click(browse)
  expect(requests).toEqual([])
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'hello.html' }))
  const root = await screen.findByRole('button', { name: 'project' })
  expect(screen.getByRole('button', { name: '预览' })).toBeInTheDocument()
  fireEvent.keyDown(root, { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'src' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: '返回上级' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'src' }))
  fireEvent.click(await screen.findByRole('menuitem', { name: 'a.ts' }))
  await screen.findByRole('heading', { name: 'a.ts' })
  expect(screen.queryByRole('button', { name: '用默认软件打开' })).toBeNull()
  expect(requests.filter(url => url.includes('/list:'))).toEqual([
    '/api/workspaces/demo/files/list:.', '/api/workspaces/demo/files/list:./src',
  ])
  const crumb = document.querySelectorAll<HTMLButtonElement>('.file-preview-directory button')[1]
  crumb.focus()
  fireEvent.keyDown(crumb, { key: 'ArrowDown' })
  const current = await screen.findByRole('menuitem', { name: 'a.ts' })
  expect(current).toHaveAttribute('data-current', 'true')
  const next = screen.getByRole('menuitem', { name: 'gone.ts' })
  fireEvent.keyDown(next, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('menu')).toBeNull())
  const button = document.querySelectorAll('.file-preview-directory button')[1]
  await waitFor(() => expect(button).toHaveFocus())
  fireEvent.keyDown(button, { key: 'Enter' })
  fireEvent.click(await screen.findByRole('menuitem', { name: 'gone.ts' }))
  expect(await screen.findByText('此文件不在当前项目内')).toBeVisible()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('link', { name: '下载' })).toBeNull()
  expect(screen.queryByRole('button', { name: '在 Finder 中显示' })).toBeNull()
  fireEvent.keyDown(screen.getByRole('heading', { name: 'gone.ts' }), { key: 'Escape' })
  await waitFor(() => expect(browse).toHaveFocus())
})

it('retries the breadcrumb request by keyboard without closing the menu', async () => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} })
  let resolveRetry!: (response: Response) => void
  const retryPromise = new Promise<Response>(resolve => { resolveRetry = resolve })
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ code: 'request_failed' }, { status: 500 }))
    .mockReturnValueOnce(retryPromise)
  vi.stubGlobal('fetch', fetch)
  function Breadcrumbs() {
    const directories = useDirectories('workspace:demo')
    return <FileBreadcrumbs names={['project']} directories={directories} open={vi.fn()} />
  }
  render(<Breadcrumbs />)
  const trigger = screen.getByRole('button', { name: 'project' })
  trigger.focus()
  fireEvent.keyDown(trigger, { key: 'Enter' })
  const menu = await screen.findByRole('menu')
  const retry = await within(menu).findByRole('menuitem', { name: '重试' })
  expect(within(menu).getByRole('alert')).toHaveTextContent('文件操作失败')
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  await waitFor(() => expect(retry).toHaveFocus())
  fireEvent.keyDown(retry, { key: 'Enter' })
  expect(await within(menu).findByRole('status')).toHaveTextContent('正在加载文件')
  expect(within(menu).queryByRole('menuitem', { name: '重试' })).toBeNull()
  resolveRetry(Response.json({ path: '/project', truncated: false, entries: [{ name: 'ok.ts', kind: 'file' }] }))
  const file = await within(menu).findByRole('menuitem', { name: 'ok.ts' })
  expect(screen.getByRole('menu')).toBe(menu)
  expect(fetch).toHaveBeenCalledTimes(2)
  expect(within(menu).queryByRole('alert')).toBeNull()
  fireEvent.keyDown(document.activeElement!, { key: 'ArrowDown' })
  await waitFor(() => expect(file).toHaveFocus())
})

it('refreshes loaded directories in place and keeps the failed branch available until retry', async () => {
  const root = () => Response.json({ path: '/project', truncated: false, entries: [{ name: 'src', kind: 'directory' }] })
  const branch = (name: string) => Response.json({ path: '/project/src', truncated: false, entries: [{ name, kind: 'file' }] })
  const fetch = vi.fn().mockResolvedValueOnce(root()).mockResolvedValueOnce(branch('old.ts'))
    .mockResolvedValueOnce(root()).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(branch('new.ts'))
  vi.stubGlobal('fetch', fetch)
  render(<Browser />)
  fireEvent.click(screen.getByText('Browse'))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'src' }))
  const old = await screen.findByRole('button', { name: 'old.ts' })
  fireEvent.click(screen.getByRole('button', { name: '刷新文件树' }))
  expect(old).toBeInTheDocument()
  const alert = await screen.findByRole('alert')
  expect(alert.closest('.region-feedback')).toHaveAttribute('data-populated', 'true')
  expect(old).toBeInTheDocument()
  expect(fetch.mock.calls.map(([url]) => new URL(url, 'http://local.test').searchParams.get('path'))).toEqual(['.', './src', '.', './src'])
  fireEvent.click(screen.getByRole('button', { name: '重新加载' }))
  expect(await screen.findByRole('button', { name: 'new.ts' })).toBeInTheDocument()
  expect(old).not.toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
})

it.each(['tmp', 'var', 'etc'])('hides shortcuts only for historical cards outside the /%s workspace', alias => {
  const workspace = '/' + alias + '/project/./'
  const inside = '/private/' + alias + '/project/docs/../guide.md'
  const sibling = '/' + alias + '/project-old/report.pdf'
  const escaped = '/private/' + alias + '/project/../other/file.txt'
  const open = vi.fn()
  render(<PresentedFiles workspace={workspace} files={[inside, sibling, escaped].map(path => ({ path }))}
    onOpenFile={open} onFileAction={vi.fn()} />)
  const guide = within(screen.getByRole('group', { name: 'guide.md' }))
  expect(guide.getByRole('button', { name: '用默认软件打开' })).toBeInTheDocument()
  expect(guide.getByRole('button', { name: '在 Finder 中显示' })).toBeInTheDocument()
  for (const path of [sibling, escaped]) {
    const card = within(screen.getByRole('group', { name: path.split('/').at(-1) }))
    const main = card.getByRole('button')
    fireEvent.click(main)
    expect(open).toHaveBeenCalledWith({ path }, main)
  }
})

it('uses original UTF-8 bytes at the 200 KiB boundary before removing CRLFs', async () => {
  const highlight = vi.spyOn(await import('./highlight'), 'highlight').mockResolvedValue(undefined)
  const line = '//' + '文'.repeat(66) + '\r\n'
  const exact = line.repeat(1013) + 'x'.repeat(172) + '\r\n'
  expect(new TextEncoder().encode(exact).length).toBe(200 * 1024)
  const metadata = (size: number) => Response.json({ name: 'file.ts', path: '/project/file.ts', version: String(size), kind: 'text',
    desktopAvailable: false, canOpen: false, size })
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ path: '/project', truncated: false, entries: [{ name: 'file.ts', kind: 'file' }] }))
    .mockResolvedValueOnce(metadata(204801)).mockResolvedValueOnce(new Response('x' + exact))
    .mockResolvedValueOnce(metadata(204800)).mockResolvedValueOnce(new Response(exact)))
  try {
    const { container } = render(<Browser />)
    fireEvent.click(screen.getByText('Browse'))
    fireEvent.click(screen.getByRole('button', { name: '文件' }))
    fireEvent.click(await screen.findByRole('button', { name: 'file.ts' }))
    const normalized = exact.replaceAll('\r\n', '\n').slice(0, -1)
    await waitFor(() => expect(container.querySelector('.file-preview-code')?.textContent).toBe('x' + normalized))
    await vi.dynamicImportSettled()
    expect(highlight).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '刷新文件' }))
    await waitFor(() => expect(highlight).toHaveBeenCalledWith(normalized, 'typescript'))
  } finally { highlight.mockRestore() }
})

it('silently expands empty folders and keeps the truncation notice for partial listings', async () => {
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ path: '/project', truncated: true,
    entries: [{ name: '.cache', kind: 'directory' }] }))
    .mockResolvedValueOnce(Response.json({ path: '/project/.cache', entries: [], truncated: false }))
  vi.stubGlobal('fetch', fetch)
  const { container } = render(<Browser />)
  fireEvent.click(screen.getByText('Browse'))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  const folder = await screen.findByRole('button', { name: '.cache' })
  fireEvent.click(folder)
  await waitFor(() => expect(container.querySelector('.file-tree ul ul')).toBeEmptyDOMElement())
  expect(folder).toHaveAttribute('aria-expanded', 'true')
  expect(screen.getByText('仅扫描了前 500 项。')).toBeVisible()
  expect(fetch).toHaveBeenCalledTimes(2)
})

it.each([
  ['unsupported_content', '暂不支持预览此文件'], ['too_large', '文件较大，暂不支持预览'],
  ['outside_workspace', '此文件不在当前项目内'], ['invalid_path', '文件路径无效。'],
  ['not_found', '找不到此文件。'], ['not_file', '仅可查看常规文件。'],
  ['symlink', '路径中包含软链接。'], ['protected_path', '此文件位于受保护的位置。'],
  ['unreadable', '无法读取此文件。'],
])('shows a quiet file state for %s', async (code, title) => {
  vi.stubGlobal('fetch', vi.fn().mockResolvedValueOnce(Response.json({ path: '/project',
    entries: [{ name: 'file.bin', kind: 'file' }], truncated: false }))
    .mockResolvedValueOnce(Response.json({ code }, { status: 403 })))
  render(<Browser />)
  fireEvent.click(screen.getByText('Browse'))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'file.bin' }))
  expect((await screen.findByText(title)).closest('.file-preview-empty')).toBeInTheDocument()
  expect(screen.queryByRole('alert')).toBeNull()
  expect(screen.queryByRole('link', { name: '下载' })).toBeNull()
})

it('restores the Markdown mode and reading position without fetching the file again', async () => {
  const metadata = () => Response.json({ name: 'guide.md', path: '/project/guide.md', version: '1',
    kind: 'markdown', desktopAvailable: false, canOpen: false, size: 7 })
  const fetch = vi.fn().mockResolvedValueOnce(Response.json({ path: '/project', truncated: false,
    entries: [{ name: 'guide.md', kind: 'file' }] }))
    .mockResolvedValueOnce(metadata()).mockResolvedValueOnce(new Response('# Guide')).mockResolvedValueOnce(metadata())
  vi.stubGlobal('fetch', fetch)
  const { container } = render(<Browser />)
  const toggle = screen.getByText('Browse')
  fireEvent.click(toggle)
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'guide.md' }))
  await screen.findByRole('heading', { name: 'Guide' })
  fireEvent.click(screen.getByRole('button', { name: '源码' }))
  fireEvent.scroll(container.querySelector('.file-preview-body')!, { target: { scrollTop: 132, scrollLeft: 14 } })
  fireEvent.click(toggle)
  expect(container.querySelector('.file-preview-body')).toBeNull()
  await act(async () => { fireEvent.click(toggle) })
  expect(screen.getByRole('button', { name: '源码' })).toHaveAttribute('aria-pressed', 'true')
  expect(container.querySelector('.file-preview-body')).toMatchObject({ scrollTop: 132, scrollLeft: 14 })
  expect(fetch).toHaveBeenCalledTimes(4)
  expect(fetch.mock.calls[3][0]).toContain('/metadata?')
})

function mockLineLink() {
  const fetch = vi.fn(async (url: string) => {
    if (url.includes('/list')) return Response.json({ path: '/project', truncated: false, entries: [] })
    if (url.includes('/metadata')) return Response.json({ name: 'code.txt', path: '/project/code.txt', version: '1',
      kind: 'text', desktopAvailable: false, canOpen: false, size: 13 })
    return new Response('one\ntwo\nthree')
  })
  vi.stubGlobal('fetch', fetch)
  return fetch
}

it('centers a line link on first open and restores the later reading position on reopen', async () => {
  mockLineLink()
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  try {
    const { container } = render(<Browser />)
    fireEvent.click(screen.getByText('Line link'))
    await waitFor(() => expect(scroll).toHaveBeenCalledTimes(1))
    expect(scroll.mock.contexts[0]).toBe(container.querySelector('.file-preview-code mark'))
    expect(scroll.mock.contexts[0]).toHaveTextContent('two')
    fireEvent.scroll(container.querySelector('.file-preview-body')!, { target: { scrollTop: 320, scrollLeft: 12 } })
    const toggle = screen.getByText('Browse')
    fireEvent.click(toggle)
    await act(async () => { fireEvent.click(toggle) })
    expect(container.querySelector('.file-preview-body')).toMatchObject({ scrollTop: 320, scrollLeft: 12 })
    expect(container.querySelector('.file-preview-code mark')).toHaveTextContent('two')
    expect(scroll).toHaveBeenCalledTimes(1)
  } finally { scroll.mockRestore() }
})

it.each([false, true])('does not list directories on a direct single-column link (narrow=%s)', async narrow => {
  vi.stubGlobal('matchMedia', () => ({ matches: narrow, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  const fetch = mockLineLink()
  render(<Browser />)
  fireEvent.click(screen.getByText('Line link'))
  await screen.findByText('two')
  expect(document.querySelector('.file-tree')).toBeNull()
  const lists = () => fetch.mock.calls.filter(([url]) => url.includes('/list'))
  expect(lists()).toHaveLength(0)
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '展开文件树' })) })
  expect(lists()).toHaveLength(1)
})

it('focuses the hidden tree toggle on files entry and only defers Escape to visible menus', async () => {
  mockLineLink()
  render(<><Browser /><div role="menu" /></>)
  fireEvent.click(screen.getByText('Browse'))
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: '文件' })) })
  screen.getByRole('button', { name: '刷新文件树' }).focus()
  fireEvent.click(screen.getByRole('button', { name: '收起文件树' }))
  expect(screen.getByRole('button', { name: '展开文件树' })).toHaveFocus()
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  const toggle = screen.getByRole('button', { name: '展开文件树' })
  expect(toggle).toHaveFocus()
  const menu = screen.getByRole('menu')
  const rects = vi.spyOn(menu, 'getClientRects').mockReturnValue([new DOMRect(0, 0, 100, 100)] as unknown as DOMRectList)
  fireEvent.keyDown(toggle, { key: 'Escape' })
  expect(toggle).toBeInTheDocument()
  rects.mockRestore()
  fireEvent.keyDown(toggle, { key: 'Escape' })
  expect(toggle).not.toBeInTheDocument()
})

it('shows a failed desktop open as a local alert and clears it after retry', async () => {
  vi.stubGlobal('fetch', vi.fn()
    .mockResolvedValueOnce(Response.json({ path: '/project', truncated: false, entries: [{ name: 'doc.pdf', kind: 'file' }] }))
    .mockResolvedValueOnce(Response.json({ name: 'doc.pdf', path: '/project/doc.pdf', version: '1',
      kind: 'external', desktopAvailable: true, canOpen: true, size: 7 }))
    .mockResolvedValueOnce(Response.json({ code: 'open_failed' }, { status: 500 }))
    .mockResolvedValueOnce(Response.json({ status: 'opened' })))
  render(<Browser />)
  fireEvent.click(screen.getByText('Browse'))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'doc.pdf' }))
  expect(await screen.findByRole('alert')).toHaveTextContent('默认软件未能打开此文件')
  expect(screen.getAllByRole('tab')).toHaveLength(1)
  expect(screen.getByRole('tab', { name: '打开文件' })).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(screen.getByRole('button', { name: '用默认软件打开' }))
  await waitFor(() => expect(screen.queryByRole('alert')).toBeNull())
})

it('switches tabs by keyboard and keeps each Markdown view and scroll offset across collapse', async () => {
  const reads: string[] = []
  vi.stubGlobal('fetch', async (input: string) => {
    const url = new URL(input, 'http://local.test')
    const path = url.searchParams.get('path')!
    if (url.pathname.endsWith('/list')) return Response.json({ path: '/project', truncated: false,
      entries: ['a.md', 'b.md'].map(name => ({ name, kind: 'file' })) })
    if (url.pathname.endsWith('/metadata')) return Response.json({
      path: '/project' + path.slice(1), name: path.slice(2), size: 30, kind: 'markdown',
      version: '1', desktopAvailable: false, canOpen: false,
    })
    reads.push(path)
    return new Response('# ' + path.slice(2))
  })
  const { container } = render(<Browser />)
  const button = (name: string) => screen.getByRole('button', { name })
  const tab = (name: string) => screen.getByRole('tab', { name })
  const body = () => container.querySelector('.file-preview-body')!
  fireEvent.click(button('Browse'))
  fireEvent.click(button('文件'))
  fireEvent.click(await screen.findByRole('button', { name: 'a.md' }))
  await screen.findByRole('button', { name: '源码' })
  fireEvent.click(button('源码'))
  await waitFor(() => expect(body()).toHaveTextContent('# a.md'))
  fireEvent.scroll(body(), { target: { scrollTop: 85, scrollLeft: 15 } })
  fireEvent.click(button('展开文件树'))
  fireEvent.click(button('b.md'))
  await waitFor(() => expect(body()).toHaveTextContent('b.md'))
  fireEvent.scroll(body(), { target: { scrollTop: 178 } })
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  tab('b.md').focus()
  fireEvent.keyDown(tab('b.md'), { key: 'ArrowLeft' })
  expect(tab('a.md')).toHaveFocus()
  expect(button('源码')).toHaveAttribute('aria-pressed', 'true')
  expect(body()).toMatchObject({ scrollTop: 85, scrollLeft: 15 })
  fireEvent.click(button('右侧栏'))
  await act(async () => { fireEvent.click(button('Browse')) })
  expect(body()).toMatchObject({ scrollTop: 85, scrollLeft: 15 })
  fireEvent.click(button('新建标签页'))
  expect(tab('新标签页')).toHaveAttribute('aria-selected', 'true')
  fireEvent.click(button('关闭标签页 新标签页'))
  expect(tab('b.md')).toHaveFocus()
  expect(button('预览')).toHaveAttribute('aria-pressed', 'true')
  expect(body()).toMatchObject({ scrollTop: 178, scrollLeft: 0 })
  fireEvent.click(button('关闭标签页 a.md'))
  expect(tab('b.md')).toHaveAttribute('aria-selected', 'true')
  fireEvent.keyDown(tab('b.md'), { key: 'Delete' })
  expect(container.querySelector('.file-preview-panel')).toBeNull()
  expect(reads).toEqual(['./a.md', './b.md'])
})

it('uses a single narrow dialog for tabs, tree and preview and restores all tabs after Escape', async () => {
  vi.stubGlobal('matchMedia', () => ({ matches: true, addEventListener: vi.fn(), removeEventListener: vi.fn() }))
  mockLineLink()
  render(<Browser />)
  const browse = screen.getByText('Browse')
  fireEvent.click(screen.getByText('Line link'))
  const dialog = await screen.findByRole('dialog')
  expect(await within(dialog).findByText('two')).toBeInTheDocument()
  const tab = within(dialog).getByRole('tab', { selected: true })
  const panel = within(dialog).getByRole('tabpanel', { name: 'code.txt' })
  expect(tab).toHaveAttribute('aria-controls', panel.id)
  expect(panel).toHaveAttribute('aria-labelledby', tab.id)
  expect(within(dialog).queryByRole('button', { name: '右侧栏' })).toBeNull()
  fireEvent.click(within(dialog).getByRole('button', { name: '新建标签页' }))
  await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: '文件' })) })
  expect(within(dialog).getByRole('navigation')).toBeInTheDocument()
  await act(async () => { fireEvent.click(within(dialog).getByRole('tab', { name: 'code.txt' })) })
  expect(screen.getAllByRole('dialog')).toEqual([dialog])
  expect(within(dialog).queryByRole('navigation')).toBeNull()
  fireEvent.keyDown(dialog, { key: 'Escape' })
  await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull())
  await act(async () => { fireEvent.click(browse) })
  expect(screen.getAllByRole('tab')).toHaveLength(2)
  expect(screen.getByRole('tab', { selected: true })).toHaveAccessibleName('code.txt')
  fireEvent.click(screen.getByRole('button', { name: '关闭' }))
  expect(screen.queryByRole('dialog')).toBeNull()
})

it('waits for the new source before jumping and preserves subsequent manual scrolling', async () => {
  let version = 1
  let finish!: (response: Response) => void
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/metadata')) return Response.json({ name: 'code.txt', path: '/project/code.txt',
      version: String(version), kind: 'text', desktopAvailable: false, canOpen: false, size: 10 })
    if (version === 2) return new Promise<Response>(resolve => { finish = resolve })
    return new Response(version === 1 ? 'old' : 'one\ntwo\nthree')
  })
  const scroll = vi.spyOn(HTMLElement.prototype, 'scrollIntoView')
  try {
    const { container } = render(<Browser />)
    const link = screen.getByText('Line link')
    await act(async () => { fireEvent.click(link) })
    scroll.mockClear()
    version = 2
    await act(async () => { fireEvent.click(link) })
    expect(scroll).not.toHaveBeenCalled()
    await act(async () => finish(new Response('one\ntwo')))
    expect(scroll).toHaveBeenCalledOnce()
    expect(scroll.mock.contexts[0]).toHaveTextContent('two')
    fireEvent.scroll(container.querySelector('.file-preview-body')!, { target: { scrollTop: 234 } })
    version = 3
    await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'code.txt' })) })
    expect(container.querySelector('.file-preview-body')).toHaveProperty('scrollTop', 234)
    expect(scroll).toHaveBeenCalledOnce()
  } finally { scroll.mockRestore() }
})

it.each(['after scroll', 'before scroll', 'before load'])('restores a tall image when switching %s despite an initial zero offset', async timing => {
  vi.stubGlobal('URL', class extends URL {
    static createObjectURL() { return 'blob:picture' }
    static revokeObjectURL() {}
  })
  vi.stubGlobal('fetch', async (url: string) => {
    if (url.includes('/list')) return Response.json({ path: '/project', truncated: false, entries: [{ name: 'tall.png', kind: 'file' }] })
    if (url.includes('/metadata')) return Response.json({ name: 'tall.png', path: '/project/tall.png',
      version: '1', kind: 'image', desktopAvailable: false, canOpen: false, size: 10 })
    return new Response('picture')
  })
  const { container } = render(<Browser />)
  const body = () => container.querySelector('.file-preview-body')!
  fireEvent.click(screen.getByText('Browse'))
  fireEvent.click(screen.getByRole('button', { name: '文件' }))
  fireEvent.click(await screen.findByRole('button', { name: 'tall.png' }))
  const image = await screen.findByRole('img', { name: 'tall.png' })
  if (timing !== 'before load') fireEvent.load(image)
  body().scrollTop = 710
  if (timing === 'after scroll') fireEvent.scroll(body())
  fireEvent.click(screen.getByRole('button', { name: '新建标签页' }))
  await act(async () => { fireEvent.click(screen.getByRole('tab', { name: 'tall.png' })) })
  fireEvent.scroll(body(), { target: { scrollTop: 0 } })
  fireEvent.load(screen.getByRole('img', { name: 'tall.png' }))
  expect(body()).toHaveProperty('scrollTop', 710)
})
