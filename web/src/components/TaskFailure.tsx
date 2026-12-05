import type { ReactNode } from 'react'
import './task-feedback.css'

export function TaskFailure({ title, children, runDetail }: {
  title: string; children?: ReactNode; runDetail?: 'failed'
}) {
  return <div className="task-failure" data-run-detail={runDetail} role="status">
    <div><strong>{title}</strong>{children && <> <span>{children}</span></>}</div>
  </div>
}
