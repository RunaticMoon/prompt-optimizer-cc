import { describe, expect, test } from 'claude-code/testing'

import type {
  AnswerSource,
  BypassTicket,
  ContextSnapshot,
  ModelUsage,
  OptimizerEvent,
  OptimizerReply,
  Phase,
  RawMode,
  RuntimeState,
  UsageTotals,
  Workflow,
} from '../hooks/contracts'
import {
  addUsage,
  canStartRound,
  initialState,
  isStale,
  reduce,
  workflowRoundLimit,
} from '../hooks/state'

const SESSION = 'sess-1'

const ZERO: ModelUsage = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

function usage(over: Partial<ModelUsage> = {}): ModelUsage {
  return { ...ZERO, ...over }
}

function totals(over: Partial<UsageTotals> = {}): UsageTotals {
  return { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, updatedAt: 0, ...over }
}

function workflow(over: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-1',
    sessionId: SESSION,
    generation: 1,
    phase: 'reviewing',
    original: '원본',
    originalContext: ['ctx-a'],
    draft: '초안',
    context: null,
    dialogue: [],
    rounds: 0,
    ui: 'composer',
    usage: ZERO,
    ...over,
  }
}

function state(over: Partial<RuntimeState> = {}): RuntimeState {
  return { sessionId: SESSION, workflow: null, bypass: null, rawMode: null, usage: totals(), ...over }
}

function rawMode(over: Partial<RawMode> = {}): RawMode {
  return { sessionId: SESSION, draft: '초안', ...over }
}

function bypass(over: Partial<BypassTicket> = {}): BypassTicket {
  return { sessionId: SESSION, workflowId: 'wf-1', text: '초안', expiresAt: 10_000, ...over }
}

function reply(over: Partial<OptimizerReply> = {}): OptimizerReply {
  return { draft: '개선안', message: '더 짧게 만들었습니다', question: null, ...over }
}

const CONTEXT: ContextSnapshot = {
  conversation: 'conv',
  rules: 'rules',
  location: 'loc',
  tools: 'tools',
  text: 'text',
  chars: 4,
}

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) {
      deepFreeze((value as Record<string, unknown>)[key])
    }
    Object.freeze(value)
  }
  return value
}

describe('initialState', () => {
  test('starts empty for the session', () => {
    expect(initialState(SESSION)).toEqual({
      sessionId: SESSION,
      workflow: null,
      bypass: null,
      rawMode: null,
      usage: { calls: 0, input: 0, output: 0, cacheRead: 0, cacheWrite: 0, updatedAt: 0 },
    })
  })

  test('two sessions get independent objects', () => {
    const a = initialState('a')
    const b = initialState('b')
    expect(a).not.toBe(b)
    expect(a.usage).not.toBe(b.usage)
  })
})

describe('addUsage', () => {
  test('sums every token field', () => {
    expect(
      addUsage(usage({ input_tokens: 1, output_tokens: 2, cache_read_input_tokens: 3, cache_creation_input_tokens: 4 }), usage({
        input_tokens: 10,
        output_tokens: 20,
        cache_read_input_tokens: 30,
        cache_creation_input_tokens: 40,
      })),
    ).toEqual({ input_tokens: 11, output_tokens: 22, cache_read_input_tokens: 33, cache_creation_input_tokens: 44 })
  })

  test('is identity with a zero operand and does not mutate either input', () => {
    const a = deepFreeze(usage({ input_tokens: 5 }))
    const b = deepFreeze(usage())
    expect(addUsage(a, b)).toEqual(a)
    expect(a).toEqual(usage({ input_tokens: 5 }))
  })
})

describe('isStale', () => {
  test('no workflow is stale', () => {
    expect(isStale(state(), 'wf-1', 1)).toBe(true)
  })

  test('the matching id and generation is not stale', () => {
    expect(isStale(state({ workflow: workflow({ id: 'wf-1', generation: 3 }) }), 'wf-1', 3)).toBe(false)
  })

  test('a different id or generation is stale', () => {
    const current = state({ workflow: workflow({ id: 'wf-1', generation: 3 }) })
    expect(isStale(current, 'wf-2', 3)).toBe(true)
    expect(isStale(current, 'wf-1', 4)).toBe(true)
  })
})

describe('canStartRound', () => {
  test('is false without a workflow', () => {
    expect(canStartRound(state(), 3)).toBe(false)
  })

  test('is true below the cap and false at or above it', () => {
    expect(canStartRound(state({ workflow: workflow({ rounds: 2 }) }), 3)).toBe(true)
    expect(canStartRound(state({ workflow: workflow({ rounds: 3 }) }), 3)).toBe(false)
    expect(canStartRound(state({ workflow: workflow({ rounds: 4 }) }), 3)).toBe(false)
  })

  test('an approved limit applies only to its workflow and never lowers the configured allowance', () => {
    const extended = workflow({ rounds: 5, roundLimit: 10 })
    expect(workflowRoundLimit(null, 5)).toBe(5)
    expect(workflowRoundLimit(extended, 5)).toBe(10)
    expect(workflowRoundLimit(extended, 12)).toBe(12)
    expect(canStartRound(state({ workflow: extended }), 5)).toBe(true)
    expect(canStartRound(state({ workflow: { ...extended, rounds: 10 } }), 5)).toBe(false)
    expect(canStartRound(state({ workflow: workflow({ rounds: 5 }) }), 5)).toBe(false)
  })
})

