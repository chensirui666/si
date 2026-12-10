import { FileChangeIcon, FileChangePath, FileChangeStats, FileDiff } from './FileDiff'
import { useTranslation } from 'react-i18next'
import { assistantErrorText, NoticeText } from '../i18n/messages'
import { useRef, useState, type ReactElement, type ReactNode } from 'react'
import type { ActiveContent, ConversationMessage, GoalCheck, NestedToolCallRecord, RunRecord, RunningState, SaveFailure, UserQuestionBatch } from '@agent-learning/server/protocol'
import type { AssistantMessage as Message, ToolCall } from '@agent-learning/model'
import type { MarkdownFiles, OpenFile } from '../chat/deliverables'
import { FileShortcut } from './PresentedFiles'
import { MarkdownText } from './markdown/MarkdownText'
import { CopyMarkdownButton } from './markdown/CopyMarkdownButton'
import { ModelRequestDetail } from './ModelRequestDetail'
import { QuestionRecord } from './QuestionRecord'
import { RunStatus } from './RunStatus'
import { TaskFailure } from './TaskFailure'

export type AssistantEntry = { id: string; message: Message }
export type ToolResults = ReadonlyMap<string, ReadonlyMap<number, ConversationMessage>>
type ToolQuestions = ReadonlyMap<string, ReadonlyMap<string, UserQuestionBatch>>

type ToolState = 'preparing' | 'running' | 'ok' | 'error' | 'stopped' | 'denied' | 'unknown'
type ProcessSection = { key: string; run?: RunRecord; steps: ReactNode[] }

const nestedStates: Record<NestedToolCallRecord['status'], ToolState> = {
  running: 'running', succeeded: 'ok', failed: 'error', 'not-executed': 'denied', stopped: 'stopped', unknown: 'unknown',
}

const toolTargets: Readonly<Record<string, string>> = {
  read: 'path',
  bash: 'command',
  edit: 'path',
  write: 'path',
  find: 'pattern',
  grep: 'pattern',
  ls: 'path',
  web_search: 'query',
  web_fetch: 'urls',
}

function ProcessGroup({ running, run, children }: { running: boolean; run?: RunRecord; children: ReactNode }) {
  const { t } = useTranslation()
  const [choice, setChoice] = useState<{ running: boolean; open: boolean }>()
  const open = choice?.running === running ? choice.open : running
  return <details className="process-group" open={open}>
    <summary onClick={event => { event.preventDefault(); setChoice({ running, open: !open }) }}>{run ? <RunStatus run={run} /> : t('assistant.process')}</summary>
    <div className="process-steps">{children}</div>
  </details>
}

