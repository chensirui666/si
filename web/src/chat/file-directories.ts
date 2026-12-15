import { useCallback, useLayoutEffect, useRef, useState } from 'react'
import type { DirectoryListing } from '@agent-learning/server/protocol'
import { RequestError, type Notice } from '../i18n/messages'
import { getDirectoryListing, type FileScope } from './client'

type Directory = { listing?: DirectoryListing; error?: Notice; loading?: boolean }

export function invalidFilePath({ key }: Notice) {
  return key === 'file.error.outside_workspace' || key === 'file.error.not_found' || key === 'file.error.protected_path'
    || key === 'file.error.symlink' || key === 'file.error.not_file' || key === 'file.error.invalid_path'
}

export function useDirectories(scope: FileScope | null) {
  const [cache, setCache] = useState(new Map<string, Directory>())
  const requests = useRef(new Map<string, AbortController>())
  const reset = useCallback(() => {
    for (const controller of requests.current.values()) controller.abort()
    requests.current.clear()
    setCache(new Map())
  }, [])
  useLayoutEffect(() => {
    const pending = requests.current
    setCache(new Map())
    return () => {
      for (const controller of pending.values()) controller.abort()
      pending.clear()
    }
  }, [scope])

  const load = useCallback((path: string) => {
    if (!scope || requests.current.has(path)) return
    const controller = new AbortController()
    requests.current.set(path, controller)
    setCache(previous => {
      const current = previous.get(path)
      return new Map(previous).set(path, { listing: current?.listing, loading: true })
    })
    const publish = (value: Directory) => {
      if (controller.signal.aborted) return
      requests.current.delete(path)
      const invalid = value.error && invalidFilePath(value.error)
      if (invalid) {
        for (const [child, pending] of requests.current) {
          if (!child.startsWith(path + '/')) continue
          pending.abort()
          requests.current.delete(child)
        }
      }
      setCache(previous => {
        const next = new Map(previous)
        if (invalid) {
          for (const child of next.keys()) if (child.startsWith(path + '/')) next.delete(child)
        }
        return next.set(path, value.error && !invalid ? { listing: previous.get(path)?.listing, error: value.error } : value)
      })
    }
    void getDirectoryListing(scope, path, controller.signal).then(
      listing => publish({ listing }),
      error => publish({ error: error instanceof RequestError ? error.notice : { key: 'file.error.request_failed' } }),
    )
  }, [scope])
  function refresh() {
    for (const path of cache.keys()) load(path)
  }
  return { cache, load, reset, refresh }
}

export type Directories = ReturnType<typeof useDirectories>
