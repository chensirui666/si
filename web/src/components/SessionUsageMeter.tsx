import { ChevronDownIcon } from 'lucide-react'
import { memo } from 'react'
import { useTranslation } from 'react-i18next'
import type { ConversationSnapshot } from '@agent-learning/server/protocol'

type SessionModelUsage = NonNullable<ConversationSnapshot['modelUsage']>

const missing = '—'

export const SessionUsageMeter = memo(function SessionUsageMeter({ usage }: { usage?: SessionModelUsage }) {
  const { t, i18n } = useTranslation()
  const locale = i18n.resolvedLanguage ?? i18n.language
  const numbers = new Intl.NumberFormat(locale, { maximumFractionDigits: 2 })
  const seconds = new Intl.NumberFormat(locale, { style: 'unit', unit: 'second', unitDisplay: 'short', maximumFractionDigits: 3 })
  const percent = new Intl.NumberFormat(locale, { style: 'percent', maximumFractionDigits: 2 })
  const count = (value?: number | null) => value == null ? missing : numbers.format(value)
  const duration = (ms?: number | null) => ms == null ? missing : seconds.format(ms / 1000)
  const total = usage?.inputTokens ?? 0
  const coveredInput = usage?.cacheCoverage.inputTokens ?? 0
  const rate = usage?.cacheHitRate
  let hitRate = missing
  if (total > 0 && coveredInput > 0 && rate != null && Number.isFinite(rate) && rate >= 0 && rate <= 1) {
    hitRate = rate > 0 && rate < 0.0001 ? t('modelUsage.lessThan', { value: percent.format(0.0001) }) : percent.format(rate)
  }
  const coverageText = (coverage: SessionModelUsage['cacheWriteCoverage'], type: 'read' | 'write') => {
    if (!coverage?.requests || !usage) return
    if (coverage.inputTokens < total) return t(type === 'write' ? 'modelUsage.writeInputCoverage' : 'modelUsage.inputCoverage',
      { covered: count(coverage.inputTokens), total: count(total) })
    if (coverage.requests < usage.requests) return t(type === 'write' ? 'modelUsage.writeRequestCoverage' : 'modelUsage.requestCoverage',
      { covered: count(coverage.requests), total: count(usage.requests) })
  }
  const coverage = coverageText(usage?.cacheCoverage, 'read')
  const writeCoverage = coverageText(usage?.cacheWriteCoverage, 'write')
  const turns = count(usage?.turns)
  const steps = count(usage?.steps)
  const rows = [
    [t('modelUsage.turns'), turns],
    [t('modelUsage.steps'), steps],
    [t('modelUsage.llmTime'), duration(usage?.llmMs)],
    [t('modelUsage.firstOutput'), duration(usage?.averageFirstOutputMs)],
    [t('modelUsage.generationSpeed'), usage?.outputTokensPerSecond == null
      ? missing : t('modelUsage.tokensPerSecond', { value: count(usage.outputTokensPerSecond) })],
    [t('modelUsage.input'), count(usage?.inputTokens)],
    [t('modelUsage.output'), count(usage?.outputTokens)],
    [t('modelUsage.cacheRead'), count(usage?.cacheReadTokens)],
    [t('modelUsage.cacheWrite'), count(usage?.cacheWriteTokens)],
    [t('modelUsage.cacheHitRate'), hitRate],
  ]

  return <details className="session-usage-meter" onKeyDown={event => {
    const meter = event.currentTarget
    if (event.key !== 'Escape' || !meter.open) return
    event.stopPropagation()
    meter.open = false
    meter.querySelector('summary')?.focus()
  }}>
    <summary className="session-usage-summary">
      <span>{t('modelUsage.title')}</span>
      <span>{t('modelUsage.stepsSummary', { turns, steps })}</span>
      <span>{t(coverage ? 'modelUsage.partialCacheSummary' : 'modelUsage.cacheSummary', { rate: hitRate })}</span>
      <ChevronDownIcon aria-hidden="true" />
    </summary>
    <section className="session-usage-panel" aria-label={t('modelUsage.details')}>
      <h2>{t('modelUsage.details')}</h2>
      <dl>{rows.map(([label, value]) => <div key={label}><dt>{label}</dt><dd>{value}</dd></div>)}</dl>
      {coverage && <p>{coverage}</p>}
      {writeCoverage && <p>{writeCoverage}</p>}
    </section>
  </details>
})
