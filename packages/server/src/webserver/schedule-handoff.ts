import { SessionReadError, SessionSubmitError, SessionWriteError } from '@agent-learning/coding-agent'

export function classifyScheduleHandoffError(error: unknown): 'busy' | 'unconfirmed' | undefined {
  if (error instanceof SessionSubmitError && error.code === 'busy') return 'busy'
  if (error instanceof SessionReadError || error instanceof SessionWriteError && error.reason === 'unconfirmed') return 'unconfirmed'
}