function ToolBlock({ block, argumentsText, running, executing, result, completedOutput, stopped, failure, unknown, unsaved, nested, onOpenFile }: {
  block: ToolCall
  argumentsText?: string
  running: boolean
  executing: boolean
  result?: ConversationMessage
  completedOutput?: string
  stopped: boolean
  failure?: string
  unknown?: boolean
  nested?: NestedToolCallRecord
  onOpenFile?: OpenFile
  unsaved?: SaveFailure['reason']
}) {
  const { t } = useTranslation()
  const targetKey = Object.hasOwn(toolTargets, block.name) ? toolTargets[block.name] : undefined
  const action = targetKey ? t(`tool.${block.name}`)
    : block.name === 'codemode' ? 'Code Mode' : block.name === 'subagent' ? `${t('tool.call')} · ${block.name}` : block.name || t('tool.call')
  const target = targetKey ? block.arguments[targetKey] : undefined
  const firstUrl = Array.isArray(target) ? target.find(value => typeof value === 'string') : undefined
  const [expanded, setExpanded] = useState(false)
  const label = typeof target === 'string' ? target : firstUrl
  if (unsaved) return <div className="tool-block tool-block-locked">
    <span>{t(unsaved === 'unconfirmed' ? 'tool.saveUnconfirmed' : 'tool.unsaved')}</span>
    <span className="tool-status" data-state="error" data-result="failure">{t('tool.status.error')}</span>
  </div>
  const outcome = result?.message.role === 'toolResult' ? result.message : undefined
  const state: ToolState = nested ? nestedStates[nested.status] : outcome ? ['permission_denied', 'hook_blocked'].includes(result?.toolErrorCode ?? '') ? 'denied'
    : result?.toolErrorCode === 'interrupted' ? 'stopped' : outcome.isError ? 'error' : 'ok'
    : executing ? 'running' : unknown ? 'unknown' : stopped ? 'stopped' : failure ? 'error' : running ? 'preparing' : 'error'
  const fileTool = block.name === 'edit' || block.name === 'write'
  const successfulFileTool = state === 'ok' && !nested && fileTool
  const change = successfulFileTool ? result?.fileChange : undefined
  const filePath = change?.displayPath ?? label
  const output = nested?.resultPreview ?? completedOutput ?? outcome?.content.flatMap(item => item.type === 'text' ? [item.text] : []).join('\n')
  const reason = output !== undefined || state === 'preparing' || state === 'running' ? undefined
    : state === 'unknown' ? t('tool.noSavedResult')
    : state === 'stopped' ? t('tool.cancelled')
    : failure ?? t('tool.noResult')
  const details = <details className={successfulFileTool ? 'tool-block file-change-tool' : 'tool-block'} onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary aria-expanded={successfulFileTool ? expanded : undefined}>
      {fileTool && <FileChangeIcon operation={change?.operation ?? (block.name === 'edit' ? 'edit' : 'overwrite')} />}
      {successfulFileTool ? <>
        <span className="file-change-tool-action">{action}</span>
        {filePath && <FileChangePath path={filePath} />}
      </> : <span className="process-preview">{action}{label && ` · ${label}`}</span>}
      {change?.added !== undefined && <FileChangeStats added={change.added} removed={change.removed} />}
      <span className="tool-status" data-state={state} data-result={state === 'ok' ? 'success' : state === 'error' ? 'failure' : undefined}>{t(`tool.status.${state}`)}</span>
    </summary>
    {change ? expanded && <FileDiff change={change} /> : <div className="tool-details">
      <div className="tool-detail-label">{t('tool.args')}</div>
      <pre>{argumentsText ?? (block.name === 'codemode' && typeof block.arguments.code === 'string'
        ? [typeof block.arguments.timeoutMs === 'number' ? `timeoutMs: ${block.arguments.timeoutMs}` : '', block.arguments.code].filter(Boolean).join('\n')
        : JSON.stringify(block.arguments, null, 2))}</pre>
      {block.argumentsError && <p className="message-error">{block.argumentsError}</p>}
      {reason && <p className="message-error">{reason}</p>}
      {output !== undefined && <>
        <div className="tool-detail-label">{t('tool.result')}</div>
        <pre className="tool-result">{output}</pre>
      </>}
    </div>}
  </details>
  const shortcutPath = nested ? nested.fileOperation?.path :
    block.name === 'read' || fileTool ? result?.fileOperation?.path ?? filePath : undefined
  return shortcutPath && onOpenFile ? <div className="file-shortcut-row">
    {details}<FileShortcut path={shortcutPath} onOpenFile={onOpenFile} />
  </div> : details
}

function GoalCheckRow({ check, evidence }: { check: GoalCheck; evidence: readonly ConversationMessage[] }) {
  const { t } = useTranslation()
  return <details className="tool-block goal-check">
    <summary>
      <span className="process-preview">{t('goal.check')}</span>
      <span className="tool-status" data-result={check.outcome === 'done' ? 'success' : undefined}>{t(`goal.check.${check.outcome}`)}</span>
    </summary>
    <div className="tool-details">
      <p>{check.reason}</p>
      {check.pauseReason && <p>{check.pauseReason}</p>}
      {evidence.length > 0 && <div className="tool-detail-label">{t('goal.check.evidence')}</div>}
      {evidence.map(({ id, message }) => {
        if (message.role !== 'toolResult') return null
        const title = Object.hasOwn(toolTargets, message.toolName) ? t(`tool.${message.toolName}`) : message.toolName
        const output = message.content.flatMap(block => block.type === 'text' ? [block.text] : []).join('\n')
        return <div key={id} className="goal-check-evidence">
          <div className="tool-detail-label">
            {title} · {t(message.isError ? 'tool.status.error' : 'tool.status.ok')}
          </div>
          {output ? <pre>{output}</pre> : <p>{t('goal.check.noText')}</p>}
        </div>
      })}
    </div>
  </details>
}