describe('reduce — round limit approval', () => {
  test('tracks an approval and extends the current allowance without spending a round', () => {
    const current = deepFreeze(state({ workflow: workflow({ rounds: 5 }) }))
    const pending = reduce(current, { type: 'limit-ask', workflowId: 'wf-1', round: 5, status: 'pending' }, 1)
    expect(pending.workflow?.limitAsk).toBe('pending')
    expect(reduce(pending, { type: 'limit-ask', workflowId: 'wf-1', round: 5, status: 'pending' }, 2)).toBe(pending)
    const next = reduce(pending, { type: 'limit-extended', workflowId: 'wf-1', round: 5, maxRounds: 10 }, 3)
    expect(next.workflow?.roundLimit).toBe(10)
    expect(next.workflow?.limitAsk).toBe('closed')
    expect(next.workflow?.rounds).toBe(5)
    expect(next.workflow?.question).toBe(current.workflow?.question)
    expect(next.usage).toBe(current.usage)
    expect(canStartRound(next, 5)).toBe(true)
  })

  test('closed and declined approvals keep the cap and allow later explicit extension', () => {
    for (const status of ['closed', 'declined'] as const) {
      const current = state({ workflow: workflow({ phase: 'failed', rounds: 5, limitAsk: 'pending' }) })
      const dismissed = reduce(current, { type: 'limit-ask', workflowId: 'wf-1', round: 5, status }, 1)
      expect(dismissed.workflow?.limitAsk).toBe(status)
      expect(canStartRound(dismissed, 5)).toBe(false)
      const extended = reduce(dismissed, { type: 'limit-extended', workflowId: 'wf-1', round: 5, maxRounds: 10 }, 2)
      expect(canStartRound(extended, 5)).toBe(true)
    }
  })

  test('closing the current pending approval clears it even after the workflow phase changed', () => {
    for (const phase of ['idle', 'collecting', 'generating', 'reviewing', 'failed', 'transferring', 'sending'] as const) {
      const current = deepFreeze(state({ workflow: workflow({ phase, rounds: 5, limitAsk: 'pending' }) }))
      const next = reduce(current, { type: 'limit-ask', workflowId: 'wf-1', round: 5, status: 'closed' }, 1)
      expect(next.workflow?.limitAsk).toBe('closed')
      expect(next.workflow?.phase).toBe(phase)
      expect(next.workflow?.rounds).toBe(5)
      expect(next.workflow?.roundLimit).toBeUndefined()
    }
  })

  test('a late close cannot alter another round or workflow, and in-flight updates only close pending approvals', () => {
    const close: OptimizerEvent = { type: 'limit-ask', workflowId: 'wf-1', round: 5, status: 'closed' }
    for (const item of [null, workflow({ id: 'other', rounds: 5, limitAsk: 'pending' }), workflow({ rounds: 6, limitAsk: 'pending' })]) {
      const current = state({ workflow: item })
      expect(reduce(current, close, 1)).toBe(current)
    }
    for (const limitAsk of [undefined, 'closed', 'declined'] as const) {
      const current = state({ workflow: workflow({ phase: 'transferring', rounds: 5, limitAsk }) })
      expect(reduce(current, close, 1)).toBe(current)
    }
    const pending = state({ workflow: workflow({ phase: 'sending', rounds: 5, limitAsk: 'pending' }) })
    expect(reduce(pending, { ...close, status: 'declined' }, 1)).toBe(pending)
  })

  test('stale, in-flight, duplicate and non-increasing approvals have no effect', () => {
    const ask: OptimizerEvent = { type: 'limit-ask', workflowId: 'wf-1', round: 5, status: 'pending' }
    const extend: OptimizerEvent = { type: 'limit-extended', workflowId: 'wf-1', round: 5, maxRounds: 10 }
    for (const item of [null, workflow({ id: 'other', rounds: 5 }), workflow({ rounds: 6 }),
      ...(['idle', 'collecting', 'generating', 'transferring', 'sending'] as const).map(phase => workflow({ phase, rounds: 5 }))]) {
      const current = state({ workflow: item })
      expect(reduce(current, ask, 1)).toBe(current)
      expect(reduce(current, extend, 1)).toBe(current)
    }
    for (const [rounds, roundLimit, maxRounds] of [[5, undefined, 5], [5, 10, 10], [5, 10, 9], [5, 10, Number.NaN]] as const) {
      const current = state({ workflow: workflow({ rounds, roundLimit }) })
      expect(reduce(current, { ...extend, maxRounds }, 1)).toBe(current)
    }
  })

  test('a new reply, failure or instruction clears approval status but preserves the approved limit', () => {
    const events: ReadonlyArray<{ event: OptimizerEvent; phase: Phase }> = [
      { event: { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(), usage: ZERO }, phase: 'generating' },
      { event: { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'try again' }, phase: 'generating' },
      { event: { type: 'instruct', workflowId: 'wf-1', text: '더 짧게' }, phase: 'reviewing' },
    ]
    for (const { event, phase } of events) {
      const current = deepFreeze(state({ workflow: workflow({ phase, rounds: 5, roundLimit: 10, limitAsk: 'closed' }) }))
      const next = reduce(current, event, 1)
      expect(next.workflow?.limitAsk).toBeUndefined()
      expect(next.workflow?.roundLimit).toBe(10)
    }
  })
})

describe('reduce — start', () => {
  const startedDefaults = {
    decisions: { entries: [], nextId: 1 },
    questionId: null,
    revisions: [],
    nextRevisionId: 1,
  }

  test('installs a workflow when none is active', () => {
    const wf = workflow({ id: 'wf-new', phase: 'idle' })
    const next = reduce(state(), { type: 'start', workflow: wf }, 100)
    expect(next.workflow).toEqual({ ...wf, ...startedDefaults })
  })

  test('replaces a workflow that is already idle', () => {
    const old = workflow({ id: 'wf-old', phase: 'idle' })
    const wf = workflow({ id: 'wf-new', phase: 'idle' })
    const next = reduce(state({ workflow: old }), { type: 'start', workflow: wf }, 100)
    expect(next.workflow).toEqual({ ...wf, ...startedDefaults })
  })

  test('ignores a start while a run is in progress', () => {
    for (const phase of ['collecting', 'generating', 'reviewing', 'failed', 'transferring', 'sending'] as const) {
      const old = workflow({ id: 'wf-old', phase })
      const current = state({ workflow: old })
      const next = reduce(current, { type: 'start', workflow: workflow({ id: 'wf-new' }) }, 100)
      expect(next).toBe(current)
      expect(next.workflow).toBe(old)
    }
  })

  test('does not mutate the input state', () => {
    const current = deepFreeze(state({ workflow: workflow({ phase: 'idle' }) }))
    expect(() => reduce(current, { type: 'start', workflow: workflow({ id: 'wf-new' }) }, 1)).not.toThrow()
  })
})

describe('reduce — phase', () => {
  const ALL_PHASES: Phase[] = ['idle', 'collecting', 'generating', 'reviewing', 'failed', 'transferring', 'sending']
  const ALLOWED: ReadonlyArray<readonly [Phase, Phase]> = [
    ['idle', 'collecting'],
    ['collecting', 'generating'],
    ['generating', 'reviewing'],
    ['generating', 'failed'],
    ['reviewing', 'generating'],
    ['reviewing', 'transferring'],
    ['reviewing', 'sending'],
    ['failed', 'generating'],
    ['failed', 'transferring'],
    ['failed', 'sending'],
    ['transferring', 'reviewing'],
    ['transferring', 'idle'],
    ['sending', 'reviewing'],
    ['sending', 'idle'],
  ]
  const allowedSet = new Set(ALLOWED.map(([from, to]) => `${from}>${to}`))

  test('every allowed transition applies and preserves the rest', () => {
    for (const [from, to] of ALLOWED) {
      const current = state({ workflow: workflow({ phase: from, draft: 'KEEP', rounds: 2 }) })
      const next = reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: to }, 5)
      expect(next.workflow?.phase).toBe(to)
      expect(next.workflow?.draft).toBe('KEEP')
      expect(next.workflow?.rounds).toBe(2)
      expect(next.usage).toEqual(current.usage)
      expect(current.workflow?.phase).toBe(from)
    }
  })

  test('every other transition is ignored', () => {
    for (const from of ALL_PHASES) {
      for (const to of ALL_PHASES) {
        if (allowedSet.has(`${from}>${to}`)) continue
        const current = state({ workflow: workflow({ phase: from }) })
        const next = reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: to }, 5)
        expect(next).toBe(current)
      }
    }
  })

  test('a second transferring press is ignored (button double-press)', () => {
    const current = state({ workflow: workflow({ phase: 'transferring' }) })
    const next = reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'transferring' }, 5)
    expect(next).toBe(current)
  })

  test('a mismatched workflow id is ignored', () => {
    const current = state({ workflow: workflow({ id: 'wf-1', phase: 'reviewing' }) })
    expect(reduce(current, { type: 'phase', workflowId: 'wf-2', generation: 1, phase: 'sending' }, 5)).toBe(current)
  })

  test('a stale generation is ignored', () => {
    const current = state({ workflow: workflow({ generation: 4, phase: 'reviewing' }) })
    expect(reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 3, phase: 'sending' }, 5)).toBe(current)
  })

  test('no workflow is a no-op', () => {
    const current = state()
    expect(reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'collecting' }, 5)).toBe(current)
  })
})

