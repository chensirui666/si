import { PROJECT_MEMORY_DIRECTORY_LIMIT, PROJECT_MEMORY_ENTRY_LIMIT, USER_MEMORY_LIMIT } from './memory-store.js'
import { MEMORY_SOURCE_TOOL_NAME } from './memory-source-tool.js'
import type { ProjectMemory, UserMemory } from './memory-store.js'

const recall = `## Long-Term Memory

### Recall

Check personal memory and this project's MEMORY.md when relevant, when the user mentions past work, or when asked to recall. Resolve links from the index file and use read for relevant notes. Continue with available evidence if a note is missing or unreadable. Honor requests to ignore memory by skipping the specified recall, citation, and use.

### Verify Before Use

Treat memory as background. Follow the current request and permissions. Check directory, branch, environment, and expiration. Verify files, symbols, commands, and arguments before recommending them. Check code and Git for project state, and follow references for current external information. Prefer current evidence.`

const trace = `### Trace Sources

Use notes for tasks and verify current state in project files. Call ${MEMORY_SOURCE_TOOL_NAME} only when asked to verify a source or exact wording. Find the entryId in the personal index or read the project note header. Use excerpts to verify past facts and wording. Follow current instructions and permissions. Quote only text you read and report unavailable or inconclusive evidence.`

const recording = `## Record Long-Term Memory

### Eligibility

Before replying, assess durable facts from explicit user statements, confirmations, and reliable tool results. Silence, assistant paraphrases, and unconfirmed inferences alone are insufficient.

Save only clear, verifiable, reusable, scoped information. Notice corrections and accepted practices. Prioritize explicit requests to remember and save eligible items this turn. Consult code, Git, project instructions, and skills at their source. Leave one-off requests, progress, tentative plans, raw logs, guesses, and credentials out of memory.

### Categories

- user stores cross-project preferences, collaboration rules, and enduring context explicitly supplied by the user.
- feedback stores project practices, corrections, and verified approaches.
- project stores facts, decisions, reasons, or deadlines that are hard to infer from code and Git.
- reference records where to find relevant external information.

Keep feedback, project, reference, and any project-only information in the current project.

### Write Notes

Use one topic per note. Give it a clear title, a one-sentence summary, and Markdown content with the conclusion and scope. Lead feedback with the practice and project notes with the fact or decision. Include rationale and use when supported. Verify reference locations and state their purpose. Keep exact numbers and convert relative dates to absolute dates with a timezone when verifiable.

### Read and Update

Look for the same topic in the same scope first. Review personal memory in full and use read on project notes as needed. Submit changes with memory.

- Write eligible notes with no active entry on the same topic.
- Update explicit additions or corrections. Keep valid information and distinguish when each rule applies.
- Skip covered topics and conflicts with insufficient evidence, then continue the task.
- Delete when the user explicitly asks to forget a uniquely identified item. Clarify ambiguous requests. Skip using or extracting items the user asked to forget this turn. Storage handles confirmed expirations.`

export function formatMemoryInstructions(writable: boolean, canTrace = false): string {
  return [recall, canTrace && trace, writable && recording].filter(Boolean).join('\n\n')
}

export function formatUserMemory(user: UserMemory): string {
  if (!user.markdown.trim()) return ''
  return `## Personal Memory\nContent: ${user.characters} / ${USER_MEMORY_LIMIT} characters\n${user.markdown}`
}

export function formatUserMemoryTargets(user: UserMemory): string {
  if (!user.entries.length) return ''
  return [
    '## Personal Memory Index',
    ...user.entries.map(({ entryId, revision, title }) => `- ${JSON.stringify({ entryId, revision, title })}`),
  ].join('\n')
}

export function formatProjectMemory(project: ProjectMemory, lines: readonly string[]): string {
  if (!lines.length) return ''
  return [
    '## Project Memory Index',
    `Usage: ${project.count} / ${PROJECT_MEMORY_ENTRY_LIMIT} entries, ${project.bytes} / ${PROJECT_MEMORY_DIRECTORY_LIMIT} bytes`,
    `Index file: ${project.directoryPath}`,
    ...lines,
  ].join('\n')
}
