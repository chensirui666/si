import { useEffect, useId, useState, type MouseEventHandler, type ReactNode, type Ref } from 'react'
import { PlugIcon } from 'lucide-react'
import { Button } from '../components/ui/button'

// Leave room for local API calls while the directory's artwork is being fetched.
const pendingIcons = new Set<() => void>()
let loadingIcons = 0

function queueIcon(start: (finish: () => void) => void) {
  let loading = false
  const finish = () => {
    pendingIcons.delete(load)
    if (!loading) return
    loading = false
    loadingIcons--
    pendingIcons.values().next().value?.()
  }
  const load = () => {
    pendingIcons.delete(load)
    loading = true
    loadingIcons++
    start(finish)
  }
  if (loadingIcons < 3) load()
  else pendingIcons.add(load)
  return finish
}

export function PluginIcon({ src, fallbackSrc, fallback = <PlugIcon /> }: {
  src?: string
  fallbackSrc?: string
  fallback?: ReactNode
}) {
  const [failed, setFailed] = useState<string[]>([])
  const [image, setImage] = useState<{ source: string; finish(): void }>()
  const source = [src, fallbackSrc].find(url => url && !failed.includes(url))
  useEffect(() => {
    if (!source) return
    let disposed = false
    let cancel: (() => void) | undefined
    queueMicrotask(() => {
      if (!disposed) cancel = queueIcon(finish => setImage({ source, finish }))
    })
    return () => { disposed = true; cancel?.() }
  }, [source])
  return <span className="plugin-icon" aria-hidden="true">
    {image && image.source === source ? <img key={source} src={source} width={24} height={24} alt="" referrerPolicy="no-referrer"
      fetchPriority="low" onLoad={image.finish} onError={() => {
        image.finish()
        setFailed(previous => [...previous, image.source])
      }} /> : fallback}
  </span>
}

type Props = {
  name: string
  description?: string
  icon?: ReactNode
  trailing?: ReactNode
  action?: ReactNode
  feedback?: ReactNode
  onOpen?: MouseEventHandler<HTMLButtonElement>
  buttonRef?: Ref<HTMLButtonElement>
  openLabel?: string
  current?: boolean
}

export function PluginAppRow({ name, description, icon, trailing, action, feedback, onOpen, buttonRef, openLabel, current }: Props) {
  const descriptionId = useId()
  const contents = <>
    <span className="plugin-row-icon" aria-hidden="true">{icon ?? <PlugIcon />}</span>
    <span className="plugin-row-copy">
      <strong>{name}</strong>
      {description && <span id={descriptionId}>{description}</span>}
    </span>
    {trailing && <span className="plugin-row-trailing">{trailing}</span>}
  </>

  return <li className="plugin-row" data-current={current || undefined}>
    {onOpen ? <Button ref={buttonRef} type="button" variant="ghost" className="plugin-row-main plugin-row-button"
      aria-label={openLabel ?? name} aria-describedby={description ? descriptionId : undefined}
      aria-current={current || undefined} onClick={onOpen}>{contents}</Button>
      : <div className="plugin-row-main" aria-current={current || undefined}>{contents}</div>}
    {action && <div className="plugin-row-action">{action}</div>}
    {feedback && <div className="plugin-row-feedback">{feedback}</div>}
  </li>
}
