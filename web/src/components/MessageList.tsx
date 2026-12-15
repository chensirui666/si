import { NoticeText, skillSourceKey } from '../i18n/messages'
import { useTranslation } from 'react-i18next'
import { useMemo, useRef } from 'react'
import { Clock3Icon } from 'lucide-react'
import type { ActiveContent, ConversationMessage, ConversationSnapshot, NestedToolCallRecord, RunRecord, RunningState, SaveFailure, SkillInvocationView, PendingMessage, UserQuestionBatch } from '@agent-learning/server/protocol'
import type { LocalSubmission } from '../types'
import { AssistantMessage, type AssistantEntry } from './AssistantMessage'
import { SentAttachments } from './MessageAttachments'
import { QuestionReply } from './QuestionReply'
import { SaveFailureNotice } from './SaveFailureNotice'
import { SubmissionRetryButton, type SubmissionRetry } from './SubmissionRetryButton'
import { FileChangesSummary } from './FileChangesSummary'
import { groupFileChanges } from '../chat/file-changes'
import { sessionFileUrl } from '../chat/client'
import { collectDeliverables, matchDeliverable, parseFileLink, type OpenFile } from '../chat/deliverables'
import { PresentedFiles, type FileCardAction } from './PresentedFiles'
import { QuoteSelection } from './QuoteSelection'

type MessageRow =
  | { type: 'user'; id: string; text: string; local?: LocalSubmission; pendingSteering?: true; goalContinuation?: true; runId?: string; clientMessageId?: string; skill?: SkillInvocationView; attachments?: ConversationMessage['attachments']; references?: LocalSubmission['references'] }
  | { type: 'assistant'; id: string; userId: string; goalRound: boolean; messages: AssistantEntry[] }

