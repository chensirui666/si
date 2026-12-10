import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from './ui/tooltip'

type SessionModelUsage = NonNullable<ConversationSnapshot['modelUsage']>

const compactTokens = new Intl.NumberFormat('en', { notation: 'compact', maximumFractionDigits: 1 })

function formatDuration(ms: number): string {
  const seconds = Math.round(ms / 100) / 10
  if (seconds < 60) return `${seconds}s`
  const whole = Math.round(seconds)
  return `${Math.floor(whole / 60)}m${whole % 60}s`
}

function formatHitRate(rate: number, locale: string): string {
  const format = (digits: number) => new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: digits })
  const wholePercent = format(0)
  const fullHit = wholePercent.format(1)
  let reading = wholePercent.format(rate)
  // Reserve 100% for a full hit, using the same rounding as the displayed value.
  for (let digits = 1; rate < 1 && reading === fullHit; digits++) {
    reading = format(digits).format(rate)
  }
  return reading
}

export const SessionUsageMeter = memo(function SessionUsageMeter({ usage }: { usage?: SessionModelUsage }) {
  const { t, i18n } = useTranslation()
  if (!usage) return null
  const { turns, steps, requests, llmMs, averageFirstOutputMs, outputTokensPerSecond, inputTokens, outputTokens, cacheHitRate, cacheCoverage } = usage
  const groups: string[] = []
  if (turns > 0 || steps > 0) groups.push(t('modelUsage.stepsSummary', { turns, steps }))
  if (llmMs !== null) groups.push(t('modelUsage.llmTime', { duration: formatDuration(llmMs) }))

  const timing: string[] = []
  if (averageFirstOutputMs !== null) timing.push(t('modelUsage.firstOutput', { duration: formatDuration(averageFirstOutputMs) }))
  if (outputTokensPerSecond !== null) timing.push(t('modelUsage.tokensPerSecond', { value: Math.round(outputTokensPerSecond) }))
  if (timing.length) groups.push(timing.join(' · '))

  if (cacheHitRate !== null && cacheHitRate >= 0 && cacheHitRate <= 1 && cacheCoverage.inputTokens > 0) {
    const partial = cacheCoverage.requests < requests || cacheCoverage.inputTokens < (inputTokens ?? 0)
    const rate = formatHitRate(cacheHitRate, i18n.resolvedLanguage ?? i18n.language)
    groups.push(t(partial ? 'modelUsage.partialCacheSummary' : 'modelUsage.cacheSummary', { rate }))
  }

  const tokens: string[] = []
  if (inputTokens !== null) tokens.push(t('modelUsage.input', { value: compactTokens.format(inputTokens) }))
  if (outputTokens !== null) tokens.push(t('modelUsage.output', { value: compactTokens.format(outputTokens) }))
  if (tokens.length) groups.push(tokens.join(' · '))
  if (!groups.length) return null
  const reading = groups.join('  |  ')

  return (
    <TooltipProvider delayDuration={350}>
      <Tooltip>
        <TooltipTrigger asChild>
          <div className="session-usage-summary" tabIndex={0}>{reading}</div>
        </TooltipTrigger>
        <TooltipContent className="session-usage-tooltip" side="top" sideOffset={8} collisionPadding={8}>
          {reading}
        </TooltipContent>
      </Tooltip>
    </TooltipProvider>
  )
})