export function AssistantMessage({ messages, activeContent = [], running = null, run, showRetry = true, toolResults, goalRound = false, goalEvidence = [], nestedToolCalls = [], completedOutputs, toolQuestions, onOpenQuestion, restored, saveFailure, files, onOpenFile }: {
  messages: readonly AssistantEntry[]
  activeContent?: readonly ActiveContent[]
  running?: Extract<RunningState, { kind: 'task' }> | null
  run?: RunRecord
  showRetry?: boolean
  toolResults?: ToolResults
  goalRound?: boolean
  goalEvidence?: readonly ConversationMessage[]
  nestedToolCalls?: readonly NestedToolCallRecord[]
  completedOutputs?: ReadonlyMap<string, ReadonlyMap<number, string>>
  toolQuestions?: ToolQuestions
  onOpenQuestion?: (batch: UserQuestionBatch) => void
  restored?: true
  saveFailure?: SaveFailure
  files?: MarkdownFiles
  onOpenFile?: OpenFile
}) {
  const { t } = useTranslation()
  const response = useRef<HTMLDivElement>(null)
  const newestFirst = [...messages].reverse()
  const terminal = newestFirst.find(entry => entry.message.stopReason === 'aborted' || entry.message.stopReason === 'error')?.message
  const rows: (ReactElement | ProcessSection)[] = []
  const reply: string[] = []
  const goalAnswer: ReactElement[] = []
  const goalDone = run?.goalCheck?.outcome === 'done'
  const goalAnswerId = goalRound && goalDone ? newestFirst.find(entry =>
    entry.message.stopReason === 'stop' || entry.message.stopReason === 'length')?.id : undefined
  let process: ReactNode[] = []
  let processKey = ''
  let lastProcess: ProcessSection | undefined
  const retry = showRetry ? running?.retry : undefined
  const last = messages.at(-1)?.message
  const detailMessage = last && (last.stopReason === 'length' || last.stopReason === 'aborted'
    || last.stopReason === 'error' && (last.failure || last.errorCode !== 'context_overflow' || !running)) ? last : undefined
  const separateSummary = retry || detailMessage
  let activityRun = separateSummary ? undefined : run
  function flushProcess() {
    if (!process.length) return
    lastProcess = { key: processKey, run: activityRun, steps: process }
    rows.push(lastProcess)
    activityRun = undefined
    process = []
  }

  for (const { id, message } of messages) {
    const questions = toolQuestions?.get(id)
    message.content.forEach((block, index) => {
      const key = `${id}:${index}`
      const active = activeContent.find(item => item.messageId === id && item.contentIndex === index)
      if (block.type === 'text') {
        if (!block.text) return
        const streaming = active?.type === 'text'
        if (goalRound && id !== goalAnswerId) {
          if (!process.length) processKey = key
          process.push(<MarkdownText key={key} text={block.text} streaming={streaming} />)
          return
        }
        reply.push(block.text)
        const text = <MarkdownText key={key} text={block.text} streaming={streaming} files={files} response />
        if (goalRound) goalAnswer.push(text)
        else {
          flushProcess()
          rows.push(text)
        }
        return
      }
      const question = block.type === 'toolCall' && block.name === 'ask_user_question' ? questions?.get(block.id) : undefined
      if (question) {
        flushProcess()
        if (activityRun) {
          rows.push(<p className="run-status-line" key={`${key}:status`}><RunStatus run={activityRun} /></p>)
          activityRun = undefined
        }
        rows.push(<QuestionRecord key={key} batch={question} onOpen={onOpenQuestion && (() => onOpenQuestion(question))} />)
        return
      }
      if (block.type === 'thinking' && !block.thinking) return
      if (!process.length) processKey = key
      if (block.type === 'thinking') {
        const preview = block.thinking.trim().split(/\r?\n/, 1)[0]?.slice(0, 160)
        process.push(<details className="thinking-block" key={key}>
          <summary><span className="process-preview">{t(active?.type === 'thinking' ? 'assistant.thinkingActive' : 'assistant.thinking')}{preview && ` · ${preview}`}</span></summary>
          <MarkdownText text={block.thinking} streaming={active?.type === 'thinking'} />
        </details>)
      } else {
        const unsaved = saveFailure?.toolCall
        const result = toolResults?.get(id)?.get(index)
        const executing = running?.activeTools.find(tool => tool.assistantMessageId === id && tool.contentIndex === index)
        const actualArguments = result?.toolCall?.actualArguments ?? executing?.actualArguments
        process.push(<ToolBlock key={key} block={actualArguments ? { ...block, arguments: actualArguments } : block} argumentsText={active?.type === 'toolCall' ? active.argumentsText : undefined}
          running={running !== null}
          executing={!!executing}
          unknown={!running && restored && (message.stopReason === 'toolUse' || message.stopReason === 'stop')}
          unsaved={unsaved?.assistantMessageId === id && unsaved.contentIndex === index ? saveFailure?.reason : undefined}
          stopped={!running && terminal?.stopReason === 'aborted'}
          failure={message.stopReason === 'length' ? t('tool.truncated') : !running && terminal?.stopReason === 'error' ? t('tool.taskFailed') : undefined}
          result={result} onOpenFile={onOpenFile} completedOutput={block.name === 'subagent' ? completedOutputs?.get(id)?.get(index) : undefined} />)
        if (block.name === 'codemode') {
          const children = nestedToolCalls.filter(call => call.parent.assistantMessageId === id && call.parent.contentIndex === index)
          if (children.length) process.push(<div className="nested-tool-calls" key={`${key}:nested`}>
            {children.map(call => <ToolBlock key={call.id} nested={call.status === 'running' && !running ? { ...call, status: 'unknown' } : call}
              block={{ type: 'toolCall', id: call.id, name: call.name, arguments: call.argumentsPreview }}
              running={false} executing={false} stopped={false} onOpenFile={onOpenFile} />)}
          </div>)
        }
      }
    })
    const recoveringOverflow = message.errorCode === 'context_overflow' && !message.failure && (message !== last || running)
    if (message === detailMessage || recoveringOverflow) continue
    const ending = message.stopReason === 'length' ? 'assistant.length'
      : message.stopReason === 'aborted' ? 'assistant.aborted'
      : message.stopReason === 'error' ? 'assistant.failed' : null
    if (ending) {
      flushProcess()
      rows.push(message.stopReason === 'error'
        ? <TaskFailure key={`${id}:ending`} title={t('assistant.turnFailed')}>{assistantErrorText(t, message)}</TaskFailure>
        : <p key={`${id}:ending`} className="message-ending" role={message.stopReason === 'aborted' ? 'alert' : undefined}><NoticeText notice={{ key: ending, detail: message.errorMessage }} /></p>)
    }
  }
  flushProcess()
  if (run?.goalCheck) {
    const key = `goal-check:${run.id}`
    const check = <GoalCheckRow key={key} check={run.goalCheck} evidence={goalEvidence} />
    if (lastProcess) lastProcess.steps.push(check)
    else {
      processKey = key
      process.push(check)
      flushProcess()
    }
  }
  if (goalDone) {
    const text = t('goal.conclusion')
    goalAnswer.push(<MarkdownText key="goal-conclusion" text={text} response />)
    reply.push(text)
  }
  const summaryRun = separateSummary ? run : activityRun
  const durationOnly = detailMessage?.stopReason === 'error' || detailMessage?.stopReason === 'aborted'
  const markdown = reply.join('\n\n')
  return <div className="assistant-message" ref={response}>
    {summaryRun && (!durationOnly || summaryRun.finishedAt !== undefined) && <p className="run-status-line">
      <RunStatus run={summaryRun} durationOnly={durationOnly} />
    </p>}
    {rows.map(row => 'steps' in row
      ? <ProcessGroup key={row.key} running={running !== null} run={row.run}>{row.steps}</ProcessGroup> : row)}
    {goalAnswer}
    <ModelRequestDetail retry={retry} ending={detailMessage} />
    {!running && markdown.trim() && <div className="response-actions">
      <CopyMarkdownButton label={t('markdown.copyResponse')} markdown={markdown}
        getElements={() => response.current?.querySelectorAll(':scope > [data-response-text]') ?? []} />
    </div>}
  </div>
}