export function MessageList({ messages, activeContent = [], running = null, showRetry = true, runs = [], saveFailures = [], delegationOutputs = [], nestedToolCalls, steering = [], questions = [], onOpenQuestion, onQuote, fileSessionId, fileDirectory, onOpenFile, onFileAction, ...retry }: SubmissionRetry & {
  messages: readonly (ConversationMessage | LocalSubmission)[]
  activeContent?: readonly ActiveContent[]
  running?: RunningState
  showRetry?: boolean
  runs?: readonly RunRecord[]
  saveFailures?: readonly SaveFailure[]
  delegationOutputs?: Readonly<NonNullable<ConversationSnapshot['delegationOutputs']>>
  nestedToolCalls?: Readonly<NonNullable<ConversationSnapshot['nestedToolCalls']>>
  steering?: readonly PendingMessage[]
  questions?: readonly UserQuestionBatch[]
  onOpenQuestion?: (batch: UserQuestionBatch) => void
  onQuote?: (text: string) => void
  fileSessionId?: string
  fileDirectory?: string
  onOpenFile?: OpenFile
  onFileAction?: FileCardAction
}) {
  const { t } = useTranslation()
  const markdownFiles = useMemo(() => fileSessionId && onOpenFile ? {
    link: parseFileLink,
    open: onOpenFile,
    url: (path: string, image?: boolean) => sessionFileUrl(`session:${fileSessionId}`, image ? 'content' : 'download', path, { image }),
  } : undefined, [fileSessionId, onOpenFile])
  const list = useRef<HTMLElement>(null)
  const rows: MessageRow[] = []
  const toolResults = new Map<string, Map<number, ConversationMessage>>()
  const toolResultsById = new Map<string, ConversationMessage>()
  const nestedByAssistant = new Map<string, NestedToolCallRecord[]>()
  for (const call of nestedToolCalls ?? []) {
    const id = call.parent.assistantMessageId
    const calls = nestedByAssistant.get(id) ?? []
    calls.push(call)
    nestedByAssistant.set(id, calls)
  }
  const completedOutputs = new Map<string, Map<number, string>>()
  for (const { assistantMessageId, contentIndex, output } of delegationOutputs) {
    const outputs = completedOutputs.get(assistantMessageId) ?? new Map()
    outputs.set(contentIndex, output)
    completedOutputs.set(assistantMessageId, outputs)
  }
  const taskRuns = new Map(runs.filter(run => run.kind === 'task').map(run => [run.id, run]))
  const assistantRuns = new Map<string, string>()
  const argumentPaths = new Map<string, string>()
  let latestRunId: string | undefined
  let userId = ''
  let goalRound = false
  const optimisticSteering: MessageRow[] = []
  const recorded = new Set<string>()
  const lateReplies = new Map(questions.filter(batch => batch.replyKind === 'late').map(batch => [`question:${batch.id}`, batch]))
  for (const item of messages) {
    if ('state' in item) {
      if (item.kind === 'compaction') continue
      const row = { type: 'user' as const, id: item.clientMessageId, clientMessageId: item.clientMessageId, text: item.text, local: item, attachments: item.attachments, references: item.references }
      if (item.mode === 'steer' && item.state !== 'failed') optimisticSteering.push(row)
      else rows.push(row)
      continue
    }
    const { id, message, toolCall } = item
    if (message.role === 'user') {
      userId = item.runId ?? id
      if (!item.steering && !item.extension) latestRunId = userId
      const source = taskRuns.get(userId)?.goal?.source
      goalRound = !item.steering && (item.goalContinuation === true || source === 'create')
      if (item.clientMessageId) recorded.add(item.clientMessageId)
      rows.push({ type: 'user', id, runId: userId, clientMessageId: item.clientMessageId, skill: item.skillInvocation, attachments: item.attachments, references: item.references,
        goalContinuation: item.goalContinuation,
        text: item.goalContinuation ? '' : typeof message.content === 'string' ? message.content : message.content.filter(block => block.type === 'text').map(block => block.text).join('') })
    } else if (message.role === 'assistant') {
      // The server's completion message carries the run ID. Render the conclusion
      // from the run so a pending user submission cannot split it from the answer.
      if (item.runId && taskRuns.get(item.runId)?.goalCheck?.outcome === 'done') continue
      const previous = rows.at(-1)
      const entry = { id, message }
      const runId = item.runId ?? userId
      assistantRuns.set(id, runId)
      if (onOpenFile) message.content.forEach((block, index) => {
        if (block.type === 'toolCall' && (block.name === 'write' || block.name === 'edit') &&
          typeof block.arguments.path === 'string') argumentPaths.set(`${id}:${index}`, block.arguments.path)
      })
      if (previous?.type === 'assistant' && previous.userId === runId) previous.messages.push(entry)
      else rows.push({ type: 'assistant', id, userId: runId, goalRound, messages: [entry] })
    } else if (message.role === 'toolResult' && toolCall) {
      toolResultsById.set(id, item)
      const results = toolResults.get(toolCall.assistantMessageId) ?? new Map()
      results.set(toolCall.contentIndex, item)
      toolResults.set(toolCall.assistantMessageId, results)
    }
  }
  for (const item of steering) {
    if (recorded.has(item.clientMessageId)) continue
    rows.push({ type: 'user', id: item.clientMessageId, clientMessageId: item.clientMessageId, text: item.text, attachments: item.attachments, pendingSteering: true })
  }
  rows.push(...optimisticSteering)
  const questionsByAssistant = new Map<string, Map<string, UserQuestionBatch>>()
  for (const batch of questions) {
    const entries = questionsByAssistant.get(batch.assistantMessageId) ?? new Map()
    entries.set(batch.toolCallId, batch)
    questionsByAssistant.set(batch.assistantMessageId, entries)
  }
  const answered = new Set(rows.flatMap(row => row.type === 'assistant' ? [row.userId] : []))
  const lastAssistant = new Map(rows.flatMap(row => row.type === 'assistant' ? [[row.userId, row.id] as const] : []))
  const deliverables = onOpenFile ? collectDeliverables(toolResultsById.values(), assistantRuns, argumentPaths, fileDirectory) : new Map()
  const shown = new Set<string>()
  const summaryRow = latestRunId && !(running?.kind === 'task' && running.runId === latestRunId)
    && taskRuns.get(latestRunId)?.status !== 'running' ? lastAssistant.get(latestRunId) : undefined
  const changedFiles = summaryRow ? groupFileChanges([...toolResultsById.values()].filter(entry =>
    entry.toolCall && assistantRuns.get(entry.toolCall.assistantMessageId) === latestRunId)) : []

  return (
    <section ref={list} className="message-list" role="region" aria-label={t('chat.messages')} tabIndex={0}>
        <ol className="message-items">
          {rows.flatMap(row => row.type === 'user' && (taskRuns.has(row.id) || running?.kind === 'task' && running.runId === row.id && running.retry) && !answered.has(row.id)
            ? [row, { type: 'assistant' as const, id: `pending:${row.id}`, userId: row.id, goalRound: false, messages: [] }]
            : [row]).filter(row => row.type === 'assistant' || !row.goalContinuation).map((row, index, displayedRows) => {
            const runId = row.type === 'assistant' ? row.userId : row.runId ?? row.id
            const isLatest = row.type === 'assistant' && (lastAssistant.get(runId) === row.id || !row.messages.length)
            const isRunning = running?.kind === 'task' && isLatest && row.userId === running.runId
            const run = runs.find(item => item.id === runId)
            const turn = deliverables.get(runId)
            const settled = running?.runId !== runId && run?.status !== 'running'
            const files = markdownFiles && settled && turn
              ? { ...markdownFiles, match: (value: string) => matchDeliverable(value, turn, fileDirectory) }
              : markdownFiles
            const failure = saveFailures.find(item => item.runId === runId)
            const next = displayedRows[index + 1]
            const endsTurn = row.type === 'assistant' ? isLatest : !answered.has(runId) && (next?.type !== 'assistant' || next.userId !== runId)
            const activity = isLatest ? taskRuns.get(runId) : undefined
            const goalEvidence = activity?.goalCheck?.evidence.flatMap(id => {
              const result = toolResultsById.get(id)
              return result ? [result] : []
            })
            const first = row.type === 'assistant' && taskRuns.has(runId) && !shown.has(runId)
            const lateReply = row.type === 'user' && row.clientMessageId ? lateReplies.get(row.clientMessageId) : undefined
            const local = row.type === 'user' ? row.local : undefined
            const submissionStatus = local?.accepted ? 'chat.accepted' : local?.state === 'pending' ? 'chat.sending'
              : local?.state === 'failed' ? 'chat.sendFailed' : 'chat.notConfirmed'
            const submissionError = local?.errorMessage
            const waiting = row.type === 'user' && (row.pendingSteering || local?.accepted?.kind === 'steering')
            const submitting = local?.mode === 'steer' && local.state === 'pending' && !local.accepted
            const steeringStatus = waiting ? t('chat.steeringWaiting') : submitting ? t('chat.steerSending') : undefined
            if (first) shown.add(runId)
            const layout = row.type === 'assistant' ? ' message-item-assistant' : ''
            return <li className={`message-item${layout}`} key={first ? `run:${runId}` : row.type === 'user' ? row.clientMessageId ?? row.id : row.id} data-message-id={row.id} data-run-status={run?.status}>
            {row.type === 'assistant'
              ? <AssistantMessage showRetry={showRetry} messages={row.messages} activeContent={activeContent} toolResults={toolResults} nestedToolCalls={row.messages.flatMap(entry => nestedByAssistant.get(entry.id) ?? [])} completedOutputs={completedOutputs} restored={run?.restored} saveFailure={failure} run={activity} files={files} onOpenFile={onOpenFile}
                running={isRunning ? running : null} goalRound={row.goalRound} goalEvidence={goalEvidence} toolQuestions={questionsByAssistant} onOpenQuestion={onOpenQuestion} />
              : <>
                {lateReply ? <QuestionReply batch={lateReply} />
                  : row.text && <div className="message-text">{row.clientMessageId?.startsWith('question:') ? t('question.lateReply') : row.text}<br /></div>}
                {row.attachments && <SentAttachments attachments={row.attachments} previews={row.local?.accepted ? undefined : row.local?.attachmentPreviews} />}
                {!!row.references?.length && <div className="reference-list" role="group" aria-label={t('chat.messageReferences')}>
                  {row.references.map(ref => <span className="reference-draft" key={ref.sourceSessionId}>Session · {ref.label}</span>)}
                </div>}
                {row.skill && <div className="submission-status" data-skill-status={row.skill.status}>
                  {row.skill.status === 'loaded'
                    ? t('chat.skillLoaded', { name: row.skill.name })
                    : t('chat.skillLoadFailed', { name: row.skill.name, reason: row.skill.reason })}
                  {' · '}{t(skillSourceKey[row.skill.source])}
                </div>}
                {steeringStatus && <span className="steering-status" role="status" title={steeringStatus}>
                  <Clock3Icon aria-hidden="true" />
                  <span className="sr-only">{steeringStatus}</span>
                </span>}
                {local && !steeringStatus && <div className="submission-status" data-state={local.state}>
                  <span>{t(submissionStatus)}</span>
                  {submissionError?.key === submissionStatus
                    ? submissionError.detail && submissionError.detail !== t(submissionStatus) && <p>{submissionError.detail}</p>
                    : submissionError && <p><NoticeText notice={submissionError} /></p>}
                  <SubmissionRetryButton local={local} {...retry} />
                </div>}
              </>}
            {row.type === 'assistant' && isLatest && settled && turn && onOpenFile &&
              <PresentedFiles files={turn.files} workspace={fileDirectory} onOpenFile={onOpenFile} onFileAction={onFileAction} />}
            {row.type === 'assistant' && row.id === summaryRow && changedFiles.length > 0 && <FileChangesSummary files={changedFiles} onOpenFile={onOpenFile} />}
            {endsTurn && failure && <SaveFailureNotice failure={failure} />}
          </li>})}
        </ol>
        {onQuote && <QuoteSelection list={list} onQuote={onQuote} />}
    </section>
  )
}