describe('reduce — reply', () => {
  test('a matching reply updates the workflow and the session usage', () => {
    const current = state({
      workflow: workflow({ phase: 'generating', rounds: 1, draft: '옛 초안', original: '메모', dialogue: [{ role: 'user', text: '더 짧게' }] }),
    })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ draft: '새 초안' }), usage: usage({ input_tokens: 10, output_tokens: 2 }) },
      777,
    )
    expect(next.workflow?.phase).toBe('reviewing')
    expect(next.workflow?.draft).toBe('새 초안')
    expect(next.workflow?.rounds).toBe(2)
    expect(next.workflow?.dialogue).toEqual([
      { role: 'user', text: '더 짧게' },
      { role: 'optimizer', text: '더 짧게 만들었습니다' },
    ])
    expect(next.workflow?.usage).toEqual(usage({ input_tokens: 10, output_tokens: 2 }))
    expect(next.usage).toEqual(totals({ calls: 1, input: 10, output: 2, updatedAt: 777 }))
    // Untouched fields survive.
    expect(next.workflow?.original).toBe('메모')
    expect(next.workflow?.originalContext).toEqual(['ctx-a'])
    expect(current.workflow?.phase).toBe('generating')
    expect(current.workflow?.draft).toBe('옛 초안')
  })

  test('a question is folded into the same optimizer turn', () => {
    const current = state({ workflow: workflow({ phase: 'generating' }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ message: '요약', question: '대상 파일은?' }), usage: usage() },
      1,
    )
    expect(next.workflow?.dialogue).toEqual([{ role: 'optimizer', text: '요약\n대상 파일은?' }])
  })

  test('records the latest message, question and options on the workflow', () => {
    const current = state({ workflow: workflow({ phase: 'generating' }) })
    const next = reduce(
      current,
      {
        type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
        reply: reply({ message: '요약', question: '어느 쪽인가요?', options: ['1번', '2번'] }),
        usage: usage(),
      },
      1,
    )
    expect(next.workflow?.message).toBe('요약')
    expect(next.workflow?.question).toBe('어느 쪽인가요?')
    expect(next.workflow?.options).toEqual(['1번', '2번'])
  })

  test('defaults options to an empty array when the reply carries none', () => {
    const current = state({ workflow: workflow({ phase: 'generating' }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(), usage: usage() },
      1,
    )
    expect(next.workflow?.options).toEqual([])
  })

  test('an empty message with no question adds no dialogue entry', () => {
    const current = state({ workflow: workflow({ phase: 'generating', dialogue: [] }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ message: '', question: null }), usage: usage() },
      1,
    )
    expect(next.workflow?.dialogue).toEqual([])
  })

  test('a matching reply clears a previous failure', () => {
    // Legal retry path: failed → generating, then the reply lands.
    const current = state({ workflow: workflow({ phase: 'generating', lastError: 'boom' }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(), usage: usage() },
      1,
    )
    expect('lastError' in (next.workflow ?? {})).toBe(false)
  })

  test('a reply outside generating only records usage', () => {
    for (const phase of ['idle', 'collecting', 'reviewing', 'transferring', 'sending'] as const) {
      const current = state({ workflow: workflow({ phase, draft: 'KEEP' }) })
      const next = reduce(
        current,
        { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ draft: 'STALE' }), usage: usage({ input_tokens: 4 }) },
        1,
      )
      expect(next.workflow?.draft).toBe('KEEP')
      expect(next.usage).toEqual(totals({ calls: 1, input: 4, updatedAt: 1 }))
    }
  })

  test('a stale generation leaves the workflow alone but records the usage', () => {
    const current = state({ workflow: workflow({ generation: 2, phase: 'generating', draft: 'KEEP', rounds: 1 }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ draft: 'STALE' }), usage: usage({ input_tokens: 7 }) },
      42,
    )
    expect(next.workflow?.draft).toBe('KEEP')
    expect(next.workflow?.rounds).toBe(1)
    expect(next.workflow?.phase).toBe('generating')
    expect(next.usage).toEqual(totals({ calls: 1, input: 7, updatedAt: 42 }))
  })

  test('a mismatched workflow id records usage without touching the workflow', () => {
    const current = state({ workflow: workflow({ id: 'wf-1', phase: 'generating' }) })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'other', generation: 1, sessionId: SESSION, reply: reply(), usage: usage({ output_tokens: 3 }) },
      9,
    )
    expect(next.workflow?.phase).toBe('generating')
    expect(next.usage).toEqual(totals({ calls: 1, output: 3, updatedAt: 9 }))
  })

  test('a reply with no active workflow only records usage', () => {
    const next = reduce(state(), { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(), usage: usage({ input_tokens: 1 }) }, 3)
    expect(next.workflow).toBeNull()
    expect(next.usage).toEqual(totals({ calls: 1, input: 1, updatedAt: 3 }))
  })
})

describe('reduce — failed', () => {
  for (const questionAsk of ['pending', 'closed'] as const) {
    test(`a matching failure clears ${questionAsk} question dialog state`, () => {
      const current = state({ workflow: workflow({ phase: 'reviewing', questionAsk }) })
      const next = reduce(current, { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'api-error' }, 11)
      expect(next.workflow?.phase).toBe('failed')
      expect('questionAsk' in (next.workflow ?? {})).toBe(false)
    })
  }

  test('a matching failure keeps the draft and original, records the error and usage', () => {
    const current = state({ workflow: workflow({ phase: 'generating', rounds: 2, draft: '마지막 초안' }) })
    const next = reduce(
      current,
      { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'api-error', usage: usage({ output_tokens: 5 }) },
      11,
    )
    expect(next.workflow?.phase).toBe('failed')
    expect(next.workflow?.lastError).toBe('api-error')
    expect(next.workflow?.draft).toBe('마지막 초안')
    expect(next.workflow?.original).toBe('원본')
    expect(next.workflow?.rounds).toBe(3)
    expect(next.workflow?.usage).toEqual(usage({ output_tokens: 5 }))
    expect(next.usage).toEqual(totals({ calls: 1, output: 5, updatedAt: 11 }))
  })

  test('a failure without usage still spends a round', () => {
    const current = state({ workflow: workflow({ rounds: 1 }) })
    const next = reduce(current, { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'rejected' }, 11)
    expect(next.workflow?.phase).toBe('failed')
    expect(next.workflow?.rounds).toBe(2)
    expect(next.workflow?.usage).toEqual(ZERO)
    expect(next.usage).toEqual(current.usage)
  })

  test('a stale failure records usage but leaves the workflow alone', () => {
    const current = state({ workflow: workflow({ generation: 5, phase: 'generating' }) })
    const next = reduce(
      current,
      { type: 'failed', workflowId: 'wf-1', generation: 4, sessionId: SESSION, error: 'api-error', usage: usage({ input_tokens: 9 }) },
      12,
    )
    expect(next.workflow?.phase).toBe('generating')
    expect(next.workflow?.lastError).toBeUndefined()
    expect(next.usage).toEqual(totals({ calls: 1, input: 9, updatedAt: 12 }))
  })
})

describe('reduce — usage', () => {
  test('a matching usage event grows both the workflow and the session', () => {
    const current = state({ workflow: workflow({ phase: 'generating' }) })
    const next = reduce(current, { type: 'usage', workflowId: 'wf-1', generation: 1, sessionId: SESSION, usage: usage({ input_tokens: 4 }) }, 20)
    expect(next.workflow?.usage).toEqual(usage({ input_tokens: 4 }))
    expect(next.usage).toEqual(totals({ calls: 1, input: 4, updatedAt: 20 }))
  })

  test('a stale usage event grows only the session total', () => {
    const current = state({ workflow: workflow({ generation: 2, usage: ZERO }) })
    const next = reduce(current, { type: 'usage', workflowId: 'wf-1', generation: 1, sessionId: SESSION, usage: usage({ input_tokens: 4 }) }, 20)
    expect(next.workflow?.usage).toEqual(ZERO)
    expect(next.usage).toEqual(totals({ calls: 1, input: 4, updatedAt: 20 }))
  })

  test('a usage event with no workflow grows only the session total', () => {
    const next = reduce(state(), { type: 'usage', workflowId: 'wf-1', generation: 1, sessionId: SESSION, usage: usage({ cache_read_input_tokens: 2 }) }, 20)
    expect(next.workflow).toBeNull()
    expect(next.usage).toEqual(totals({ calls: 1, cacheRead: 2, updatedAt: 20 }))
  })
})

