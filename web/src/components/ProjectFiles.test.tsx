import { fireEvent, render, screen, waitFor, within } from '@testing-library/react'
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
    <Button onClick={event => controller.showTree(event.currentTarget)}>Browse</Button>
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
  expect(await screen.findByRole('alert')).toHaveTextContent('此文件不在当前项目内')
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
    fireEvent.click(await screen.findByRole('button', { name: 'file.ts' }))
    const normalized = exact.replaceAll('\r\n', '\n').slice(0, -1)
    await waitFor(() => expect(container.querySelector('.file-preview-code')?.textContent).toBe('x' + normalized))
    await vi.dynamicImportSettled()
    expect(highlight).not.toHaveBeenCalled()
    fireEvent.click(screen.getByRole('button', { name: '刷新文件' }))
    await waitFor(() => expect(highlight).toHaveBeenCalledWith(normalized, 'typescript'))
  } finally { highlight.mockRestore() }
})
