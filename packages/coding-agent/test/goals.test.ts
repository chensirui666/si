import { describe, expect, it } from 'vitest'
import { applyGoalVerdict, goalArgument, parseGoalVerdict, type GoalRecord } from '../src/goals.js'

const goal: GoalRecord = {
  id: 'goal', sessionId: 'session', revision: 1, objective: 'Fix search', status: 'active',
  turnsUsed: 1, parseFailures: 0, requestFailures: 0,
}

describe('持续目标判定规则', () => {
  it('识别创建命令及空目标，保留普通消息', () => {
    expect(goalArgument(' /goal  fix search\nrun tests ')).toBe('fix search\nrun tests')
    expect(goalArgument('/goal')).toBe('')
    expect(goalArgument('/goals')).toBeUndefined()
  })

  it('只接受结构有效且引用已保存结果的判定', () => {
    expect(parseGoalVerdict('{"verdict":"continue","reason":"Tests failed","evidence":["tool-1"]}', new Set(['tool-1'])))
      .toEqual({ verdict: 'continue', reason: 'Tests failed', evidence: ['tool-1'] })
    expect(parseGoalVerdict('{"verdict":"done","reason":"ok","evidence":["invented"]}', new Set())).toEqual({ failure: 'parse' })
  })

  it.each([['parse', 3], ['request', 5]] as const)('连续 %s 失败达到 %s 次后暂停', (failure, limit) => {
    let state = { ...goal }
    for (let i = 1; i < limit; i++) {
      state = applyGoalVerdict(state, { failure })
      expect(state.status).toBe('active')
    }
    expect(applyGoalVerdict(state, { failure })).toMatchObject({ status: 'paused', revision: 2 })
  })

  it('有效及不同种类的判定结果会清理连续故障计数', () => {
    const parse = applyGoalVerdict({ ...goal, requestFailures: 4 }, { failure: 'parse' })
    expect(parse).toMatchObject({ parseFailures: 1, requestFailures: 0 })
    expect(applyGoalVerdict(parse, { verdict: 'continue', reason: 'work', evidence: [] }))
      .toMatchObject({ parseFailures: 0, requestFailures: 0 })
  })

  it('第 20 轮仍会判定，成功优先于轮数上限', () => {
    const last = { ...goal, turnsUsed: 20 }
    expect(applyGoalVerdict(last, { verdict: 'continue', reason: 'work', evidence: [] }).status).toBe('paused')
    expect(applyGoalVerdict(last, { verdict: 'done', reason: 'passed', evidence: ['test'] }))
      .toMatchObject({ status: 'done', revision: 2, evidence: ['test'] })
    expect(applyGoalVerdict(goal, { verdict: 'blocked', reason: 'need input', evidence: [] }))
      .toMatchObject({ status: 'paused', reason: 'need input' })
  })
})
