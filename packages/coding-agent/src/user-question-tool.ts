import { Type } from 'typebox'
import { Check } from 'typebox/value'
import type { QuestionAnswer, UserQuestion } from './collaboration.js'
import type { CodingTool } from './tools.js'

export const ASK_USER_QUESTION_TOOL_NAME = 'ask_user_question'

const nonblank = { pattern: '\\S' }
const strictObject = { additionalProperties: false } as const
const parameters = Type.Object({
  questions: Type.Array(Type.Object({
    id: Type.String({ ...nonblank, description: 'Question ID, unique within this call.' }),
    question: Type.String({ ...nonblank, description: 'A concise, concrete question the user can answer.' }),
    header: Type.Optional(Type.String({ ...nonblank, description: 'Optional short heading.' })),
    options: Type.Optional(Type.Array(Type.Object({
      label: Type.String({ ...nonblank, description: 'User-visible option, unique within the question.' }),
      description: Type.Optional(Type.String({ ...nonblank, description: 'Briefly explain the effect of this choice.' })),
    }, strictObject))),
    multi_select: Type.Optional(Type.Boolean({ description: 'Single choice by default. Set true to allow multiple choices and free text together.' })),
  }, strictObject), { minItems: 1 }),
  timeout: Type.Optional(Type.Union([Type.Literal(-1), Type.Integer({ minimum: 1, maximum: 2_147_483 })], {
    description: 'Seconds to wait for the group. Set only if the user specified how long to wait. Use -1 to wait indefinitely.',
  })),
}, strictObject)

const answerList = Type.Array(Type.Object({
  id: Type.String(nonblank),
  selected: Type.Array(Type.String(nonblank), { uniqueItems: true }),
  custom: Type.Optional(Type.String(nonblank)),
}, strictObject))

export function createUserQuestionTool(ask: (
  request: { questions: UserQuestion[]; timeout?: number },
  execution: { signal: AbortSignal; toolCallId: string },
) => Promise<string>): CodingTool {
  return {
    name: ASK_USER_QUESTION_TOOL_NAME,
    description: 'Ask concise questions when missing information, preferences, or decisions affect the result. '
      + 'Wait for answers before making dependent calls. '
      + 'Answers are keyed by question ID. Empty selected with no custom text means skipped. '
      + 'pending means the wait expired and the user can still reply. After a skip or timeout, continue independent work and require an explicit answer to confirm a choice.',
    parameters,
    executionMode: 'sequential',
    preserveFailure: true,
    async execute(args, { signal, toolCallId }) {
      signal.throwIfAborted()
      if (!Check(parameters, args)) throw new Error('Invalid question arguments.')
      const questions = args.questions.map(question => ({
        id: question.id.trim(),
        question: question.question.trim(),
        ...(question.header !== undefined && { header: question.header.trim() }),
        ...(question.options !== undefined && { options: question.options.map(option => ({
          label: option.label.trim(),
          ...(option.description !== undefined && { description: option.description.trim() }),
        })) }),
        ...(question.multi_select !== undefined && { multi_select: question.multi_select }),
      }))
      if (new Set(questions.map(question => question.id)).size !== questions.length) {
        throw new Error('Question IDs must be unique within the group.')
      }
      for (const { options } of questions) {
        if (options && new Set(options.map(option => option.label)).size !== options.length) {
          throw new Error('Option labels must be unique within each question.')
        }
      }
      return ask({ questions, ...(args.timeout !== undefined && { timeout: args.timeout }) }, { signal, toolCallId })
    },
  }
}

export function validateQuestionAnswers(questions: UserQuestion[], raw: unknown): QuestionAnswer[] {
  if (!Check(answerList, raw) || raw.length !== questions.length) {
    throw new Error('请为每道题提交一条答案或跳过记录。')
  }
  const answers = new Map(raw.map(answer => [answer.id, answer]))
  if (answers.size !== raw.length) throw new Error('每个题号只能提交一次。')
  return questions.map(question => {
    const answer = answers.get(question.id)
    if (!answer) throw new Error('答案题号与原问题不匹配。')
    const { id, selected, custom } = answer
    if (selected.some(label => !question.options?.some(option => option.label === label))) {
      throw new Error('答案包含原问题未提供的选项。')
    }
    if (!question.multi_select && (selected.length > 1 || (selected.length === 1 && custom !== undefined))) {
      throw new Error('单选题可选一项或填写自由文字。')
    }
    return { id, selected: [...selected], ...(custom !== undefined && { custom: custom.trim() }) }
  })
}
