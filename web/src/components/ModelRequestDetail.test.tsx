import { act, render, screen } from '@testing-library/react'
import { expect, it } from 'vitest'
import { i18n } from '../i18n/copy'
import { ModelRequestDetail } from './ModelRequestDetail'

it('shows a late image rejection in English even when the stream also carries a generic model failure', async () => {
  try {
    await act(() => i18n.changeLanguage('en'))
    render(<ModelRequestDetail ending={{
      role: 'assistant', api: 'openai-completions', provider: 'gateway', model: 'text-only', timestamp: 1,
      content: [], stopReason: 'error', errorCode: 'model_image_unsupported',
      errorMessage: '所选模型不支持图片，请移除图片或更换模型。', failure: { kind: 'configuration' },
    }} />)
    expect(screen.getByText(/does not support images/)).toBeVisible()
    expect(screen.queryByText(/所选模型不支持图片/)).not.toBeInTheDocument()
  } finally { await act(() => i18n.changeLanguage('zh-CN')) }
})
