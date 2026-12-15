import { useState } from 'react'
import { useTranslation } from 'react-i18next'
import { HighlightedCode } from '../HighlightedCode'
import { codeLanguage } from '../code-language'
import { Button } from '../ui/button'
import { useToast } from '../ui/feedback'

export function CodeBlock({ code, language, stable = true }: { code: string; stable?: boolean; language?: string | null }) {
  const { t } = useTranslation()
  const toast = useToast()
  const [copiedCode, setCopiedCode] = useState<string>()
  const copied = copiedCode === code

  async function copy() {
    try {
      await navigator.clipboard.writeText(code)
      setCopiedCode(code)
    } catch {
      setCopiedCode(undefined)
      toast(t('markdown.copyFailed'), { tone: 'error' })
    }
  }

  return <div className="markdown-code">
    <div className="markdown-code-header" data-copy-exclude>
      <span>{language}</span>
      <Button type="button" variant="ghost" size="sm" onClick={() => { void copy() }}>
        {t(copied ? 'markdown.copied' : 'markdown.copy')}
      </Button>
      <span className="sr-only" role="status">{copied ? t('markdown.copied') : ''}</span>
    </div>
    <pre><HighlightedCode text={code} language={stable ? codeLanguage(language) : undefined} /></pre>
  </div>
}
