import type { FileHandle } from 'node:fs/promises'

const csiStart = '(?:\\x1b\\[|\\xc2\\x9b|\\x9b)'
const oscStart = '(?:\\x1b\\]|\\xc2\\x9d|\\x9d)'
const oscBody = '[0-9]+(?:;[\\x20-\\x7e]*)?'
const oscEnd = '(?:\\x07|\\x1b\\\\|\\xc2\\x9c|\\x9c)'
const hexChannel = '[0-9a-f]{1,4}'
const intensity = '(?:0(?:\\.\\d+)?|1(?:\\.0+)?|\\.\\d+)'
const color = [
  '\\?',
  '#(?:[0-9a-f]{3}){1,4}',
  `rgb:${hexChannel}(?:/${hexChannel}){2}`,
  `rgbi:${intensity}(?:/${intensity}){2}`,
  '[a-z][a-z0-9]*(?: +[a-z0-9]+)*',
].join('|')
const colorOscBody = `(?:1[0-9](?:;(?:${color}))+|[45](?:;\\d+;(?:${color}))+|10[45](?:;\\d+)*|11[0-9])`
const colorOsc = new RegExp(`^${colorOscBody}$`, 'i')
const completeOscFields = new RegExp(`^${colorOscBody}(?=;)`, 'i')
const utf8Unit = /[\xc2-\xdf][\x80-\xbf]?|[\xe0-\xef][\x80-\xbf]{0,2}|[\xf0-\xf4][\x80-\xbf]{0,3}/.source
const maxPendingSequenceBytes = 4096
const completeColor = `${csiStart}(?:[0-9:;]*m|[0-2]?K)|${oscStart}(${oscBody})${oscEnd}`
const pendingColor = `${csiStart}[0-9:;]*|${oscStart}(?:${oscBody})?(?:\\x1b|\\xc2)?`
const colorAtStart = new RegExp(`^(?:${completeColor})`)
const colorPrefix = new RegExp(`^(?:${pendingColor})$`)
const longCsi = new RegExp(`^(${csiStart})[0-9:;]+$`)
const oscCommand = new RegExp(`^(${oscStart})(\\d+)`)

// A terminator alone does not prove that an OSC payload is a color. Plain
// text from the other stream can also arrive between the start and the end.
const outputToken = new RegExp(
  `${completeColor}|((?:${pendingColor}|\\x1b)$)|(${utf8Unit})`,
  'g',
)

export type BashStream = 'stdout' | 'stderr'

export class BashOutputFilter {
  private prefix = ''

  write(chunk: Buffer, keepLongPrefix = false): Buffer {
    if (!chunk.length) return chunk
    if (!this.prefix && !chunk.includes(0x1b) && !chunk.includes(0x9b) && !chunk.includes(0x9d) && chunk.at(-1)! < 0x80) return chunk
    // Latin-1 maps bytes to code units one for one, leaving the UTF-8 bytes untouched.
    const text = this.prefix + chunk.toString('latin1')
    this.prefix = ''
    return Buffer.from(text.replace(outputToken, (token: string, osc: string | undefined, pending: string | undefined, utf8: string | undefined, offset: number) => {
      if (osc && !colorOsc.test(osc)) return token
      if (utf8) {
        const lead = utf8.charCodeAt(0)
        const width = lead < 0xe0 ? 2 : lead < 0xf0 ? 3 : 4
        if (utf8.length === width || offset + utf8.length < text.length) return utf8
        this.prefix = utf8
      } else if (pending) {
        if (pending.length > maxPendingSequenceBytes && !keepLongPrefix) return pending
        this.prefix = pending
      }
      return ''
    }), 'latin1')
  }

  get pendingLength() {
    return this.prefix.length
  }

  end(): Buffer {
    const remaining = Buffer.from(this.prefix, 'latin1')
    this.prefix = ''
    return remaining
  }
}

// Collapse validated fields for lookahead only. The original bytes remain
// available in the capture file if the eventual sequence is invalid.
function compactColorPrefix(prefix: string) {
  const csi = longCsi.exec(prefix)?.[1]
  if (csi) return csi + ';;' // A long parameter list can end in SGR, but not in the single-parameter erase code.
  const osc = oscCommand.exec(prefix)
  if (!osc) return
  const start = osc[1]!
  const command = osc[2]!
  const body = prefix.slice(start.length)
  const fields = completeOscFields.exec(body)?.[0]
  if (!fields) return
  const sample = command === '4' || command === '5' ? ';0;?' : command.length === 2 ? ';?' : ''
  const compacted = start + command + sample + body.slice(fields.length)
  if (compacted.length < prefix.length) return compacted
}

async function findLongColorEnd(source: FileHandle, buffer: Buffer, prefix: string, position: number, sourceSize: number) {
  while (position < sourceSize) {
    if (prefix.length > maxPendingSequenceBytes) {
      const compacted = compactColorPrefix(prefix)
      if (!compacted || compacted.length > maxPendingSequenceBytes) return
      prefix = compacted
    }
    const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, sourceSize - position), position)
    if (!bytesRead) throw new Error('Incomplete read of captured Bash output')
    const previousLength = prefix.length
    prefix += buffer.toString('latin1', 0, bytesRead)
    const complete = colorAtStart.exec(prefix)
    if (complete) {
      if (!complete[1] || colorOsc.test(complete[1])) return position + complete[0].length - previousLength
      return
    }
    if (!colorPrefix.test(prefix)) return
    position += bytesRead
  }
}

export async function cleanBashCapture(source: FileHandle, destination: FileHandle, sourceSize: number):
  Promise<{ size: number; newlines: number; lastByte?: number; error?: string }> {
  const filter = new BashOutputFilter()
  const buffer = Buffer.allocUnsafe(Math.min(64 * 1024, sourceSize))
  let size = 0
  let newlines = 0
  let lastByte: number | undefined
  let operation: 'read' | 'save' = 'read'
  const append = async (chunk: Buffer) => {
    if (!chunk.length) return
    operation = 'save'
    for (let index = 0; index < chunk.length; index++) {
      if (chunk[index] === 0x0a) newlines++
    }
    lastByte = chunk[chunk.length - 1]
    for (let offset = 0; offset < chunk.length;) {
      const { bytesWritten } = await destination.write(chunk, offset, chunk.length - offset, size)
      if (!bytesWritten) throw new Error('Incomplete write of filtered Bash output')
      offset += bytesWritten
      size += bytesWritten
    }
  }
  try {
    for (let position = 0; position < sourceSize;) {
      operation = 'read'
      const { bytesRead } = await source.read(buffer, 0, Math.min(buffer.length, sourceSize - position), position)
      if (!bytesRead) throw new Error('Incomplete read of captured Bash output')
      await append(filter.write(buffer.subarray(0, bytesRead), true))
      position += bytesRead
      if (filter.pendingLength > maxPendingSequenceBytes) {
        const pending = filter.end()
        operation = 'read'
        const end = await findLongColorEnd(source, buffer, pending.toString('latin1'), position, sourceSize)
        if (end !== undefined) {
          position = end
        } else {
          // Its last byte may be the first byte of a new escape in the next block.
          const last = pending.at(-1)
          const held = last === 0x1b || last === 0xc2 ? 1 : 0
          await append(pending.subarray(0, pending.length - held))
          position -= held
        }
      }
    }
    await append(filter.end())
    return { size, newlines, lastByte }
  } catch (cause) {
    const message = cause instanceof Error ? cause.message : String(cause)
    return { size, newlines, lastByte, error: `Failed to ${operation} Bash output: ${message}` }
  }
}
