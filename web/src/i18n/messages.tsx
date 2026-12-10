import type { SkillSource, UserQuestionBatch } from '@agent-learning/server/protocol'
import type { AssistantMessage } from '@agent-learning/model'
import { isModelInteractionErrorCode } from '@agent-learning/model/selection'
import type { TFunction } from 'i18next'
import { useTranslation } from 'react-i18next'
import { i18n } from './copy'
import type { CopyKey } from './en'

export const skillSourceKey = {
  'project-si': 'chat.skillProject',
  'project-agents': 'chat.skillProject',
  'user-si': 'chat.skillPersonal',
  'user-agents': 'chat.skillPersonal',
  bundled: 'chat.skillBundled',
  plugin: 'chat.skillPlugin',
} as const satisfies Record<SkillSource, CopyKey>

export function questionStatusKey(batch: UserQuestionBatch): CopyKey {
  if (batch.status === 'answered' && batch.answers?.length === batch.questions.length
    && batch.answers.every(answer => !answer.selected.length && !answer.custom?.trim())) return 'question.skipped'
  return batch.replyKind === 'late' ? 'question.lateReply' : `question.status.${batch.status}`
}

export type Notice = { key: CopyKey; detail?: string; label?: CopyKey; status?: number; upstreamStatus?: number }

export function noticeSummary(t: TFunction, notice: Notice) {
  return t(notice.key, { label: notice.label ? t(notice.label) : '', status: notice.status, upstreamStatus: notice.upstreamStatus })
}

export function assistantErrorText(t: TFunction, message: AssistantMessage) {
  return isModelInteractionErrorCode(message.errorCode) ? t(`model.error.${message.errorCode}`) : message.errorMessage
}

export class RequestError extends Error {
  constructor(readonly notice: Notice) {
    super(notice.detail ?? noticeSummary(i18n.t, notice))
  }
}

export function errorNotice(key: CopyKey, error: unknown): Notice {
  return error instanceof RequestError ? error.notice : { key, detail: error instanceof Error ? error.message : undefined }
}

export function writeOutcomeUncertain(notice: Notice): boolean {
  return notice.key === 'request.network' || notice.key === 'request.invalid'
    || notice.status === 408 || (notice.status ?? 0) >= 500
}

export function NoticeText({ notice }: { notice: Notice }) {
  const { t } = useTranslation()
  const summary = noticeSummary(t, notice)
  return <>{summary}{notice.detail && notice.detail !== summary && <> · <span>{notice.detail}</span></>}</>
}