describe('reduce — session attribution', () => {
  // The state a session switch leaves behind: a fresh session with no run.
  const switched = state({ sessionId: 'new' })

  test('a reply owned by another session leaves the usage untouched', () => {
    const next = reduce(
      switched,
      {
        type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: 'old',
        reply: reply({ draft: '이전 세션의 초안' }),
        usage: usage({ input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 1, cache_creation_input_tokens: 2 }),
      },
      42,
    )
    expect(next).toBe(switched)
  })

  test('a reply owned by another session cannot touch the replacement run either', () => {
    const replacement = workflow({ id: 'wf-2', sessionId: 'new', phase: 'generating', rounds: 1 })
    const current = state({ sessionId: 'new', workflow: replacement })
    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: 'old', reply: reply({ draft: '이전 세션의 초안' }), usage: usage({ input_tokens: 3 }) },
      42,
    )
    expect(next).toBe(current)
  })

  test('a zero-token aborted failure from another session does not increment calls', () => {
    const next = reduce(
      switched,
      { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: 'old', error: '옵티마이저 요청이 중단되었습니다', usage: usage() },
      42,
    )
    expect(next).toBe(switched)
  })

  test('a failure without usage from another session also leaves the totals alone', () => {
    const next = reduce(
      switched,
      { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: 'old', error: 'api-error' },
      42,
    )
    expect(next).toBe(switched)
  })

  test('a usage event owned by another session leaves the totals untouched', () => {
    const next = reduce(
      switched,
      { type: 'usage', workflowId: 'wf-1', generation: 1, sessionId: 'old', usage: usage({ input_tokens: 4 }) },
      42,
    )
    expect(next).toBe(switched)
  })

  test('a same-session stale result still counts (wrong generation, no workflow)', () => {
    const staleGeneration = reduce(
      state(),
      { type: 'reply', workflowId: 'wf-1', generation: 9, sessionId: SESSION, reply: reply(), usage: usage({ input_tokens: 2 }) },
      42,
    )
    expect(staleGeneration.usage).toEqual(totals({ calls: 1, input: 2, updatedAt: 42 }))
    const noWorkflow = reduce(
      state(),
      { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'api-error', usage: usage({ output_tokens: 1 }) },
      43,
    )
    expect(noWorkflow.usage).toEqual(totals({ calls: 1, output: 1, updatedAt: 43 }))
  })
})

describe('reduce — context', () => {
  test('a matching context event stores the snapshot', () => {
    const current = state({ workflow: workflow({ phase: 'collecting' }) })
    const next = reduce(current, { type: 'context', workflowId: 'wf-1', generation: 1, context: CONTEXT }, 1)
    expect(next.workflow?.context).toBe(CONTEXT)
  })

  test('a stale or mismatched context event is ignored', () => {
    const current = state({ workflow: workflow({ generation: 2 }) })
    expect(reduce(current, { type: 'context', workflowId: 'wf-1', generation: 1, context: CONTEXT }, 1)).toBe(current)
    expect(reduce(current, { type: 'context', workflowId: 'wf-9', generation: 2, context: CONTEXT }, 1)).toBe(current)
  })
})

describe('reduce — instruct', () => {
  test('a reviewing workflow takes a user supplement without changing phase', () => {
    const current = state({ workflow: workflow({ phase: 'reviewing', dialogue: [{ role: 'optimizer', text: '초안' }] }) })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '더 짧게' }, 1)
    expect(next.workflow?.phase).toBe('reviewing')
    expect(next.workflow?.dialogue).toEqual([
      { role: 'optimizer', text: '초안' },
      { role: 'user', text: '더 짧게', decisionId: 'd1' },
    ])
  })

  test('a failed workflow also takes a supplement', () => {
    const current = state({ workflow: workflow({ phase: 'failed' }) })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '다시' }, 1)
    expect(next.workflow?.dialogue).toEqual([{ role: 'user', text: '다시', decisionId: 'd1' }])
  })

  test('clears the stored question and options while keeping the message', () => {
    const current = state({
      workflow: workflow({ phase: 'reviewing', message: '요약', question: '어느 쪽인가요?', options: ['1번'] }),
    })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '1번' }, 1)
    expect(next.workflow?.question).toBeNull()
    expect(next.workflow?.options).toEqual([])
    expect(next.workflow?.message).toBe('요약')
  })

  test('an in-flight or mismatched workflow is ignored', () => {
    for (const phase of ['idle', 'collecting', 'generating', 'transferring', 'sending'] as const) {
      const current = state({ workflow: workflow({ phase }) })
      expect(reduce(current, { type: 'instruct', workflowId: 'wf-1', text: 'x' }, 1)).toBe(current)
    }
    const mismatched = state({ workflow: workflow({ phase: 'reviewing' }) })
    expect(reduce(mismatched, { type: 'instruct', workflowId: 'other', text: 'x' }, 1)).toBe(mismatched)
  })

  test('no workflow is a no-op', () => {
    const current = state()
    expect(reduce(current, { type: 'instruct', workflowId: 'wf-1', text: 'x' }, 1)).toBe(current)
  })
})

describe('reduce — cancel and dismiss', () => {
  test('cancel removes the matching workflow', () => {
    const current = state({ workflow: workflow({ phase: 'generating' }) })
    const next = reduce(current, { type: 'cancel', workflowId: 'wf-1' }, 1)
    expect(next.workflow).toBeNull()
  })

  test('cancel with a different id is ignored', () => {
    const current = state({ workflow: workflow() })
    expect(reduce(current, { type: 'cancel', workflowId: 'other' }, 1)).toBe(current)
  })

  test('dismiss removes the matching workflow', () => {
    const current = state({ workflow: workflow({ phase: 'sending' }) })
    expect(reduce(current, { type: 'dismiss', workflowId: 'wf-1' }, 1).workflow).toBeNull()
  })

  test('a late reply after cancel is ignored but still counted', () => {
    const cancelled = reduce(state({ workflow: workflow({ generation: 1 }) }), { type: 'cancel', workflowId: 'wf-1' }, 1)
    const next = reduce(cancelled, { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(), usage: usage({ input_tokens: 6 }) }, 2)
    expect(next.workflow).toBeNull()
    expect(next.usage).toEqual(totals({ calls: 1, input: 6, updatedAt: 2 }))
  })

  test('a late reply does not touch a replacement run', () => {
    const replacement = workflow({ id: 'wf-2', generation: 2, phase: 'generating', draft: 'KEEP' })
    const current = state({ workflow: replacement })
    const next = reduce(current, { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ draft: 'STALE' }), usage: usage() }, 3)
    expect(next.workflow).toBe(replacement)
  })
})

describe('reduce — reset', () => {
  test('resetting another session replaces everything', () => {
    const current = state({
      workflow: workflow(),
      bypass: bypass(),
      usage: totals({ calls: 4, input: 100, updatedAt: 9 }),
    })
    const next = reduce(current, { type: 'reset', sessionId: 'sess-2' }, 50)
    expect(next).toEqual(initialState('sess-2'))
  })

  test('resetting the same session drops the run and permit but keeps usage', () => {
    const current = state({
      workflow: workflow(),
      bypass: bypass(),
      usage: totals({ calls: 2, output: 30, updatedAt: 9 }),
    })
    const next = reduce(current, { type: 'reset', sessionId: SESSION }, 50)
    expect(next.workflow).toBeNull()
    expect(next.bypass).toBeNull()
    expect(next.usage).toEqual(current.usage)
  })
})

