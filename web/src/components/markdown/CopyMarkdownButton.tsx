import { useState } from 'react'
import { CheckIcon, CopyIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { useToast } from '../ui/feedback'

export function CopyMarkdownButton({ label, markdown, getElements, size = 'icon-sm' }: {
  label: string
  markdown: string
  getElements: () => Iterable<Element>
  size?: 'icon-sm' | 'icon-xs'
}) {
  const { t } = useTranslation()
  const toast = useToast()
  const [copiedMarkdown, setCopiedMarkdown] = useState<string>()
  const copied = copiedMarkdown === markdown

  async function copy() {
    try {
      const content = document.createElement('div')
      for (const element of getElements()) content.append(element.cloneNode(true))
      content.querySelectorAll('[data-copy-exclude]').forEach(element => element.remove())
      if (typeof ClipboardItem === 'function' && navigator.clipboard.write && content.innerHTML) {
        try {
          await navigator.clipboard.write([new ClipboardItem({
            'text/plain': new Blob([markdown], { type: 'text/plain' }),
            'text/html': new Blob([content.innerHTML], { type: 'text/html' }),
          })])
        } catch {
          await navigator.clipboard.writeText(markdown)
        }
      } else await navigator.clipboard.writeText(markdown)
      setCopiedMarkdown(markdown)
    } catch {
      setCopiedMarkdown(undefined)
      toast(t('markdown.copyContentFailed'), { tone: 'error' })
    }
  }

  const Icon = copied ? CheckIcon : CopyIcon
  const title = copied ? t('markdown.copied') : label
  return <span className="markdown-copy" data-copy-exclude>
    <Button type="button" variant="ghost" size={size} aria-label={title} title={title} onClick={() => { void copy() }}>
      <Icon aria-hidden="true" />
    </Button>
    <span className="sr-only" role="status">{copied ? t('markdown.copied') : ''}</span>
  </span>
}
