import type { ModelDiscovery, ModelSelection } from '@agent-learning/model'
import { expect, test } from '@playwright/experimental-ct-react'
import { ModelPicker } from './ModelPicker'

const first = { provider: 'a', modelId: 'first', reasoningEffort: 'high' } as const
const second = { provider: 'b', modelId: 'second' } as const
const discovery: ModelDiscovery = {
  configVersion: 'test-version',
  providers: [
    { id: 'a', name: 'Provider A', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' } },
    { id: 'b', name: 'Provider B', kind: 'builtin' as const, authMethods: ['api_key' as const], authType: 'api_key' as const, authSource: 'file' as const, status: { state: 'configured' } },
  ],
  models: [
    { id: 'first', name: 'Model A', provider: 'a', api: 'test', contextWindow: 8000, maxTokens: 1000,
      reasoningEfforts: ['low', 'high'], defaultReasoningEffort: 'high' },
    { id: 'second', name: 'Model B', provider: 'b', api: 'test', contextWindow: 8000, maxTokens: 1000 },
  ],
}

test('模型搜索按提供方分组，目标没有推理档位时选择只包含模型', async ({ mount, page }) => {
  const selected: ModelSelection[] = []
  const onSelect = (selection: ModelSelection) => { selected.push(selection) }
  const props = { discovery, disabled: false, placeholder: '选择模型', onSelect }
  const component = await mount(<ModelPicker {...props} selection={first} model={discovery.models[0]} />)
  const effort = page.getByRole('combobox', { name: '推理强度' })
  const model = page.getByRole('combobox', { name: '模型', exact: true })
  for (const control of [model, effort]) {
    await expect(control).toHaveCSS('background-color', 'rgba(0, 0, 0, 0)')
    await expect(control).toHaveCSS('border-top-width', '0px')
    await expect(control).toHaveCSS('box-shadow', 'none')
    await control.hover()
    await expect(control).toHaveCSS('background-color', 'rgb(240, 240, 238)')
  }
  await expect(effort).toHaveText('高')
  await effort.press('Enter')
  await expect(page.getByRole('option').allTextContents()).resolves.toEqual(['低', '高'])
  await page.keyboard.press('Escape')
  await expect(effort).toBeFocused()
  await model.press('Enter')
  const search = page.getByRole('searchbox', { name: '搜索模型' })
  await expect(search).toBeFocused()
  await search.fill('second')
  await expect(page.getByRole('group', { name: 'Provider A' })).toHaveCount(0)
  await page.getByRole('group', { name: 'Provider B' }).getByRole('button', { name: 'Model B' }).click()
  await expect.poll(() => selected).toEqual([{ ...second, directoryVersion: 1 }])
  await component.update(<ModelPicker {...props} selection={second} model={discovery.models[1]} />)
  await expect(model).toHaveText('Model B')
  await expect(effort).toHaveCount(0)
})