describe('reduce — bypass permits', () => {
  test('a ticket for this session is installed', () => {
    const ticket = bypass()
    const next = reduce(state(), { type: 'bypass-issued', ticket }, 1)
    expect(next.bypass).toBe(ticket)
  })

  test('a ticket for another session is refused', () => {
    const current = state()
    expect(reduce(current, { type: 'bypass-issued', ticket: bypass({ sessionId: 'sess-2' }) }, 1)).toBe(current)
  })

  test('consumed and revoked clear the permit for the right session', () => {
    for (const type of ['bypass-consumed', 'bypass-revoked'] as const) {
      const event: OptimizerEvent =
        type === 'bypass-consumed'
          ? { type, sessionId: SESSION, workflowId: 'wf-1' }
          : { type, sessionId: SESSION }
      const current = state({ bypass: bypass() })
      expect(reduce(current, event, 1).bypass).toBeNull()
      expect(reduce(current, { ...event, sessionId: 'sess-2' } as OptimizerEvent, 1)).toBe(current)
    }
  })

  test('editing updates the text and keeps the other ticket fields', () => {
    const current = state({ bypass: bypass({ text: '옛', expiresAt: 10_000, workflowId: 'wf-1' }) })
    const next = reduce(current, { type: 'bypass-edited', sessionId: SESSION, text: '새 텍스트' }, 1)
    expect(next.bypass).toEqual({ sessionId: SESSION, workflowId: 'wf-1', text: '새 텍스트', expiresAt: 10_000 })
    expect(current.bypass?.text).toBe('옛')
  })

  test('editing without a permit, or from another session, is ignored', () => {
    const none = state()
    expect(reduce(none, { type: 'bypass-edited', sessionId: SESSION, text: 'x' }, 1)).toBe(none)
    const current = state({ bypass: bypass() })
    expect(reduce(current, { type: 'bypass-edited', sessionId: 'sess-2', text: 'x' }, 1)).toBe(current)
  })

  test('a permit is kept just before it expires', () => {
    const current = state({ bypass: bypass({ expiresAt: 10_000 }) })
    expect(reduce(current, { type: 'bypass-revoked', sessionId: 'sess-3' }, 9_999).bypass).not.toBeNull()
  })

  test('a permit is cleared at its expiry instant', () => {
    const current = state({ bypass: bypass({ expiresAt: 10_000 }) })
    expect(reduce(current, { type: 'bypass-revoked', sessionId: 'sess-3' }, 10_000).bypass).toBeNull()
    expect(reduce(current, { type: 'bypass-revoked', sessionId: 'sess-3' }, 10_001).bypass).toBeNull()
  })

  test('expiry is cleaned even by an unrelated event', () => {
    const current = state({ bypass: bypass({ expiresAt: 100 }), usage: totals({ calls: 1 }) })
    const next = reduce(current, { type: 'usage', workflowId: 'wf-1', generation: 1, sessionId: SESSION, usage: usage() }, 100)
    expect(next.bypass).toBeNull()
    expect(next.usage.calls).toBe(2)
  })

  test('an expired permit cannot be re-installed by a stale issue', () => {
    // The cleanup happens first; issuing then installs even an already-dead
    // ticket, which the next call clears. This documents the order.
    const dead = bypass({ expiresAt: 5 })
    const next = reduce(state(), { type: 'bypass-issued', ticket: dead }, 10)
    expect(next.bypass).toBe(dead)
    expect(reduce(next, { type: 'bypass-revoked', sessionId: 'sess-3' }, 10).bypass).toBeNull()
  })
})

describe('reduce — raw mode', () => {
  test('an armed event for this session installs the mode', () => {
    const next = reduce(state(), { type: 'raw-mode-armed', sessionId: SESSION, draft: '초안' }, 1)
    expect(next.rawMode).toEqual({ sessionId: SESSION, draft: '초안' })
  })

  test('an armed event for another session is refused', () => {
    const current = state()
    expect(
      reduce(current, { type: 'raw-mode-armed', sessionId: 'sess-2', draft: '초안' }, 1),
    ).toBe(current)
  })

  test('re-arming this session replaces the draft', () => {
    const current = state({ rawMode: rawMode({ draft: '옛' }) })
    expect(reduce(current, { type: 'raw-mode-armed', sessionId: SESSION, draft: '새' }, 1).rawMode).toEqual({
      sessionId: SESSION,
      draft: '새',
    })
  })

  test('a seen event for the armed session follows the box', () => {
    const current = state({ rawMode: rawMode({ draft: '옛' }) })
    const next = reduce(current, { type: 'raw-mode-seen', sessionId: SESSION, draft: '새 텍스트' }, 1)
    expect(next.rawMode).toEqual({ sessionId: SESSION, draft: '새 텍스트' })
    expect(current.rawMode?.draft).toBe('옛')
  })

  test('a seen event with the same draft changes nothing', () => {
    const current = state({ rawMode: rawMode({ draft: '같음' }) })
    expect(reduce(current, { type: 'raw-mode-seen', sessionId: SESSION, draft: '같음' }, 1)).toBe(current)
  })

  test('a seen event without the mode, or from another session, is ignored', () => {
    const none = state()
    expect(reduce(none, { type: 'raw-mode-seen', sessionId: SESSION, draft: 'x' }, 1)).toBe(none)
    const current = state({ rawMode: rawMode() })
    expect(reduce(current, { type: 'raw-mode-seen', sessionId: 'sess-2', draft: 'x' }, 1)).toBe(current)
  })

  test('a cleared event for this session drops the mode', () => {
    const current = state({ rawMode: rawMode() })
    expect(reduce(current, { type: 'raw-mode-cleared', sessionId: SESSION }, 1).rawMode).toBeNull()
  })

  test('a cleared event from another session, or without a mode, is ignored', () => {
    const current = state({ rawMode: rawMode() })
    expect(reduce(current, { type: 'raw-mode-cleared', sessionId: 'sess-2' }, 1)).toBe(current)
    const none = state()
    expect(reduce(none, { type: 'raw-mode-cleared', sessionId: SESSION }, 1)).toBe(none)
  })

  test('resetting this session drops the mode but keeps usage', () => {
    const current = state({
      rawMode: rawMode(),
      usage: totals({ calls: 2, input: 30, updatedAt: 9 }),
    })
    const next = reduce(current, { type: 'reset', sessionId: SESSION }, 50)
    expect(next.rawMode).toBeNull()
    expect(next.usage).toEqual(current.usage)
  })
})

