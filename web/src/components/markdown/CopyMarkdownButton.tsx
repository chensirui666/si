import { CheckIcon, CopyIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { InlineFeedback } from '../ui/feedback'
import { useCopyFeedback } from './use-copy-feedback'

export function CopyMarkdownButton({ label, markdown, getElements }: {
  label: string
  markdown: string
  getElements: () => Iterable<Element>
}) {
  const { t } = useTranslation()
  const { result, copy } = useCopyFeedback(markdown, async () => {
    const content = document.createElement('div')
    for (const element of getElements()) content.append(element.cloneNode(true))
    content.querySelectorAll('[data-copy-exclude]').forEach(element => element.remove())
    if (typeof ClipboardItem === 'function' && navigator.clipboard.write && content.innerHTML) {
      try {
        await navigator.clipboard.write([new ClipboardItem({
          'text/plain': new Blob([markdown], { type: 'text/plain' }),
          'text/html': new Blob([content.innerHTML], { type: 'text/html' }),
        })])
        return
      } catch { /* Some browsers only accept the plain-text clipboard write. */ }
    }
    await navigator.clipboard.writeText(markdown)
  })

  const Icon = result === true ? CheckIcon : CopyIcon
  const title = result === true ? t('markdown.copied') : label
  return <span className="markdown-copy" data-copy-exclude>
    <Button type="button" variant="ghost" size="icon-sm" aria-label={title} title={title} onClick={() => { void copy() }}>
      <Icon aria-hidden="true" />
    </Button>
    <span className="sr-only" role="status">{result === true ? t('markdown.copied') : ''}</span>
    {result === false && <InlineFeedback as="span" className="markdown-copy-feedback" role="status">{t('markdown.copyContentFailed')}</InlineFeedback>}
  </span>
}
