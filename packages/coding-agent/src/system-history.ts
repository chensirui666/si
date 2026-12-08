import { isDeepStrictEqual } from 'node:util'
import type { ModelMessage, SystemMessage, Tool } from '@agent-learning/model'
import { foldContextSystem } from '@agent-learning/model'
import { isJson, object } from './extensions/runtime.js'

export function validSystemMessage(value: unknown): value is SystemMessage {
  return object(value) && value.role === 'system' && typeof value.content === 'string'
    && (value.snapshot === undefined || value.snapshot === true)
    && (value.sections === undefined || object(value.sections) && Object.values(value.sections).every(text => text === null || typeof text === 'string'))
    && (value.toolsAdded === undefined || Array.isArray(value.toolsAdded) && value.toolsAdded.every(tool =>
      object(tool) && typeof tool.name === 'string' && typeof tool.description === 'string' && object(tool.parameters) && isJson(tool.parameters)))
    && (value.toolsRemoved === undefined || Array.isArray(value.toolsRemoved) && value.toolsRemoved.every(tool =>
      object(tool) && typeof tool.name === 'string'))
}

export const readOnlyInstruction = 'Read-only permissions are active. Investigate without changing files or running commands.'
export const normalPermissionInstruction = 'Normal permissions are active. Follow the current tool availability and plan rules.'
export const memorySections = ['memoryRules', 'personalMemory', 'memoryTargets', 'projectMemory'] as const

export function projectSystemHistory(messages: ModelMessage[]): ModelMessage[] {
  for (let index = messages.length - 1; index >= 0; index--) {
    const message = messages[index]
    if (message.role === 'system' && message.snapshot) {
      if (!index) return messages
      return [message, ...messages.slice(0, index).filter(entry => entry.role !== 'system'), ...messages.slice(index + 1)]
    }
  }
  return messages
}

export function foldSystemHistory(messages: readonly ModelMessage[]): SystemMessage | undefined {
  const state = foldContextSystem(messages)
  if (state) return { ...state, content: typeof state.content === 'string' ? state.content : state.content.map(block => block.text).join('\n'),
    snapshot: true, sections: state.sections ?? {}, toolsAdded: state.toolsAdded ?? [] }
}

export function projectPrivateSystemHistory(message: ModelMessage): ModelMessage {
  if (message.role !== 'system' || !message.sections) return message
  return { ...message, sections: Object.fromEntries(Object.entries(message.sections).filter(([name]) =>
    !memorySections.includes(name as typeof memorySections[number]))) }
}

export function systemChange(previous: SystemMessage | undefined, sections: Record<string, string>,
  tools: readonly Tool[], readOnly: boolean, timestamp: number): SystemMessage | undefined {
  const declaration = (tool: Tool) => JSON.parse(JSON.stringify(tool)) as Tool
  const message: SystemMessage = { role: 'system', content: '', timestamp }
  if (!previous || readOnly && previous.sections?.permission !== readOnlyInstruction) {
    return { ...message, snapshot: true, sections, toolsAdded: tools.map(declaration) }
  }
  const before = previous.sections ?? {}
  const sectionChanges = Object.fromEntries(
    [...new Set([...Object.keys(before), ...Object.keys(sections)])]
      .filter(name => before[name] !== sections[name]).map(name => [name, sections[name] ?? null]),
  )
  const current = new Map(tools.map(tool => [tool.name, declaration(tool)]))
  const old = new Map(previous.toolsAdded?.map(tool => [tool.name, tool]))
  const toolsAdded = [...current.values()].filter(tool => !isDeepStrictEqual(old.get(tool.name), tool))
  const toolsRemoved = [...old.keys()].filter(name => !current.has(name)).map(name => ({ name }))
  if (!Object.keys(sectionChanges).length && !toolsAdded.length && !toolsRemoved.length) return
  return {
    ...message, ...(Object.keys(sectionChanges).length && { sections: sectionChanges }),
    ...(toolsAdded.length && { toolsAdded }), ...(toolsRemoved.length && { toolsRemoved }),
  }
}