describe('reduce — decision evidence', () => {
  test('start gives a fixture workflow an empty ledger and no pending question id', () => {
    const started = reduce(state(), { type: 'start', workflow: workflow({ phase: 'idle' }) }, 1)
    expect(started.workflow?.decisions).toEqual({ entries: [], nextId: 1 })
    expect(started.workflow?.questionId).toBeNull()
  })

  test('a successful reply mints a fresh question id, and null when there is no question', () => {
    const first = reduce(
      state({ workflow: workflow({ phase: 'generating', rounds: 0 }) }),
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ question: '어느 쪽인가요?' }), usage: usage() },
      1,
    )
    expect(first.workflow?.questionId).toBe('q:wf-1:1:1')

    const second = reduce(
      state({ workflow: workflow({ phase: 'generating', rounds: 2 }) }),
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ question: null }), usage: usage() },
      1,
    )
    expect(second.workflow?.questionId).toBeNull()
  })

  test('an exact "1번" answer keeps the question, options and resolved choice', () => {
    const current = state({
      workflow: workflow({
        phase: 'reviewing',
        rounds: 1,
        questionId: 'q:wf-1:1:1',
        message: '비교 기준을 확인합니다.',
        question: '기존 image는 무엇과 비교할까요?',
        options: ['변화 이력의 직전 값', '배포 기준'],
      }),
    })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '1번' }, 2)
    const ledger = next.workflow?.decisions
    expect(ledger?.entries).toHaveLength(1)
    const entry = ledger?.entries[0]
    expect(entry?.id).toBe('d1')
    expect(entry?.text).toBe('1번')
    expect(entry?.source).toEqual({
      kind: 'user-answer',
      questionId: 'q:wf-1:1:1',
      question: '기존 image는 무엇과 비교할까요?',
      options: ['변화 이력의 직전 값', '배포 기준'],
      answeredAfterRound: 1,
    })
    expect(entry?.selectedOption).toEqual({ index: 1, text: '변화 이력의 직전 값' })
    expect(next.workflow?.dialogue).toEqual([
      { role: 'user', text: '1번', decisionId: 'd1' },
    ])
    // The pending question is cleared exactly as before.
    expect(next.workflow?.question).toBeNull()
    expect(next.workflow?.questionId).toBeNull()
    expect(next.workflow?.options).toEqual([])
  })

  test('a button label answer resolves the same way as its number', () => {
    const current = state({
      workflow: workflow({
        phase: 'reviewing', rounds: 1, question: '어느 쪽?', options: ['변화 이력', '배포 기준'],
      }),
    })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '배포 기준' }, 1)
    expect(next.workflow?.decisions?.entries[0]?.selectedOption).toEqual({ index: 2, text: '배포 기준' })
  })

  test('an out-of-range, ambiguous or prose answer stays verbatim and unresolved', () => {
    for (const text of ['7번', '첫 번째', '배포 기준일 수도 있어요', '1, 2']) {
      const current = state({
        workflow: workflow({ phase: 'reviewing', rounds: 1, question: '어느 쪽?', options: ['A', 'B'] }),
      })
      const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text }, 1)
      const entry = next.workflow?.decisions?.entries[0]
      expect(entry?.text).toBe(text)
      expect(entry?.selectedOption).toBeUndefined()
    }
  })

  test('several questions get distinct ids and keep their own sources', () => {
    let current = state({ workflow: workflow({ phase: 'generating', rounds: 0 }) })
    current = reduce(current, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ question: '처리 위치는?', options: ['로컬', '서버'] }), usage: usage(),
    }, 1)
    const firstQuestion = current.workflow?.questionId
    current = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '로컬' }, 2)
    current = reduce({ ...current, workflow: current.workflow === null ? null : { ...current.workflow, phase: 'generating' } }, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ question: '출력 방식은?', options: ['화면', '파일'] }), usage: usage(),
    }, 3)
    const secondQuestion = current.workflow?.questionId
    current = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '화면' }, 4)

    expect(firstQuestion).not.toBe(secondQuestion)
    const entries = current.workflow?.decisions?.entries ?? []
    expect(entries.map(entry => entry.id)).toEqual(['d1', 'd2'])
    expect(entries[0]?.source.questionId).toBe(firstQuestion)
    expect(entries[1]?.source.questionId).toBe(secondQuestion)
    expect(entries[0]?.source.question).toBe('처리 위치는?')
    expect(entries[1]?.source.options).toEqual(['화면', '파일'])
  })

  test('model draft and change notes never enter user evidence', () => {
    const current = state({
      workflow: workflow({ phase: 'reviewing', rounds: 1, question: '어느 쪽?', options: ['A', 'B'] }),
    })
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: 'A' }, 1)
    const serialized = JSON.stringify(next.workflow?.decisions)
    expect(serialized).toContain('"text":"A"')
    expect(serialized).not.toContain('개선안')
    expect(serialized).not.toContain('더 짧게 만들었습니다')
    expect(next.workflow?.decisions?.entries).toHaveLength(1)
  })

  test('a failed later round keeps the recorded source and clears the pending question', () => {
    const reviewed = state({
      workflow: workflow({
        phase: 'reviewing', rounds: 1, questionId: 'q:wf-1:1:1', question: '어느 쪽?', options: ['A', 'B'],
      }),
    })
    const instructed = reduce(reviewed, { type: 'instruct', workflowId: 'wf-1', text: '1번' }, 1)
    const failed = reduce({ ...instructed, workflow: instructed.workflow === null ? null : { ...instructed.workflow, phase: 'generating' } }, {
      type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'boom',
    }, 2)
    expect(failed.workflow?.phase).toBe('failed')
    expect(failed.workflow?.decisions?.entries[0]?.source.question).toBe('어느 쪽?')
    expect(failed.workflow?.decisions?.entries[0]?.selectedOption).toEqual({ index: 1, text: 'A' })
  })

  test('cancel and reset release the ledger with the workflow', () => {
    const current = state({ workflow: workflow({ phase: 'reviewing' }) })
    const withDecision = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: 'A' }, 1)
    expect(reduce(withDecision, { type: 'cancel', workflowId: 'wf-1' }, 2).workflow).toBeNull()
    expect(reduce(withDecision, { type: 'reset', sessionId: SESSION }, 2).workflow).toBeNull()
  })

  test('a frozen ledger is not mutated by a later answer', () => {
    const current = deepFreeze(state({
      workflow: workflow({ phase: 'reviewing', question: '어느 쪽?', options: ['A', 'B'] }),
    }))
    const snapshot = JSON.stringify(current)
    const next = reduce(current, { type: 'instruct', workflowId: 'wf-1', text: '1번' }, 1)
    expect(JSON.stringify(current)).toBe(snapshot)
    expect(next.workflow?.decisions?.entries).toHaveLength(1)
  })

  test('a reply or failure event never appends a user decision', () => {
    const current = state({
      workflow: workflow({
        phase: 'generating', question: '어느 쪽?', options: ['A', 'B'],
        decisions: { entries: [], nextId: 1 },
      }),
    })
    const replyNext = reduce(current, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ draft: '모델 초안', message: '모델 메모', question: '다른 질문?', options: ['X', 'Y'] }),
      usage: usage(),
    }, 1)
    expect(replyNext.workflow?.decisions).toEqual({ entries: [], nextId: 1 })
    const failedNext = reduce(current, {
      type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'boom',
    }, 1)
    expect(failedNext.workflow?.decisions).toEqual({ entries: [], nextId: 1 })
  })
})


describe('reduce — budget refusal', () => {
  const NOTICE =
    '확정 결정과 필수 입력이 요청 한도(18000자)를 초과했습니다. 결정을 정정하거나 새 작업으로 나눠 주세요. 모델은 호출하지 않았습니다.'

  function refusedState(): RuntimeState {
    return state({
      workflow: workflow({
        phase: 'generating',
        rounds: 2,
        roundLimit: 7,
        draft: '보존할 초안',
        progress: { stage: 'generating', startedAt: 1, updatedAt: 1 },
        dialogue: [{ role: 'user', text: '보존할 대화', decisionId: 'd1' }],
        decisions: { entries: [{ id: 'd1', text: '로컬에서만', source: answerSourceFor() }], nextId: 2 },
        usage: usage({ input_tokens: 9 }),
        question: '보존할 질문?',
        options: ['A', 'B'],
        questionAsk: 'pending',
        limitAsk: 'pending',
      }),
      usage: totals({ calls: 2, input: 9, updatedAt: 4 }),
    })
  }

  function answerSourceFor(): {
    kind: 'user-answer'
    questionId: string | null
    question: string | null
    options: readonly string[]
    answeredAfterRound: number
  } {
    return { kind: 'user-answer', questionId: 'q:wf-1:1:1', question: '어느 쪽?', options: ['A', 'B'], answeredAfterRound: 1 }
  }

  test('turns a generating run into a recoverable failure without spending a round or tokens', () => {
    const current = refusedState()
    const event: OptimizerEvent = {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    }
    const next = reduce(current, event, 9)

    expect(next.workflow?.phase).toBe('failed')
    expect(next.workflow?.progress).toBeUndefined()
    expect(next.workflow?.lastError).toBe(NOTICE)
    expect(next.workflow?.budgetError).toEqual({
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    })
    expect(next.workflow?.budgetError?.decisionIds).not.toBe(event.decisionIds)
    // Records survive by reference and no counter moves.
    expect(next.workflow?.draft).toBe(current.workflow?.draft)
    expect(next.workflow?.dialogue).toBe(current.workflow?.dialogue)
    expect(next.workflow?.decisions).toBe(current.workflow?.decisions)
    expect(next.workflow?.question).toBe('보존할 질문?')
    expect(next.workflow?.options).toEqual(['A', 'B'])
    // A refused round ends review, so neither dialog marker may stay pending:
    // the engine's later close would be dropped and correction would stay
    // blocked until cancel.
    expect(next.workflow?.questionAsk).toBeUndefined()
    expect(next.workflow?.limitAsk).toBeUndefined()
    expect(next.workflow?.rounds).toBe(2)
    expect(next.workflow?.roundLimit).toBe(7)
    expect(next.workflow?.usage).toBe(current.workflow?.usage)
    expect(next.usage).toBe(current.usage)
  })

  test('duplicate, stale, cross-session and non-generating events are ignored', () => {
    const applied = reduce(refusedState(), {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    }, 9)
    expect(reduce(applied, {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    }, 9)).toBe(applied)

    for (const event of [
      { type: 'budget-blocked', workflowId: 'wf-1', generation: 2, sessionId: SESSION, requiredChars: 1, limitChars: 1, decisionIds: [] },
      { type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: 'other', requiredChars: 1, limitChars: 1, decisionIds: [] },
      { type: 'budget-blocked', workflowId: 'other', generation: 1, sessionId: SESSION, requiredChars: 1, limitChars: 1, decisionIds: [] },
    ] as const) {
      const current = refusedState()
      expect(reduce(current, event, 9)).toBe(current)
    }
    const reviewing = state({ workflow: workflow({ phase: 'reviewing', decisions: { entries: [], nextId: 1 } }) })
    expect(reduce(reviewing, {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 1, limitChars: 1, decisionIds: [],
    }, 9)).toBe(reviewing)
  })

  test('a successful reply clears the budget failure record', () => {
    const failed = reduce(refusedState(), {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    }, 9)
    // A retry re-enters generating before the recovery reply can land.
    const retrying = reduce(failed, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'generating' }, 9)
    const recovered = reduce(retrying, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ draft: '회복된 초안' }), usage: usage(),
    }, 10)
    expect(recovered.workflow?.phase).toBe('reviewing')
    expect(recovered.workflow?.budgetError).toBeUndefined()
    expect('lastError' in (recovered.workflow ?? {})).toBe(false)
  })
})


