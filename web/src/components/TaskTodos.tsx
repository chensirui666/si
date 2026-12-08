import type { ConversationMessage } from '@agent-learning/server/protocol'
import { ChevronDownIcon, CircleCheckIcon, CircleDotIcon, CircleIcon, ListTodoIcon } from 'lucide-react'
import { useId, useState } from 'react'
import { useTranslation } from 'react-i18next'
import { Button } from './ui/button'
import './task-todos.css'

type Todos = NonNullable<ConversationMessage['todoList']>

const statusIcon = {
  pending: CircleIcon,
  in_progress: CircleDotIcon,
  completed: CircleCheckIcon,
}

export function TaskTodos({ runId, messages }: { runId: string; messages: ConversationMessage[] }) {
  let todos: Todos | undefined
  for (let index = messages.length - 1; index >= 0; index--) {
    const entry = messages[index]
    if (entry.message.role === 'user' && !entry.steering) {
      return entry.id === runId && todos?.length ? <Checklist key={runId} todos={todos} /> : null
    }
    todos ??= entry.todoList
  }
  return null
}

function Checklist({ todos }: { todos: Todos }) {
  const { t } = useTranslation()
  const [open, setOpen] = useState(false)
  const listId = useId()
  const completed = todos.filter(todo => todo.status === 'completed').length

  return <section className="task-todos" aria-label={t('todo.label')}>
    <Button type="button" variant="ghost" size="sm" className="task-todos-toggle"
      aria-expanded={open} aria-controls={listId} onClick={() => setOpen(value => !value)}>
      <ListTodoIcon aria-hidden="true" />
      <span>{t('todo.progress', { completed, total: todos.length })}</span>
      <ChevronDownIcon className="task-todos-chevron" aria-hidden="true" />
    </Button>
    <ul id={listId} hidden={!open}>
      {todos.map(({ content, status }, index) => {
        const Icon = statusIcon[status]
        return <li key={index} data-status={status}>
          <Icon role="img" aria-label={t(`todo.${status}`)} />
          <span>{content}</span>
        </li>
      })}
    </ul>
  </section>
}
