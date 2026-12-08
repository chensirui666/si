import { Type } from 'typebox'
import type { JsonObject } from '@agent-learning/model'
import type { CodingTool } from './tools.js'

export const CRONJOB_TOOL_NAME = 'cronjob_manage'

export type ScheduleToolContext = { sessionId: string; workspaceId: string; runId: string }
export type ManageSchedule = (context: ScheduleToolContext, args: JsonObject) => unknown

const parameters = Type.Object({
  action: Type.Union([Type.Literal('create'), Type.Literal('update'), Type.Literal('pause'), Type.Literal('resume'), Type.Literal('delete')]),
  id: Type.Optional(Type.String({ description: 'Schedule ID. Defaults to the schedule for this session.' })),
  prompt: Type.Optional(Type.String({ description: 'Instructions for each scheduled run. Required on creation.' })),
  schedule: Type.Optional(Type.Object({
    kind: Type.Union([Type.Literal('daily'), Type.Literal('weekdays'), Type.Literal('weekly')]),
    time: Type.String({ pattern: '^(?:[01]\\d|2[0-3]):[0-5]\\d$', description: 'Local 24-hour time (HH:MM). The server sets the timezone.' }),
    weekdays: Type.Optional(Type.Array(Type.Integer({ minimum: 1, maximum: 7 }), {
      minItems: 1, maxItems: 7, uniqueItems: true, description: 'Weekly schedules only. Monday is 1 and Sunday is 7.',
    })),
  }, { additionalProperties: false, description: 'Recurrence rule. Required on creation.' })),
  sessionMode: Type.Optional(Type.Union([Type.Literal('reuse'), Type.Literal('new')], {
    description: 'Set only to change the session mode. reuse keeps the same session. new starts one per run.',
  })),
}, { additionalProperties: false })

const description = 'Manage recurring schedules for this session. Create or change them only on explicit request. Supports daily, weekdays, and selected weekdays. Ask for missing details. For one-time requests, explain that only recurring schedules are supported. Report the saved result.'

export function createCronjobTool(manage: (args: JsonObject) => unknown): CodingTool {
  return {
    name: CRONJOB_TOOL_NAME, description, parameters, preserveFailure: true,
    async execute(args, { signal }) {
      signal.throwIfAborted()
      return JSON.stringify(await manage(args))
    },
  }
}