describe('reduce — explicit decision correction', () => {
  function source(): AnswerSource {
    return {
      kind: 'user-answer',
      questionId: 'q:wf-1:1:1',
      question: '처리 위치는?',
      options: ['로컬', '외부'],
      answeredAfterRound: 1,
    }
  }

  function reviewed(): RuntimeState {
    return state({
      workflow: workflow({
        phase: 'reviewing',
        rounds: 1,
        draft: '보존할 초안',
        question: '이전 질문?',
        questionId: 'q:wf-1:1:1',
        options: ['A', 'B'],
        decisions: { entries: [{ id: 'd1', text: '로컬', source: source(), selectedOption: { index: 1, text: '로컬' } }], nextId: 2 },
      }),
    })
  }

  test('appends a superseding entry with the old source and clears the stale question', () => {
    const current = reviewed()
    const next = reduce(current, {
      type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: '외부 서비스 대신 로컬 유지',
    }, 2)
    const entries = next.workflow?.decisions?.entries ?? []
    expect(entries.map(entry => entry.id)).toEqual(['d1', 'd2'])
    expect(entries[1]?.text).toBe('외부 서비스 대신 로컬 유지')
    expect(entries[1]?.source).toBe(entries[0]?.source)
    expect(entries[1]?.supersedes).toBe('d1')
    // A correction is free text, not a choice re-resolution.
    expect(entries[1]?.selectedOption).toBeUndefined()
    expect(next.workflow?.dialogue).toEqual([
      { role: 'user', text: '외부 서비스 대신 로컬 유지', decisionId: 'd2' },
    ])
    expect(next.workflow?.question).toBeNull()
    expect(next.workflow?.questionId).toBeNull()
    expect(next.workflow?.options).toEqual([])
    expect(next.workflow?.draft).toBe('보존할 초안')
    expect(next.workflow?.rounds).toBe(1)
    expect(next.workflow?.correctionPending).toBe(true)
  })

  test('a successful reply applies the correction, while a failure keeps it pending', () => {
    const corrected = reduce(reviewed(), {
      type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: '로컬 유지',
    }, 2)
    const generating = reduce(corrected, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'generating' }, 2)
    const replied = reduce(generating, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ draft: '정정 반영 초안', message: '' }), usage: usage(),
    }, 3)
    expect(replied.workflow?.correctionPending).toBe(false)
    expect(replied.workflow?.dialogue).toEqual(corrected.workflow?.dialogue)

    const failed = reduce(corrected, {
      type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'boom',
    }, 3)
    expect(failed.workflow?.correctionPending).toBe(true)
  })

  test('unknown, replaced, blank or in-flight corrections are ignored', () => {
    const current = reviewed()
    expect(reduce(current, { type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd9', text: 'x' }, 1)).toBe(current)
    expect(reduce(current, { type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: '   ' }, 1)).toBe(current)
    for (const phase of ['idle', 'collecting', 'generating', 'transferring', 'sending'] as const) {
      const busy = state({ workflow: workflow({ phase, decisions: { entries: [{ id: 'd1', text: 'A', source: source() }], nextId: 2 } }) })
      expect(reduce(busy, { type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: 'B' }, 1)).toBe(busy)
    }
    const corrected = reduce(current, { type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: 'B' }, 1)
    expect(reduce(corrected, { type: 'decision-corrected', workflowId: 'wf-1', targetId: 'd1', text: 'C' }, 2)).toBe(corrected)
  })

  test('a model reply or failure cannot create a supersession', () => {
    const current = reviewed()
    const generating = reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'generating' }, 1)
    const replied = reduce(generating, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      reply: reply({ draft: '모델 초안', message: '모델 메모' }), usage: usage(),
    }, 1)
    expect(replied.workflow?.decisions?.entries.some(entry => entry.supersedes !== undefined)).toBe(false)
    const failed = reduce(current, {
      type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'boom',
    }, 1)
    expect(failed.workflow?.decisions?.entries.some(entry => entry.supersedes !== undefined)).toBe(false)
  })
})

