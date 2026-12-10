import type { ModelMessage } from '@agent-learning/model'

export const PRESENT_TOOL = 'present'
export const MAX_PRESENTED_FILES = 8
export const MAX_PRESENTED_PATH_LENGTH = 4096
export const MAX_PRESENTED_DESCRIPTION_LENGTH = 240

export type PresentedFile = { path: string; description?: string }

export function isDeliverablePathInput(value: unknown): value is string {
  return typeof value === 'string' && value.length <= MAX_PRESENTED_PATH_LENGTH && !!value.trim() && !value.includes('\0')
}

export function isPresentedFilesResult(value: unknown, message: ModelMessage, errorCode?: string): value is PresentedFile[] {
  if (errorCode || message.role !== 'toolResult' || message.toolName !== PRESENT_TOOL || message.isError
    || !Array.isArray(value) || !value.length || value.length > MAX_PRESENTED_FILES) return false
  const paths = new Set<string>()
  for (const file of value) {
    if (!file || typeof file !== 'object' || Array.isArray(file) || !isDeliverablePathInput(file.path) || !file.path.startsWith('/')
      || file.path.split('/').slice(1).some((part: string) => !part || part === '.' || part === '..')
      || (file.description !== undefined && (typeof file.description !== 'string' || file.description.length > MAX_PRESENTED_DESCRIPTION_LENGTH))
      || Object.keys(file).some(key => key !== 'path' && key !== 'description') || paths.has(file.path)) return false
    paths.add(file.path)
  }
  return true
}
