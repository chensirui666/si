import { CheckIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import { Button } from '../ui/button'
import { InlineFeedback } from '../ui/feedback'
import { useCopyFeedback } from './use-copy-feedback'

export function CodeBlock({ code, language }: { code: string; language?: string | null }) {
  const { t } = useTranslation()
  const { result, copy } = useCopyFeedback(code, () => navigator.clipboard.writeText(code))

  return <div className="markdown-code">
    <div className="markdown-code-header" data-copy-exclude>
      <span>{language}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => { void copy() }}>
        {result === true && <CheckIcon aria-hidden="true" />}
        {t(result === true ? 'markdown.copied' : 'markdown.copy')}
      </Button>
      <span className="sr-only" role="status">{result === true ? t('markdown.copied') : ''}</span>
    </div>
    {result === false && <div data-copy-exclude><InlineFeedback className="markdown-copy-error" role="status">{t('markdown.copyFailed')}</InlineFeedback></div>}
    <pre><code>{code}</code></pre>
  </div>
}
