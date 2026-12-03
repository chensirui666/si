import { useTranslation } from 'react-i18next'
import type { SaveFailure } from '@agent-learning/server/protocol'
import { InlineFeedback } from './ui/feedback'

export function SaveFailureNotice({ failure, atTool = false }: { failure: SaveFailure; atTool?: boolean }) {
  const { t } = useTranslation()
  const reason = t(failure.reason === 'storage-full' ? 'save.diskFull' : 'save.writeFailed')
  const stage = t(atTool ? 'tool.unsaved' : `save.stage.${failure.stage}`)
  return <InlineFeedback tone={failure.reason === 'unconfirmed' ? 'warning' : 'error'} className="message-ending" role="alert">
    {failure.reason === 'unconfirmed'
      ? atTool ? `${t('tool.saveUnconfirmed')} · ${t('save.checkAfterRestart')}` : t('save.unconfirmed')
      : t('save.details', { stage, reason })}
  </InlineFeedback>
}