describe('reduce — undo', () => {
  function generating(current: RuntimeState): RuntimeState {
    return reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'generating' }, 1)
  }

  function succeed(current: RuntimeState, over: Partial<OptimizerReply> = {}): RuntimeState {
    return reduce(current, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply(over), usage: ZERO,
    }, 1)
  }

  /** Drives `count` successful rounds on one workflow, ending at reviewing. */
  function withSuccesses(count: number, over: Partial<Workflow> = {}): RuntimeState {
    let current = state({ workflow: workflow({ ...over, phase: 'generating' }) })
    for (let round = 1; round <= count; round += 1) {
      current = succeed(current, { draft: `초안 ${round}` })
      if (round < count) current = generating(current)
    }
    return current
  }

  function undoEvent(
    over: Partial<{ sessionId: string; workflowId: string; generation: number; currentRevisionId: string }> = {},
  ): OptimizerEvent {
    return {
      type: 'undo', sessionId: SESSION, workflowId: 'wf-1',
      generation: 1, currentRevisionId: 'r2', ...over,
    }
  }

  test('restores the preceding snapshot atomically on a new epoch', () => {
    const first = succeed(state({ workflow: workflow({ phase: 'generating' }) }), { draft: '첫 초안', message: '첫 메모' })
    const second = succeed(generating(first), {
      draft: '둘째 초안', message: '둘째 메모', question: '둘째 질문?', options: ['A', 'B'],
    })
    const answered = reduce(second, { type: 'instruct', workflowId: 'wf-1', text: 'A' }, 1)
    const undone = reduce(answered, undoEvent(), 2)

    expect(undone.workflow?.phase).toBe('reviewing')
    expect(undone.workflow?.generation).toBe(2)
    expect(undone.workflow?.draft).toBe('첫 초안')
    expect(undone.workflow?.message).toBe('첫 메모')
    expect(undone.workflow?.question).toBeNull()
    expect(undone.workflow?.questionId).toBeNull()
    expect(undone.workflow?.options).toEqual([])
    expect(undone.workflow?.dialogue).toEqual(first.workflow?.dialogue)
    expect(undone.workflow?.revisions).toEqual([first.workflow?.revisions?.[0]])
    expect(undone.workflow?.currentRevisionId).toBe('r1')
    // Entries revert to the snapshot; id numbering keeps its high-water mark.
    expect(undone.workflow?.nextRevisionId).toBe(3)
    expect(undone.workflow?.decisions).toEqual({ entries: [], nextId: 2 })
    // Counters, allowance and identity are untouched by an undo.
    expect(undone.workflow?.rounds).toBe(answered.workflow?.rounds)
    expect(undone.workflow?.usage).toEqual(answered.workflow?.usage)
    expect(undone.usage).toBe(answered.usage)
    expect(undone.workflow?.original).toBe('원본')
    expect(undone.workflow?.originalContext).toEqual(['ctx-a'])
    expect(undone.workflow?.id).toBe('wf-1')
    expect(undone.workflow?.sessionId).toBe(SESSION)
  })

  test('undo refuses while a question or limit dialog is pending, and a spent marker allows it', () => {
    const reviewed = withSuccesses(2)
    const asked = reduce(reviewed, {
      type: 'question-ask', workflowId: 'wf-1', round: 2, question: null as unknown as string, status: 'pending',
    }, 1)
    expect(asked.workflow?.questionAsk).toBe('pending')
    expect(reduce(asked, undoEvent(), 2)).toBe(asked)
    const limited = reduce(reviewed, { type: 'limit-ask', workflowId: 'wf-1', round: 2, status: 'pending' }, 1)
    expect(limited.workflow?.limitAsk).toBe('pending')
    expect(reduce(limited, undoEvent(), 2)).toBe(limited)

    // A dialog that already closed no longer blocks the restore.
    const closed = reduce(asked, {
      type: 'question-ask', workflowId: 'wf-1', round: 2, question: null as unknown as string, status: 'closed',
    }, 2)
    const undone = reduce(closed, undoEvent(), 3)
    expect(undone.workflow?.currentRevisionId).toBe('r1')
    expect(undone.workflow?.generation).toBe(2)
    expect(undone.workflow?.questionAsk).toBeUndefined()
  })

  test('undo from a failure clears the failure records and restores reviewing', () => {
    const second = withSuccesses(2, { roundLimit: 7 })
    const failed = reduce(generating(second), { type: 'failed', workflowId: 'wf-1', generation: 1, sessionId: SESSION, error: 'boom' }, 1)
    const refused = reduce(generating(failed), {
      type: 'budget-blocked', workflowId: 'wf-1', generation: 1, sessionId: SESSION,
      requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1'],
    }, 1)
    expect(refused.workflow?.lastError).toBeDefined()
    expect(refused.workflow?.budgetError).toBeDefined()
    const undone = reduce(refused, undoEvent({ currentRevisionId: 'r2' }), 2)
    expect(undone.workflow?.phase).toBe('reviewing')
    expect('lastError' in (undone.workflow ?? {})).toBe(false)
    expect('budgetError' in (undone.workflow ?? {})).toBe(false)
    expect(undone.workflow?.roundLimit).toBe(7)
    // Two successes and one failed attempt: a budget refusal spends no round.
    expect(undone.workflow?.rounds).toBe(3)
  })

  test('consecutive undos walk back successes and a replayed event is ignored', () => {
    const three = withSuccesses(3)
    const firstUndo = reduce(three, undoEvent({ currentRevisionId: 'r3' }), 1)
    expect(firstUndo.workflow?.currentRevisionId).toBe('r2')
    expect(firstUndo.workflow?.generation).toBe(2)
    const secondUndo = reduce(firstUndo, undoEvent({ generation: 2, currentRevisionId: 'r2' }), 1)
    expect(secondUndo.workflow?.currentRevisionId).toBe('r1')
    expect(secondUndo.workflow?.revisions?.map(revision => revision.id)).toEqual(['r1'])
    expect(secondUndo.workflow?.generation).toBe(3)
    // The first undo's own event, replayed at the new epoch, changes nothing.
    expect(reduce(firstUndo, undoEvent({ currentRevisionId: 'r3' }), 1)).toBe(firstUndo)
    // The oldest retained success has no predecessor.
    expect(reduce(secondUndo, undoEvent({ generation: 3, currentRevisionId: 'r1' }), 1)).toBe(secondUndo)
  })

  test('a post-undo answer never recycles a decision id', () => {
    const first = succeed(state({ workflow: workflow({ phase: 'generating' }) }), {
      draft: '첫 초안', message: '메모', question: '어느 쪽?', options: ['A', 'B'],
    })
    const second = succeed(generating(first), { draft: '둘째 초안' })
    const corrected = reduce(second, { type: 'instruct', workflowId: 'wf-1', text: 'A' }, 1)
    const undone = reduce(corrected, undoEvent(), 1)
    const answered = reduce(undone, { type: 'instruct', workflowId: 'wf-1', text: 'B' }, 1)
    expect(undone.workflow?.decisions?.entries).toEqual([])
    expect(answered.workflow?.decisions?.entries.map(entry => entry.id)).toEqual(['d2'])
  })

  test('stale, foreign, mispointed and busy undos are ignored', () => {
    const base = withSuccesses(2)
    for (const event of [
      undoEvent({ sessionId: 'other' }),
      undoEvent({ generation: 9 }),
      undoEvent({ workflowId: 'other' }),
      undoEvent({ currentRevisionId: 'r1' }),
      undoEvent({ currentRevisionId: 'r9' }),
    ]) {
      expect(reduce(base, event, 1)).toBe(base)
    }
    const event = undoEvent()
    for (const phase of ['idle', 'collecting', 'generating', 'transferring', 'sending'] as const) {
      const busy = state({
        workflow: workflow({ phase, revisions: base.workflow?.revisions, currentRevisionId: 'r2', nextRevisionId: 3 }),
      })
      expect(reduce(busy, event, 1)).toBe(busy)
    }
    const fresh = withSuccesses(1)
    expect(reduce(fresh, undoEvent({ currentRevisionId: 'r1' }), 1)).toBe(fresh)
    const empty = state()
    expect(reduce(empty, event, 1)).toBe(empty)
  })

  test('a pre-undo reply is stale on the new epoch and only records usage', () => {
    const undone = reduce(withSuccesses(2), undoEvent(), 2)
    const stale = reduce(undone, {
      type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ draft: '옛 결과' }), usage: usage({ input_tokens: 5 }),
    }, 2)
    expect(stale.workflow?.draft).toBe(undone.workflow?.draft)
    expect(stale.workflow?.generation).toBe(2)
    expect(stale.usage.calls).toBe(undone.usage.calls + 1)
  })
})

describe('reduce — immutability', () => {
  test('a mutating event leaves a frozen input untouched', () => {
    const current = deepFreeze(
      state({
        workflow: deepFreeze(workflow({ phase: 'generating', dialogue: [{ role: 'user', text: '더 짧게' }] })),
        bypass: deepFreeze(bypass()),
        usage: deepFreeze(totals({ calls: 1 })),
      }),
    )
    const snapshot = JSON.stringify(current)

    const next = reduce(
      current,
      { type: 'reply', workflowId: 'wf-1', generation: 1, sessionId: SESSION, reply: reply({ question: '질문' }), usage: usage({ input_tokens: 1 }) },
      99,
    )

    expect(JSON.stringify(current)).toBe(snapshot)
    expect(next).not.toBe(current)
    expect(current.workflow?.phase).toBe('generating')
    expect(current.workflow?.dialogue).toEqual([{ role: 'user', text: '더 짧게' }])
    expect(current.usage.calls).toBe(1)
  })

  test('an ignored event returns the same frozen state object', () => {
    const current = deepFreeze(state({ workflow: workflow({ generation: 2 }) }))
    expect(reduce(current, { type: 'phase', workflowId: 'wf-1', generation: 1, phase: 'generating' }, 1)).toBe(current)
  })
})
