import { useEffect, useRef, useState } from 'react'
import { ArrowUpIcon, CheckIcon, MessageSquareTextIcon, PencilIcon, Trash2Icon, XIcon } from 'lucide-react'
import { useTranslation } from 'react-i18next'
import type { ConversationSnapshot, InteractionState, QueueAction } from '@agent-learning/server/protocol'
import { updateQueuedMessage } from '../chat/client'
import { errorNotice, NoticeText, writeOutcomeUncertain, type Notice } from '../i18n/messages'
import { Button } from './ui/button'
import { InlineFeedback } from './ui/feedback'
import { Textarea } from './ui/textarea'
import './conversation-interaction.css'

export function MessageQueue({ value, sessionId, disabled, canSteer, snapshot, onSync }: {
  value: InteractionState['queue']
  sessionId: string
  disabled: boolean
  canSteer: boolean
  snapshot: ConversationSnapshot | null
  onSync(): void
}) {
  const { t } = useTranslation()
  const [editing, setEditing] = useState<{ id: string; text: string }>()
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<Notice>()
  const [unconfirmed, setUnconfirmed] = useState<{ id: string; change: QueueAction; before: ConversationSnapshot | null }>()
  const latestSnapshot = useRef(snapshot)
  useEffect(() => { latestSnapshot.current = snapshot }, [snapshot])

  const confirmedSnapshot = unconfirmed && snapshot !== unconfirmed.before ? snapshot : null
  const checked = !!confirmedSnapshot
  const item = unconfirmed && value.items.find(item => item.clientMessageId === unconfirmed.id)
  const steering = confirmedSnapshot?.interaction?.steering.some(item => item.clientMessageId === unconfirmed?.id)
  const sent = confirmedSnapshot?.messages.find(item => item.clientMessageId === unconfirmed?.id && item.message.role === 'user')
  const change = unconfirmed?.change
  const observed = checked && (change?.action === 'edit'
    ? item?.text === change.text || sent?.message.content === change.text
    : change?.action === 'steer' ? steering || sent?.steering : !item && !steering && !sent)
  const confirmedId = observed ? unconfirmed?.id : undefined
  useEffect(() => {
    if (!confirmedId) return
    setUnconfirmed(undefined)
    setEditing(current => current?.id === confirmedId ? undefined : current)
  }, [confirmedId])

  function check(id: string, change: QueueAction) {
    setUnconfirmed({ id, change, before: latestSnapshot.current })
  }

  const locked = disabled || busy || !!unconfirmed && !checked
  async function apply(id: string, change: QueueAction) {
    if (locked) return
    setBusy(true)
    setError(undefined)
    setUnconfirmed(undefined)
    try {
      const result = await updateQueuedMessage(sessionId, id, change)
      const expected = change.action === 'edit' ? 'queued' : change.action === 'steer' ? 'steering' : 'deleted'
      if (result.status !== expected) setError({ key: 'queue.unavailable' })
      else if (change.action === 'edit') setEditing(undefined)
    } catch (error) {
      const notice = errorNotice('queue.updateFailed', error)
      if (writeOutcomeUncertain(notice)) check(id, change)
      else setError(notice)
    } finally {
      setBusy(false)
      onSync()
    }
  }

  if (!value.items.length && !value.paused && !error && (!unconfirmed || observed)) return null
  return <section className="message-queue" aria-label={t('queue.label')}>
    {value.paused && <p className="interaction-note" role="status">{t('queue.paused')} · {value.paused}</p>}
    {value.items.length > 0 && <ul>
      {value.items.map(item => {
        const id = item.clientMessageId
        const attachments = item.attachments ?? []
        const text = [...attachments.map(attachment => attachment.mediaType.startsWith('image/') ? '[image]' : `[${attachment.name}]`), item.text].filter(Boolean).join(' ')
        const edit = editing?.id === id && confirmedId !== id ? editing : undefined
        return <li key={id} data-queue-id={id}>
          <MessageSquareTextIcon className="queue-leading" aria-hidden="true" />
          {edit ? <Textarea aria-label={t('queue.edit')} autoFocus rows={1} value={edit.text} disabled={locked}
            onChange={event => setEditing({ id, text: event.target.value })}
            onKeyDown={event => { if (event.key === 'Escape') setEditing(undefined) }} /> : <span className="queue-text" title={text}>{text}</span>}
          <div className="queue-actions">
            {edit ? <>
              <Button type="button" variant="ghost" size="icon-sm" title={t('common.save')} aria-label={t('common.save')}
                disabled={locked || !edit.text.trim()} onClick={() => void apply(id, { action: 'edit', text: edit.text })}><CheckIcon /></Button>
              <Button type="button" variant="ghost" size="icon-sm" title={t('common.cancel')} aria-label={t('common.cancel')}
                disabled={locked} onClick={() => {
                  setEditing(undefined)
                  setError(undefined)
                  if (unconfirmed?.id === id) setUnconfirmed(undefined)
                }}><XIcon /></Button>
            </> : <>
              <Button type="button" variant="ghost" size="icon-sm" title={t('queue.edit')} aria-label={t('queue.edit')}
                disabled={locked || attachments.length > 0} onClick={() => setEditing({ id, text: item.text })}><PencilIcon /></Button>
              <Button type="button" variant="ghost" size="icon-sm" className="text-destructive" title={t('queue.remove')} aria-label={t('queue.remove')}
                disabled={locked} onClick={() => void apply(id, { action: 'delete' })}><Trash2Icon /></Button>
              <Button type="button" variant="ghost" size="icon-sm" title={t('queue.steer')} aria-label={t('queue.steer')}
                disabled={locked || !canSteer} onClick={() => void apply(id, { action: 'steer' })}><ArrowUpIcon /></Button>
            </>}
          </div>
        </li>
      })}
    </ul>}
    {error && <InlineFeedback role="alert"><NoticeText notice={error} /></InlineFeedback>}
    {unconfirmed && !observed && <InlineFeedback tone="warning" role="status">
      {t(!checked ? 'queue.updateUnconfirmed' : item ? 'queue.retryChange' : 'queue.itemMoved')}
      {!checked && <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => {
        check(unconfirmed.id, unconfirmed.change)
        onSync()
      }}>{t('common.checkAgain')}</Button>}
    </InlineFeedback>}
  </section>
}
