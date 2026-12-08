---
name: explain-agent-code
description: Explain agent code in Chinese, including its purpose, inputs, outputs, logic, and a complete example, for readers new to TypeScript.
---

# Explain Agent Code

Use simple, accurate Chinese to help product managers new to TypeScript understand how an agent completes a task. Explain the requested code in three steps. Focus on the main flow and keep routine details brief.

## Three Steps

### 1. Purpose

Explain the problem it solves and its role in the file and agent flow. Identify the caller, who receives the result, and how that result is used. Distinguish definitions from calls. Use a short call chain or Mermaid diagram for complex relationships.

### 2. Inputs, Processing, and Outputs

Identify the input source, important data, and final output. Trace the main flow in execution order. Name the actual functions and describe what each receives and returns. Cover major branches, loops, exit conditions, and failures that affect agent behavior.

Distinguish model requests, local execution, tool result feedback, and the next decision. Distinguish return values, emitted events, and state changes. Explain TypeScript syntax only where needed and distinguish type declarations from runtime behavior.

### 3. One Complete Example

Prefer an existing test, example, or run record. Follow one concrete input through the key steps, showing state changes, branches, the result, and how the caller uses it. If no example exists, use a source-grounded walkthrough and label hypothetical inputs and external results.

## Style and Evidence

Start with what it is and why it exists. Then show how it works and how it connects to the surrounding flow. Assume no programming or agent knowledge. Use familiar words, concrete examples, and everyday analogies that map back to real code.

Use the current source. Inspect callers, key callees, and types as needed. Keep the task read-only and link important claims to source locations. State unknowns plainly. Stay within the requested scope.
