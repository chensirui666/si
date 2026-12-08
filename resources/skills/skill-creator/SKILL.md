---
name: skill-creator
description: Create or update an SI skill for a repeatable workflow and verify it can be used again.
---

# Create or Update a Skill

1. Read the SI `docs/skills.md` referenced in the system prompt in full. Follow its paths and rules. If inaccessible, report why and wait until it is available.
2. Identify triggers and verifiable outcomes from the task. Use the requested project scope, personal scope, or path. If the scope is unclear, ask the user to choose before writing.
3. Use the system prompt's `<cwd>` as the project scope, including inside a Git subdirectory. Check for duplicate names and inspect the target file. If creating a duplicate without an explicit path, show the existing source and path and ask whether to update or rename it.
4. Put required steps in SKILL.md in concise English. Keep detailed material in supporting files as needed. Read existing files before editing. Copy supporting files and licenses when using a bundled skill.
5. Read back each changed file. Report the verified paths and one follow-up task that can check the workflow and result.
