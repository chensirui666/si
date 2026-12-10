import type { ComponentProps } from 'react'
import { CheckIcon } from 'lucide-react'
import { cn } from '@/lib/utils'

export function Checkbox({ className, ...props }: Omit<ComponentProps<'input'>, 'type'>) {
  return <span className="relative mt-0.5 inline-grid size-4 shrink-0">
    <input {...props} type="checkbox" data-slot="checkbox" className={cn(
      'peer m-0 size-4 cursor-pointer appearance-none rounded-sm border border-input bg-background checked:border-primary checked:bg-primary focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-input disabled:cursor-default disabled:opacity-50 forced-colors:appearance-auto',
      className,
    )} />
    <CheckIcon aria-hidden="true" className="pointer-events-none absolute inset-0.5 size-3 text-primary-foreground opacity-0 peer-checked:opacity-100 forced-colors:hidden" />
  </span>
}
