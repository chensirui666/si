import { useEffect, useRef, useState } from 'react'

export function useCopyFeedback(text: string, write: () => Promise<void>) {
  const [feedback, setFeedback] = useState<{ text: string; copied: boolean }>()
  const attempt = useRef(0)

  useEffect(() => {
    if (!feedback?.copied) return
    const timer = setTimeout(() => setFeedback(current => current === feedback ? undefined : current), 1500)
    return () => clearTimeout(timer)
  }, [feedback])

  async function copy() {
    const id = ++attempt.current
    let copied = false
    try {
      await write()
      copied = true
    } catch { /* Keep the failure next to the copy action. */ }
    if (attempt.current === id) setFeedback({ text, copied })
  }

  return { result: feedback?.text === text ? feedback.copied : undefined, copy }
}
