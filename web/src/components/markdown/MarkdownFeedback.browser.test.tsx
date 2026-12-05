import { expect, test } from '@playwright/experimental-ct-react'
import { ToastProvider } from '../ui/feedback'
import { MarkdownText } from './MarkdownText'

test('窄屏复制失败只显示一次浮层，离开正文后自动收起', async ({ mount, page }) => {
  await page.setViewportSize({ width: 320, height: 640 })
  await page.clock.install()
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, 'writeText', {
      value: () => Promise.reject(new DOMException('Denied', 'NotAllowedError')),
    })
  })
  const component = await mount(<ToastProvider><MarkdownText text={'```ts\nconst count = 1\n```'} /></ToastProvider>)
  await component.getByRole('button', { name: '复制', exact: true }).click()
  const toast = page.getByRole('status').filter({ hasText: '复制失败，请重试或手动选中代码' })
  await expect(toast).toBeVisible()
  await expect(toast).toHaveCount(1)
  await expect(toast).toBeInViewport({ ratio: 1 })
  await component.update(<ToastProvider><p>已切换区域</p></ToastProvider>)
  await expect(toast).toBeVisible()
  await page.clock.runFor(4100)
  await expect(toast).toHaveCount(0)
})
