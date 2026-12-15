import { Type, type Static } from 'typebox'
import { resolveDeliverablePath, DeliverablePathError } from './deliverable-path.js'
import { MAX_PRESENTED_DESCRIPTION_LENGTH, MAX_PRESENTED_FILES, MAX_PRESENTED_PATH_LENGTH, PRESENT_TOOL, type PresentedFile } from './presented-files.js'

const parameters = Type.Object({
  files: Type.Array(Type.Object({
    path: Type.String({ description: 'Existing regular file inside the current workspace. Relative paths use the workspace root.', minLength: 1, maxLength: MAX_PRESENTED_PATH_LENGTH }),
    description: Type.Optional(Type.String({ description: 'Short description for the user.', maxLength: MAX_PRESENTED_DESCRIPTION_LENGTH })),
  }, { additionalProperties: false }), { minItems: 1, maxItems: MAX_PRESENTED_FILES }),
}, { additionalProperties: false })

export const presentDeclaration = { name: PRESENT_TOOL, description: 'Show existing files as deliverables for the user.', parameters }

export async function presentFiles({ files }: Static<typeof parameters>, context: {
  cwd: string; signal: AbortSignal; nestedToolCallId?: string; recordDetails: (details: unknown) => void
}, protectedPaths: readonly string[]): Promise<string> {
  if (context.nestedToolCallId !== undefined) throw new Error('Call present as a top-level tool.')
  const registered = new Map<string, PresentedFile>()
  for (const file of files) {
    context.signal.throwIfAborted()
    try {
      const { path } = await resolveDeliverablePath(file.path, context.cwd, protectedPaths)
      if (!registered.has(path)) registered.set(path, { path, ...(file.description !== undefined && { description: file.description }) })
    } catch (error) {
      context.signal.throwIfAborted()
      if (!(error instanceof DeliverablePathError)) throw error
      throw new Error(`Cannot present ${JSON.stringify(file.path)}. ${error.message}`, { cause: error })
    }
  }
  context.signal.throwIfAborted()
  context.recordDetails({ presentedFiles: [...registered.values()] })
  return registered.size === 1 ? 'Presented 1 file.' : `Presented ${registered.size} files.`
}
