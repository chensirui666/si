import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { copyFile, mkdir, open, readFile, rm, type FileHandle } from 'node:fs/promises'
import { join } from 'node:path'
import { StringDecoder } from 'node:string_decoder'
import { estimateTextTokens, type ToolResultMessage } from '@agent-learning/model'
import type { ToolOutputFile } from './tool-runtime.js'

export type { ToolOutputFile } from './tool-runtime.js'

export const TOOL_RESULT_TOKEN_LIMIT = 12_500
const headLength = 1500
const tailLength = 500
const previewLength = headLength + tailLength
// UTF-8 uses at most three bytes per UTF-16 code unit, even for supplementary characters.
const maxInlineSourceBytes = (TOOL_RESULT_TOKEN_LIMIT - 4) * 4 * 3

type RetainOptions = {
  archiveLabel?: string
  recordArchive?: (path: string) => void
  notice?: string
  forceArchive?: boolean
  previewText?: string
}

function resultTextBlocks(content: ToolResultMessage['content']) {
  return content.flatMap(block => block.type === 'text' ? [block.text] : [])
}

function headOf(text: string) {
  return Array.from(text.slice(0, headLength * 2)).slice(0, headLength).join('')
}

function tailOf(text: string) {
  return Array.from(text.slice(-tailLength * 2)).slice(-tailLength).join('')
}

function formatEnds(head: string, tail: string) {
  return `${head}\n[Middle of tool result omitted]\n${tail}`
}

function boundedPreview(text: string) {
  if (text.length <= previewLength || (text.length <= previewLength * 2 && Array.from(text).length <= previewLength)) return text
  return formatEnds(headOf(text), tailOf(text))
}

export async function readToolOutputRange(file: FileHandle, position: number, length: number, signal?: AbortSignal) {
  const bytes = Buffer.allocUnsafe(length)
  let offset = 0
  while (offset < length) {
    signal?.throwIfAborted()
    const { bytesRead } = await file.read(bytes, offset, length - offset, position + offset)
    if (!bytesRead) break
    offset += bytesRead
  }
  return bytes.subarray(0, offset)
}

async function sourcePreview(source: ToolOutputFile, suffix: string) {
  const file = await open(source.path, 'r')
  try {
    const first = await readToolOutputRange(file, 0, headLength * 4)
    const tailBytes = tailLength * 4 + 3
    const last = await readToolOutputRange(file, source.size - tailBytes, tailBytes)
    return formatEnds(headOf(new StringDecoder('utf8').write(first)), tailOf(last.toString('utf8') + suffix))
  } finally { await file.close() }
}

export class ToolResultRetention {
  constructor(readonly root?: string) {}

  private async destination(sessionId: string) {
    if (!this.root) throw new Error('未配置工具结果归档目录')
    const directory = join(this.root, createHash('sha256').update(sessionId).digest('hex'))
    await mkdir(directory, { recursive: true, mode: 0o700 })
    return join(directory, randomUUID() + '.txt')
  }

  async saveText(sessionId: string, text: string) {
    const path = await this.destination(sessionId)
    const file = await open(path, 'wx', 0o600)
    try {
      try {
        await file.writeFile(text, 'utf8')
        await file.sync()
      } finally { await file.close() }
      return path
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined)
      throw error
    }
  }

  private async saveSource(sessionId: string, source: ToolOutputFile, suffix: string) {
    const path = await this.destination(sessionId)
    await copyFile(source.path, path, constants.COPYFILE_EXCL)
    try {
      const file = await open(path, 'a')
      try {
        await file.chmod(0o600)
        if (suffix) await file.writeFile(suffix, 'utf8')
        await file.sync()
      } finally { await file.close() }
      return path
    } catch (error) {
      await rm(path, { force: true }).catch(() => undefined)
      throw error
    }
  }

  async retain(result: ToolResultMessage, sessionId: string, source?: ToolOutputFile, options?: RetainOptions): Promise<ToolResultMessage> {
    if (result.toolName === 'read') return result
    const { archiveLabel = 'Full result', recordArchive, notice, forceArchive, previewText } = options ?? {}
    const noticeBlock = notice ? { type: 'text' as const, text: '\n\n' + notice } : undefined
    const preview = (text: string, path?: string): ToolResultMessage => {
      const footer = path
        ? `[${archiveLabel} saved to ${path}. Use read with offset/column or search with grep.]`
        : '[Full result was not saved.]'
      return { ...result, content: [
        { type: 'text', text: (text ? text + '\n\n' : '') + footer + (noticeBlock?.text ?? '') },
        ...result.content.filter(block => block.type === 'image'),
      ] }
    }

    const trailingBlocks = source ? resultTextBlocks(result.content.slice(1)) : []
    const suffix = trailingBlocks.length ? '\n' + trailingBlocks.join('\n') : ''
    let fullText = ''
    let displayText: string
    try {
      if (source && source.size > maxInlineSourceBytes) {
        displayText = forceArchive && previewText !== undefined ? boundedPreview(previewText) : await sourcePreview(source, suffix)
      } else {
        const inline = source ? {
          ...result, content: [{ type: 'text' as const, text: await readFile(source.path, 'utf8') }, ...result.content.slice(1)],
        } : result
        const blocks = resultTextBlocks(inline.content)
        // Charge the text blocks individually so the estimate also covers routes that add separators or preserve multiple blocks.
        const overBudget = blocks.reduce((total, block) => total + estimateTextTokens(block), 0) > TOOL_RESULT_TOKEN_LIMIT
        if (!forceArchive && !overBudget) {
          return noticeBlock ? { ...inline, content: [...inline.content, noticeBlock] } : inline
        }
        fullText = blocks.join('\n')
        const display = forceArchive && previewText !== undefined ? previewText : fullText
        const shouldBound = overBudget || (forceArchive && previewText === undefined) || estimateTextTokens(display) > TOOL_RESULT_TOKEN_LIMIT
        displayText = shouldBound ? boundedPreview(display) : display
      }
    } catch {
      return preview(boundedPreview(resultTextBlocks(result.content).join('\n')))
    }

    let path: string | undefined
    try {
      path = source ? await this.saveSource(sessionId, source, suffix) : await this.saveText(sessionId, fullText)
      recordArchive?.(path)
    } catch {
      if (path) await rm(path, { force: true }).catch(() => undefined)
      path = undefined
    }
    return preview(displayText, path)
  }
}
