import type { CommandRunResult, On } from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, test } from 'claude-code/testing'

import type {
  DraftRevision,
  GuidanceStatus,
  OptimizerConfig,
  RuntimeState,
  SubmissionStatus,
  TargetModelSnapshot,
  Workflow,
} from '../hooks/contracts'
import { DEFAULT_CONFIG } from '../hooks/contracts'
import { UNDO_NOTICE, type ActionResult } from '../hooks/controller'
import {
  OPTIMIZE_COMMAND,
  formatStatus,
  parseOptimizeArgs,
  registerCommands,
  type CommandController,
  type CommandDeps,
  type SettingsPort,
} from '../hooks/commands'

const ZERO_USAGE = {
  input_tokens: 0,
  output_tokens: 0,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
} as const

function config(over: Partial<OptimizerConfig> = {}): OptimizerConfig {
  return { ...DEFAULT_CONFIG, ...over }
}

function workflow(over: Partial<Workflow> = {}): Workflow {
  return {
    id: 'wf-1',
    sessionId: 'sess-1',
    generation: 1,
    phase: 'reviewing',
    original: '원본 요청',
    originalContext: [],
    draft: '초안 요청',
    context: null,
    dialogue: [],
    rounds: 1,
    ui: 'pane',
    usage: ZERO_USAGE,
    ...over,
  }
}

function liveState(over: Partial<RuntimeState> = {}): RuntimeState {
  return {
    sessionId: 'sess-1',
    workflow: workflow(),
    bypass: null,
    rawMode: null,
    usage: {
      calls: 2,
      input: 300,
      output: 150,
      cacheRead: 10,
      cacheWrite: 5,
      updatedAt: 0,
    },
    ...over,
  }
}

/** One last-applied guidance snapshot, with a matched model unless overridden. */
function guidance(
  target: Partial<TargetModelSnapshot> = {},
  over: Partial<Pick<GuidanceStatus, 'workflowId' | 'round'>> = {},
): GuidanceStatus {
  return {
    workflowId: over.workflowId ?? 'wf-1',
    round: over.round ?? 1,
    target: {
      raw: 'claude-opus-5-5[1m]',
      normalizedId: 'claude-opus-5-5',
      profile: 'opus-5-5',
      reason: 'matched',
      ...target,
    },
  }
}

describe('parseOptimizeArgs', () => {
  test('an empty argument starts from the composer draft', () => {
    expect(parseOptimizeArgs('')).toEqual({ kind: 'start' })
    expect(parseOptimizeArgs('   ')).toEqual({ kind: 'start' })
  })

  test('a plain sentence becomes the optimization text, trimmed', () => {
    expect(parseOptimizeArgs('  로그인 오류를 고쳐줘  ')).toEqual({ kind: 'start', text: '로그인 오류를 고쳐줘' })
    // The whole argument stays, not just the first token.
    expect(parseOptimizeArgs('버그를 찾아줘 그리고 테스트도')).toEqual({
      kind: 'start',
      text: '버그를 찾아줘 그리고 테스트도',
    })
  })

  test('a reserved first word selects its command, case-insensitively', () => {
    expect(parseOptimizeArgs('on')).toEqual({ kind: 'on' })
    expect(parseOptimizeArgs('OFF')).toEqual({ kind: 'off' })
    expect(parseOptimizeArgs('Accept')).toEqual({ kind: 'accept' })
    expect(parseOptimizeArgs('send')).toEqual({ kind: 'send' })
    expect(parseOptimizeArgs('RAW')).toEqual({ kind: 'raw' })
    expect(parseOptimizeArgs('Cancel')).toEqual({ kind: 'cancel' })
    expect(parseOptimizeArgs('MORE')).toEqual({ kind: 'more' })
    expect(parseOptimizeArgs('status')).toEqual({ kind: 'status' })
    expect(parseOptimizeArgs('HELP')).toEqual({ kind: 'help' })
  })

  test('retry carries its optional instruction', () => {
    expect(parseOptimizeArgs('retry')).toEqual({ kind: 'retry' })
    expect(parseOptimizeArgs('retry  조금 더 짧게')).toEqual({ kind: 'retry', instruction: '조금 더 짧게' })
  })

  test('model needs a value', () => {
    expect(parseOptimizeArgs('model')).toEqual({
      kind: 'error',
      message: '모델 이름이 필요합니다. 예: /optimize model haiku',
    })
    expect(parseOptimizeArgs('model   ')).toEqual({
      kind: 'error',
      message: '모델 이름이 필요합니다. 예: /optimize model haiku',
    })
    expect(parseOptimizeArgs('model sonnet')).toEqual({ kind: 'model', model: 'sonnet' })
    expect(parseOptimizeArgs('MODEL claude-3-5-haiku')).toEqual({ kind: 'model', model: 'claude-3-5-haiku' })
  })

  test('argument-less commands reject trailing text but accept the exact word in any case', () => {
    const words = ['on', 'off', 'accept', 'send', 'raw', 'cancel', 'more', 'status', 'decisions', 'help'] as const
    for (const word of words) {
      // The exact word, any case, with surrounding whitespace, stays the command.
      expect(parseOptimizeArgs(word)).toEqual({ kind: word })
      expect(parseOptimizeArgs(`  ${word.toUpperCase()}  `)).toEqual({ kind: word })
      // Trailing text is refused, with the lowercased head and the `--` escape.
      expect(parseOptimizeArgs(`${word} 내용`)).toEqual({
        kind: 'error',
        message: `/optimize ${word} 명령은 추가 인자를 받지 않습니다. 이 문장을 개선하려면 /optimize -- ${word} ... 처럼 입력하세요.`,
      })
    }
    // The message never repeats the rest of the typed line.
    expect(parseOptimizeArgs('SEND this prompt later')).toEqual({
      kind: 'error',
      message: '/optimize send 명령은 추가 인자를 받지 않습니다. 이 문장을 개선하려면 /optimize -- send ... 처럼 입력하세요.',
    })
  })

  test('decisions takes no argument and correct needs an id and a body', () => {
    expect(parseOptimizeArgs('decisions')).toEqual({ kind: 'decisions' })
    expect(parseOptimizeArgs('  DECISIONS  ')).toEqual({ kind: 'decisions' })
    expect(parseOptimizeArgs('correct d1 로컬에서만 처리')).toEqual({
      kind: 'correct', id: 'd1', text: '로컬에서만 처리',
    })
    expect(parseOptimizeArgs('CORRECT   d12   두  번째  결정')).toEqual({
      kind: 'correct', id: 'd12', text: '두  번째  결정',
    })

    for (const args of ['correct', 'correct d1', 'correct   d1   ', 'correct  ']) {
      const parsed = parseOptimizeArgs(args)
      expect(parsed.kind).toBe('error')
      if (parsed.kind === 'error') expect(parsed.message).toContain('정정할 결정 id와 내용이 필요합니다')
    }
    // An unknown id still parses as a correction, never as a new start.
    expect(parseOptimizeArgs('correct d99 whatever').kind).toBe('correct')
  })

  test('the `--` escape always starts an optimization', () => {
    expect(parseOptimizeArgs('-- status 명령을 설명해줘')).toEqual({ kind: 'start', text: 'status 명령을 설명해줘' })
    expect(parseOptimizeArgs('--  raw  ')).toEqual({ kind: 'start', text: 'raw' })
    expect(parseOptimizeArgs('-- more details')).toEqual({ kind: 'start', text: 'more details' })
    expect(parseOptimizeArgs('-- send this prompt later')).toEqual({ kind: 'start', text: 'send this prompt later' })
    expect(parseOptimizeArgs('--')).toEqual({ kind: 'start' })
    // A longer token that merely begins with `--` is not the escape.
    expect(parseOptimizeArgs('--status')).toEqual({ kind: 'start', text: '--status' })
    expect(parseOptimizeArgs('-- show original을 보여줘')).toEqual({ kind: 'start', text: 'show original을 보여줘' })
  })

  test('undo and sources take no argument, in any case', () => {
    expect(parseOptimizeArgs('undo')).toEqual({ kind: 'undo' })
    expect(parseOptimizeArgs('  UNDO  ')).toEqual({ kind: 'undo' })
    expect(parseOptimizeArgs('sources')).toEqual({ kind: 'sources' })
    expect(parseOptimizeArgs('SOURCES')).toEqual({ kind: 'sources' })
    for (const args of ['undo now', 'sources extra']) {
      const parsed = parseOptimizeArgs(args)
      expect(parsed.kind).toBe('error')
      if (parsed.kind === 'error') expect(parsed.message).toContain('추가 인자를 받지 않습니다')
    }
  })

  test('show defaults to draft and takes exactly one known target', () => {
    expect(parseOptimizeArgs('show')).toEqual({ kind: 'show', target: 'draft' })
    expect(parseOptimizeArgs('SHOW Original')).toEqual({ kind: 'show', target: 'original' })
    expect(parseOptimizeArgs('show previous')).toEqual({ kind: 'show', target: 'previous' })
    expect(parseOptimizeArgs('show draft')).toEqual({ kind: 'show', target: 'draft' })
    for (const args of ['show file', 'show draft original']) {
      const parsed = parseOptimizeArgs(args)
      expect(parsed.kind).toBe('error')
      if (parsed.kind === 'error') expect(parsed.message).toContain('draft, original, previous 중 하나')
    }
  })

  test('diff defaults to original and takes exactly one known baseline', () => {
    expect(parseOptimizeArgs('diff')).toEqual({ kind: 'diff', baseline: 'original' })
    expect(parseOptimizeArgs('DIFF Previous')).toEqual({ kind: 'diff', baseline: 'previous' })
    expect(parseOptimizeArgs('diff original')).toEqual({ kind: 'diff', baseline: 'original' })
    for (const args of ['diff draft', 'diff original previous', 'diff 비교']) {
      const parsed = parseOptimizeArgs(args)
      expect(parsed.kind).toBe('error')
      if (parsed.kind === 'error') expect(parsed.message).toContain('original 또는 previous 중 하나')
    }
  })
})

describe('formatStatus', () => {
  test('summarizes the settings, the active run and the usage', () => {
    const text = formatStatus(
      config({ enabled: false, triggerMode: 'prefix', model: 'sonnet', systemPromptFile: '~/p.md' }),
      liveState(),
    )
    expect(text).toContain('꺼짐')
    expect(text).toContain('접두어 "?? "')
    expect(text).toContain('옵티마이저 모델: sonnet')
    expect(text).toContain('시스템 프롬프트 파일: ~/p.md')
    expect(text).toContain('그대로 보내기: 맨 앞에 ">> " 입력(ctrl+u로 해제)')
    expect(text).not.toContain('장기 기억 문맥')
    expect(text).toContain('진행 중인 개선 작업: wf-1')
    expect(text).toContain('단계 reviewing')
    expect(text).toContain('1/5회')
    expect(text).toContain('이 세션 사용량: 2회')
    expect(text).toContain('입력 300')
    expect(text).toContain('출력 150')
  })

  test('names the leading marker the person types for as-is send', () => {
    const text = formatStatus(config(), liveState())
    expect(text).toContain('그대로 보내기: 맨 앞에 ">> " 입력(ctrl+u로 해제)')
    expect(text).not.toContain('그대로 보내기: 꺼짐')
  })

  test('reports the approved job limit separately from the unchanged configured limit', () => {
    const text = formatStatus(config(), liveState({ workflow: workflow({ rounds: 5, roundLimit: 10 }) }))
    expect(text).toContain('최대 라운드: 5')
    expect(text).toContain('진행 중인 개선 작업: wf-1 · 단계 reviewing · 5/10회')
  })

  test('says as-is send is off when rawPrefix is empty', () => {
    const text = formatStatus(config({ rawPrefix: '' }), liveState())
    expect(text).toContain('그대로 보내기: 꺼짐')
    expect(text).not.toContain('그대로 보내기: 맨 앞에')
  })

  test('adds the optimizer-off mode line only while the mode is armed', () => {
    const armed = formatStatus(
      config(),
      liveState({ rawMode: { sessionId: 'sess-1', draft: '초안' } }),
    )
    expect(armed).toContain('옵티마이저 끔 모드: 켜짐 (다음 제출은 그대로 전송)')

    const idle = formatStatus(config(), liveState())
    expect(idle).not.toContain('옵티마이저 끔 모드')
  })

  test('reports paste bypass with its explanation, and no removed line', () => {
    const on = formatStatus(config(), liveState())
    expect(on).toContain('붙여넣기 그대로 보내기: 켬 (붙여넣기·외부 앱 입력만으로 채운 프롬프트는 다듬지 않음)')
    expect(on).not.toContain('장기 기억 문맥')
    expect(on.indexOf('붙여넣기 그대로 보내기')).toBeLessThan(on.indexOf('이 세션 사용량'))

    const off = formatStatus(config({ pasteBypass: false }), liveState())
    expect(off).toContain('붙여넣기 그대로 보내기: 끔')
    expect(off).not.toContain('다듬지 않음')
  })

  test('says so when no run is active and names the last error when failed', () => {
    expect(formatStatus(config(), liveState({ workflow: null }))).toContain('진행 중인 개선 작업: 없음')
    const failed = formatStatus(config(), liveState({ workflow: workflow({ phase: 'failed', lastError: '타임아웃' }) }))
    expect(failed).toContain('단계 failed')
    expect(failed).toContain('마지막 오류: 타임아웃')
  })

  test('reports the last preflight budget refusal with its counts and ids', () => {
    const text = formatStatus(config(), liveState({
      workflow: workflow({
        phase: 'failed',
        lastError: '확정 결정과 필수 입력이 요청 한도(18000자)를 초과했습니다.',
        budgetError: { requiredChars: 18_500, limitChars: 18_000, decisionIds: ['d1', 'd3'] },
      }),
    }))
    expect(text).toContain('마지막 요청 한도 초과: 필요 18500자 / 한도 18000자 · 보호된 결정 d1, d3')
    const empty = formatStatus(config(), liveState({
      workflow: workflow({ phase: 'failed', budgetError: { requiredChars: 18_001, limitChars: 18_000, decisionIds: [] } }),
    }))
    expect(empty).toContain('· 보호된 결정 없음')
  })

  test('reports always mode and an empty system prompt file without a line for it', () => {
    const text = formatStatus(config(), liveState({ workflow: null }))
    expect(text).toContain('트리거: 항상')
    expect(text).not.toContain('시스템 프롬프트 파일')
  })

  test('names the smart mode by what passes through, keeping the other modes verbatim', () => {
    const smart = formatStatus(config({ triggerMode: 'smart' }), liveState({ workflow: null }))
    expect(smart).toContain('트리거: smart (명확한 승인·이어가기 통과) · UI: auto')

    const always = formatStatus(config(), liveState({ workflow: null }))
    expect(always).toContain('트리거: 항상')

    const prefix = formatStatus(config({ triggerMode: 'prefix' }), liveState({ workflow: null }))
    expect(prefix).toContain('트리거: 접두어 "?? "')
  })

  test('combines the smart decision with its input source and recovery route', () => {
    const text = formatStatus(
      config({ triggerMode: 'smart' }),
      liveState({ workflow: null }),
      null,
      { kind: 'pass', passReason: 'smart-continuation', composition: { pasted: false, reason: 'typed' } },
    )
    expect(text).toContain('최근 제출 분류: 원문 통과 (명확한 승인·이어가기) · 입력: 직접 입력')
    expect(text).toContain('직접 최적화: /optimize -- <원문>')
    expect(text.indexOf('트리거: smart')).toBeLessThan(text.indexOf('최근 제출 분류'))
  })

  test('shows the selected refinement level right after the trigger line', () => {
    const expected = {
      quick: '보완 수준: quick (빠른 정리)',
      standard: '보완 수준: standard (일반 보완)',
      deep: '보완 수준: deep (심층 구체화)',
    } as const
    for (const [level, line] of Object.entries(expected)) {
      const text = formatStatus(config({ refinementLevel: level as keyof typeof expected }), liveState())
      expect(text).toContain(line)
      expect(text.indexOf(line)).toBeGreaterThan(text.indexOf('트리거:'))
      expect(text.indexOf(line)).toBeLessThan(text.indexOf('옵티마이저 모델:'))
    }
  })

  test('separates the optimizer model from the model-guidance toggle', () => {
    const on = formatStatus(config({ model: 'haiku', modelGuidance: true }), liveState())
    expect(on).toContain('옵티마이저 모델: haiku · 최대 토큰')
    expect(on).toContain('모델별 지침: 켜짐')

    const off = formatStatus(config({ modelGuidance: false }), liveState())
    expect(off).toContain('모델별 지침: 꺼짐(공통 지침만 사용)')
  })

  test('reads no target before the first detection or after a reset', () => {
    expect(formatStatus(config(), liveState(), null)).toContain('마지막 최적화 대상: 아직 감지하지 않음')
    // An omitted third argument (a legacy caller) reads the same way.
    expect(formatStatus(config(), liveState())).toContain('마지막 최적화 대상: 아직 감지하지 않음')
  })

  test('shows a matched model and the applied profile', () => {
    const text = formatStatus(config(), liveState(), guidance())
    expect(text).toContain('마지막 최적화 대상: claude-opus-5-5[1m] · 적용: opus-5-5')
  })

  test('shows common and its reason for an unlisted model', () => {
    const text = formatStatus(
      config(),
      liveState(),
      guidance({ raw: 'claude-haiku-4-5-20251001', normalizedId: 'claude-haiku-4-5', profile: 'common', reason: 'unlisted' }),
    )
    expect(text).toContain('마지막 최적화 대상: claude-haiku-4-5-20251001 · 적용: common (unlisted)')
  })

  test('shows common and its reason for a bare alias', () => {
    const text = formatStatus(
      config(),
      liveState(),
      guidance({ raw: 'opus', normalizedId: null, profile: 'common', reason: 'alias' }),
    )
    expect(text).toContain('마지막 최적화 대상: opus · 적용: common (alias)')
  })

  test('shows a skipped detection when guidance was off', () => {
    const text = formatStatus(
      config({ modelGuidance: false }),
      liveState(),
      guidance({ raw: null, normalizedId: null, profile: 'common', reason: 'disabled' }),
    )
    expect(text).toContain('마지막 최적화 대상: 감지 생략 · 적용: common (disabled)')
  })

  test('shows a failed detection as unconfirmed with its reason', () => {
    const text = formatStatus(
      config(),
      liveState(),
      guidance({ raw: null, normalizedId: null, profile: 'common', reason: 'timeout' }),
    )
    expect(text).toContain('마지막 최적화 대상: 미확인 · 적용: common (timeout)')
  })

  test('treats a stored blank raw as unconfirmed, not as a model name', () => {
    const text = formatStatus(
      config(),
      liveState(),
      guidance({ raw: '   ', normalizedId: null, profile: 'common', reason: 'empty' }),
    )
    expect(text).toContain('마지막 최적화 대상: 미확인 · 적용: common (empty)')
  })

  test('flattens control characters and caps a long raw at 100 chars plus an ellipsis', () => {
    const raw = `${'a'.repeat(50)}\n${'b'.repeat(149)}`
    const text = formatStatus(
      config(),
      liveState(),
      guidance({ raw, profile: 'common', reason: 'unknown' }),
    )
    const shown = `${'a'.repeat(50)} ${'b'.repeat(49)}…`
    expect(text).toContain(`마지막 최적화 대상: ${shown} · 적용: common (unknown)`)
    // The raw newline never splits the status line.
    expect(text.split('\n').filter(line => line.startsWith('마지막 최적화 대상:'))).toHaveLength(1)
  })
})

/** One stored last-submission diagnostic, as the controller records it. */
function submission(over: Partial<SubmissionStatus> = {}): SubmissionStatus {
  return {
    kind: 'pass',
    passReason: 'pasted',
    composition: { pasted: true, reason: 'keyless-long-insert' },
    ...over,
  }
}

describe('formatStatus — the last submission classification', () => {
  test('shows the classification right after the paste bypass line', () => {
    const text = formatStatus(config(), liveState(), null, submission())
    expect(text).toContain('최근 제출 분류: 원문 통과 (붙여넣기 추정) · 입력: 키 없는 긴 삽입')
    expect(text).toContain('직접 최적화: /optimize -- <원문>')
    expect(text.indexOf('붙여넣기 그대로 보내기')).toBeLessThan(text.indexOf('최근 제출 분류'))
    expect(text.indexOf('최근 제출 분류')).toBeLessThan(text.indexOf('옵티마이저 끔 모드: ') === -1 ? text.indexOf('진행 중인 개선 작업') : text.indexOf('옵티마이저 끔 모드'))
  })

  test('reads as none before a classification, after a reset, or from a legacy controller', () => {
    expect(formatStatus(config(), liveState(), null, null)).toContain('최근 제출 분류: 없음')
    // An omitted fourth argument (a legacy caller) reads the same way.
    expect(formatStatus(config(), liveState())).toContain('최근 제출 분류: 없음')
  })

  test('with bypass off a pasted draft optimizes, so it shows optimize and no recovery route', () => {
    const text = formatStatus(
      config({ pasteBypass: false }),
      liveState(),
      null,
      submission({ kind: 'optimize', trigger: 'auto' }),
    )
    expect(text).toContain('최근 제출 분류: 최적화 대상 (auto) · 입력: 키 없는 긴 삽입')
    expect(text).not.toContain('원문 통과')
    expect(text).not.toContain('/optimize --')
  })

  test('a prefix trigger or an active reply over a pasted draft shows its own decision', () => {
    const prefix = formatStatus(
      config(),
      liveState(),
      null,
      submission({ kind: 'optimize', trigger: 'prefix' }),
    )
    expect(prefix).toContain('최근 제출 분류: 최적화 대상 (prefix) · 입력: 키 없는 긴 삽입')
    expect(prefix).not.toContain('/optimize --')

    const reply = formatStatus(
      config(),
      liveState(),
      null,
      submission({ kind: 'reply', composition: { pasted: true, reason: 'paste-placeholder' } }),
    )
    expect(reply).toContain('최근 제출 분류: 보완 답변 · 입력: 붙여넣기 자리표시')
    expect(reply).not.toContain('/optimize --')
  })

  test('shows the remembered verdict with the base reason for a history recall', () => {
    const text = formatStatus(
      config(),
      liveState(),
      null,
      submission({ composition: { pasted: false, reason: 'history', previousReason: 'typed' } }),
    )
    expect(text).toContain('최근 제출 분류: 원문 통과 (붙여넣기 추정) · 입력: 기록의 기존 판정 (직접 입력)')
  })

  test('renders the diagnostic without any prompt substring', () => {
    const text = formatStatus(config(), liveState(), null, submission())
    expect(text).not.toContain('원본 요청')
    expect(text).not.toContain('초안 요청')
    expect(text).not.toContain('[Pasted text #')
  })
})

/** Records what the command called, so each intent can be asserted once. */
interface Rig {
  deps: CommandDeps
  calls: string[]
  sets: Array<[string, unknown]>
  /** Every `$.config.set` the hook made: `[key, value]`, one per persisted row. */
  configSets: Array<[string, unknown]>
  ui: Array<'pane' | 'composer'>
  /** Which UI choice `chooseUi` answers with. */
  uiChoice: 'pane' | 'composer'
  /** What each controller action returns; success unless a test overrides one. */
  results: Record<'startExplicit' | 'accept' | 'sendDraft' | 'sendOriginal' | 'cancel' | 'extendRounds' | 'correctDecision' | 'undo', ActionResult>
  /** Callbacks the deferred `$.clock.after` captured, in order. */
  scheduled: Array<() => void>
  /** Every `ui.toast` the hook made. */
  toasts: string[]
  /** Each deferred send's controller call, with the id it carried. */
  sendCalls: Array<{ method: 'draft' | 'original'; workflowId: string | undefined }>
  /** When set, the fake `ui.toast` throws, to probe the deferred catch. */
  toastThrows: boolean
  /** When set, the fake `$.config.set` resolves to it. */
  configSetResult: { value?: unknown; deny?: string } | null
  /** When set, the fake `$.config.set` throws it. */
  configSetError: unknown
}

function rig(
  opts: {
    current?: Readonly<RuntimeState>
    config?: OptimizerConfig
    setResult?: { ok: false; error: string }
    configSetResult?: { value?: unknown; deny?: string }
    configSetError?: unknown
    results?: Partial<Record<'startExplicit' | 'accept' | 'sendDraft' | 'sendOriginal' | 'cancel' | 'extendRounds' | 'correctDecision' | 'undo', ActionResult>>
    /**
     * When the key is present, the controller exposes `getGuidanceStatus`
     * (returning this value); when absent, the controller is the legacy facade.
     */
    guidance?: Readonly<GuidanceStatus> | null
    /**
     * When the key is present, the controller exposes `getSubmissionStatus`
     * (returning this value); when absent, the controller is the legacy facade.
     */
    submission?: Readonly<SubmissionStatus> | null
  } = {},
): Rig {
  const calls: string[] = []
  const sets: Array<[string, unknown]> = []
  const configSets: Array<[string, unknown]> = []
  const ui: Array<'pane' | 'composer'> = []
  const scheduled: Array<() => void> = []
  const toasts: string[] = []
  const sendCalls: Array<{ method: 'draft' | 'original'; workflowId: string | undefined }> = []
  const current = opts.current ?? liveState()
  const currentConfig = opts.config ?? config()
  const results: Record<'startExplicit' | 'accept' | 'sendDraft' | 'sendOriginal' | 'cancel' | 'extendRounds' | 'correctDecision' | 'undo', ActionResult> = {
    startExplicit: { ok: true },
    accept: { ok: true },
    sendDraft: { ok: true },
    sendOriginal: { ok: true },
    cancel: { ok: true },
    extendRounds: { ok: true },
    correctDecision: { ok: true },
    undo: { ok: true },
    ...opts.results,
  }

  const controller: CommandController = {
    getState: () => current,
    startExplicit: async (_ports, text, choice) => {
      calls.push(`startExplicit(${text ?? ''},${choice})`)
      return results.startExplicit
    },
    refine: async (_ports, instruction) => {
      calls.push(`refine(${instruction})`)
    },
    retry: async (_ports, instruction) => {
      calls.push(instruction === undefined ? 'retry()' : `retry(${instruction})`)
    },
    extendRounds: async () => {
      calls.push('extendRounds')
      return results.extendRounds
    },
    correctDecision: (id, text) => {
      calls.push(`correctDecision(${id},${text})`)
      return results.correctDecision
    },
    undo: () => {
      calls.push('undo')
      return results.undo
    },
    accept: async () => {
      calls.push('accept')
      return results.accept
    },
    sendDraft: async (_ports, workflowId) => {
      calls.push('sendDraft')
      sendCalls.push({ method: 'draft', workflowId })
      return results.sendDraft
    },
    sendOriginal: async (_ports, workflowId) => {
      calls.push('sendOriginal')
      sendCalls.push({ method: 'original', workflowId })
      return results.sendOriginal
    },
    cancel: async () => {
      calls.push('cancel')
      return results.cancel
    },
  }
  if ('guidance' in opts) {
    const stored = opts.guidance ?? null
    controller.getGuidanceStatus = () => {
      calls.push('getGuidanceStatus')
      return stored
    }
  }
  if ('submission' in opts) {
    const stored = opts.submission ?? null
    controller.getSubmissionStatus = () => {
      calls.push('getSubmissionStatus')
      return stored
    }
  }

  const settings: SettingsPort = {
    get: () => currentConfig,
    set: async (key, value) => {
      sets.push([key, value])
      return opts.setResult ?? { ok: true }
    },
  }

  const self: Rig = {
    calls,
    sets,
    configSets,
    ui,
    uiChoice: 'pane',
    results,
    scheduled,
    toasts,
    sendCalls,
    toastThrows: false,
    configSetResult: opts.configSetResult ?? null,
    configSetError: opts.configSetError,
    deps: {
      controller,
      settings,
      chooseUi: async () => {
        ui.push(self.uiChoice)
        return self.uiChoice
      },
    },
  }
  return self
}

/**
 * The `command.run` hook `registerCommands` registers, captured so the test
 * drives it directly. Since task L wires the same event from the loaded plugin
 * (whose hooks sit above the test's own), dispatching through `$.command.run`
 * would answer with the plugin's real handler, not this rig; capturing keeps
 * the unit isolated.
 */
let wired: ((args: string) => Promise<{ text: string }>) | null = null

/**
 * Registers the `/optimize` hook into a capturer and a base `command.run`
 * beneath it (kept for the pass-through test, which goes through the engine).
 *
 * The hook is driven with a stub `$` carrying only `config.set`, the one member
 * the hook itself reaches; the ports it builds are lazy, so the stubbed
 * controller never reads the rest.
 */
function wire(on: On, r: Rig): void {
  let hook: ((...args: unknown[]) => unknown) | undefined
  const capturing = ((_event: string, ...rest: unknown[]) => {
    hook = rest[rest.length - 1] as (...args: unknown[]) => unknown
    return { catch: () => undefined }
  }) as unknown as On
  registerCommands(capturing, r.deps)

  wired = async args => {
    const e = {
      command: OPTIMIZE_COMMAND.name,
      args,
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    }
    const stub = {
      config: {
        set: async (input: { key: string; value: unknown }) => {
          r.configSets.push([input.key, input.value])
          if (r.configSetError !== undefined) throw r.configSetError
          return r.configSetResult ?? { value: input.value }
        },
      },
      // Spies that would record a port read if `status` (or any intent) made
      // one. `status` must answer without touching the model ports.
      session: {
        model: () => {
          r.calls.push('session.model')
          return 'spy-model'
        },
      },
      model: {
        complete: () => {
          r.calls.push('model.complete')
          return Promise.resolve({})
        },
      },
      // The deferred send path reads these; a callback is queued, never run,
      // until the test flushes it, so ordering against the command return is
      // observable.
      clock: {
        after: (_ms: number, fn: () => void) => {
          r.scheduled.push(fn)
          return { cancel: () => undefined }
        },
      },
      ui: {
        toast: (text: string) => {
          if (r.toastThrows) throw new Error('toast failed')
          r.toasts.push(text)
        },
      },
    }
    return (await hook?.(stub, e)) as { text: string }
  }

  on('command.run', (_$, e) => ({ text: `base:${e.command}` }))
}

/** Runs every callback a deferred send queued, letting its promise settle. */
async function flushScheduled(r: Rig): Promise<void> {
  while (r.scheduled.length > 0) {
    const fn = r.scheduled.shift() as () => void
    fn()
    await Promise.resolve()
    await Promise.resolve()
    await Promise.resolve()
  }
}

/** Runs `/optimize <args>` through the captured hook. */
function run(_$: Engine, args: string): Promise<CommandRunResult> {
  return wired!(args) as unknown as Promise<CommandRunResult>
}

describe('registerCommands — settings intents', () => {
  test('on writes the enabled flag and persists the row', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'on')
    expect(result.text).toBe('자동 가로채기를 켰습니다.\n설정에 저장했습니다.')
    expect(r.sets).toEqual([['enabled', true]])
    expect(r.configSets).toEqual([['prompt-optimizer.enabled', true]])
  })

  test('off clears the enabled flag and persists the row', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'off')
    expect(result.text).toBe('자동 가로채기를 껐습니다.\n설정에 저장했습니다.')
    expect(r.sets).toEqual([['enabled', false]])
    expect(r.configSets).toEqual([['prompt-optimizer.enabled', false]])
  })

  test('model writes the trimmed value and persists it', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'model  sonnet ')
    expect(r.sets).toEqual([['model', 'sonnet']])
    expect(r.configSets).toEqual([['prompt-optimizer.model', 'sonnet']])
    expect(result.text).toBe('옵티마이저 모델을 "sonnet"로 설정했습니다.\n설정에 저장했습니다.')
  })

  test('model reports a refused write and persists nothing', async ($, on) => {
    const r = rig({ setResult: { ok: false, error: 'unknown model' } })
    wire(on, r)
    const result = await run($, 'model nope')
    expect(r.sets).toEqual([['model', 'nope']])
    expect(r.configSets).toEqual([])
    expect(result.text).toBe('모델을 바꾸지 못했습니다: unknown model')
  })

  test('a denied persistent write notes the setting is session-only', async ($, on) => {
    const r = rig({ configSetResult: { deny: 'managed by policy' } })
    wire(on, r)
    const result = await run($, 'off')
    expect(r.configSets).toEqual([['prompt-optimizer.enabled', false]])
    expect(result.text).toBe('자동 가로채기를 껐습니다.\n이번 세션에만 적용됨(managed by policy)')
  })

  test('a thrown persistent write is reported as session-only, never escaping', async ($, on) => {
    const r = rig({ configSetError: new Error('settings are read-only') })
    wire(on, r)
    const result = await run($, 'model sonnet')
    expect(r.configSets).toEqual([['prompt-optimizer.model', 'sonnet']])
    expect(result.text).toBe(
      '옵티마이저 모델을 "sonnet"로 설정했습니다.\n이번 세션에만 적용됨(settings are read-only)',
    )
  })

  test('a persistent write carrying deny: undefined still counts as saved', async ($, on) => {
    // The engine may resolve a write as `{ value, deny: undefined }`; only a
    // string `deny` is a refusal, so this must not read as session-only.
    const r = rig({ configSetResult: { value: true, deny: undefined } })
    wire(on, r)
    const result = await run($, 'on')
    expect(result.text).toBe('자동 가로채기를 켰습니다.\n설정에 저장했습니다.')
    expect(r.configSets).toEqual([['prompt-optimizer.enabled', true]])
  })

  test('model without a value never writes and returns the usage error', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'model')
    expect(r.sets).toEqual([])
    expect(result.text).toContain('사용법 오류')
    expect(result.text).toContain('모델 이름이 필요합니다')
  })

  test('status reads the settings and controller state without a model call', async ($, on) => {
    const r = rig({ config: config({ model: 'sonnet' }) })
    wire(on, r)
    const result = await run($, 'status')
    expect(result.text).toContain('옵티마이저 모델: sonnet')
    expect(result.text).toContain('진행 중인 개선 작업: wf-1')
    expect(result.text).toContain('마지막 최적화 대상: 아직 감지하지 않음')
    expect(r.sets).toEqual([])
    // A controller without `getGuidanceStatus` (the legacy facade) still works.
    expect(r.calls).toEqual([])
  })

  test('status shows the last applied target from the stored guidance', async ($, on) => {
    const r = rig({ guidance: guidance() })
    wire(on, r)
    const result = await run($, 'status')
    expect(result.text).toContain('마지막 최적화 대상: claude-opus-5-5[1m] · 적용: opus-5-5')
    expect(r.sets).toEqual([])
    // One stored-state read; no session.model or model.complete call.
    expect(r.calls).toEqual(['getGuidanceStatus'])
  })

  test('status shows a skipped detection when the stored snapshot is disabled', async ($, on) => {
    const r = rig({
      config: config({ modelGuidance: false }),
      guidance: guidance({ raw: null, normalizedId: null, profile: 'common', reason: 'disabled' }),
    })
    wire(on, r)
    const result = await run($, 'status')
    expect(result.text).toContain('모델별 지침: 꺼짐(공통 지침만 사용)')
    expect(result.text).toContain('마지막 최적화 대상: 감지 생략 · 적용: common (disabled)')
    expect(r.calls).toEqual(['getGuidanceStatus'])
  })

  test('status shows the stored submission classification without a model call', async ($, on) => {
    const r = rig({
      submission: {
        kind: 'pass',
        passReason: 'pasted',
        composition: { pasted: true, reason: 'keyless-long-insert' },
      },
    })
    wire(on, r)
    const result = await run($, 'status')
    expect(result.text).toContain('최근 제출 분류: 원문 통과 (붙여넣기 추정) · 입력: 키 없는 긴 삽입')
    expect(result.text).toContain('직접 최적화: /optimize -- <원문>')
    expect(r.sets).toEqual([])
    // One stored-state read; no session.model or model.complete call.
    expect(r.calls).toEqual(['getSubmissionStatus'])
  })

  test('status treats a null stored guidance as not yet detected', async ($, on) => {
    const r = rig({ guidance: null })
    wire(on, r)
    const result = await run($, 'status')
    expect(result.text).toContain('마지막 최적화 대상: 아직 감지하지 않음')
    expect(r.calls).toEqual(['getGuidanceStatus'])
  })

  test('help lists the commands without touching controller or settings', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'help')
    expect(result.text).toContain('/optimize accept')
    expect(result.text).toContain('/optimize more')
    expect(result.text).toContain('/optimize model <id>')
    expect(r.sets).toEqual([])
    expect(r.calls).toEqual([])
  })
})

describe('registerCommands — controller intents', () => {
  test('decisions lists the recorded sources without any controller action', async ($, on) => {
    const r = rig({
      current: liveState({
        workflow: workflow({
          decisions: {
            entries: [{
              id: 'd1',
              text: '경영진',
              source: {
                kind: 'user-answer',
                questionId: 'q:wf-1:1:1',
                question: '대상 독자는?',
                options: ['경영진', '개발팀'],
                answeredAfterRound: 1,
              },
              selectedOption: { index: 1, text: '경영진' },
            }],
            nextId: 2,
          },
        }),
      }),
    })
    wire(on, r)
    const result = await run($, 'decisions')
    expect(r.calls).toEqual([])
    expect(result.text).toContain('확정된 사용자 결정:')
    expect(result.text).toContain('원문: 사용자 원문')
    expect(result.text).toContain('d1 · 활성')
    expect(result.text).toContain('질문 q:wf-1:1:1')
    expect(result.text).toContain('1) 경영진 / 2) 개발팀')
    expect(result.text).toContain('답변: 경영진')
    expect(result.text).toContain('선택: 1) 경영진')
    expect(result.text).toContain('/optimize correct <id> <내용>')
  })

  test('correct passes the id and body to the controller and returns its line', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'correct d1 로컬에서만 처리')
    expect(r.calls).toEqual(['correctDecision(d1,로컬에서만 처리)'])
    expect(result.text).toBe('결정을 정정했습니다. /optimize retry로 개선안에 반영하세요.')
  })

  test('a correction at the round limit returns the approval-first line', async ($, on) => {
    const r = rig({ current: liveState({ workflow: workflow({ rounds: 5 }) }) })
    wire(on, r)
    const result = await run($, 'correct d1 로컬')
    expect(r.calls).toEqual(['correctDecision(d1,로컬)'])
    expect(result.text).toBe(
      '결정을 정정했습니다. 라운드 한도에 도달했으니 /optimize more 로 승인한 뒤 /optimize retry 로 반영하세요.',
    )
  })

  test('correction refusals, no-workflow and invalid shapes never start a run', async ($, on) => {
    const refused = rig({
      results: { correctDecision: { ok: false, reason: '결정 d9을(를) 찾지 못했습니다.' } },
    })
    wire(on, refused)
    expect((await run($, 'correct d9 내용')).text).toBe('결정 d9을(를) 찾지 못했습니다.')
    expect(refused.calls).toEqual(['correctDecision(d9,내용)'])

    const none = rig({ current: liveState({ workflow: null }) })
    wire(on, none)
    expect((await run($, 'decisions')).text).toContain('진행 중인 개선 작업이 없습니다')
    expect((await run($, 'correct d1 내용')).text).toContain('진행 중인 개선 작업이 없습니다')
    expect(none.calls).toEqual([])

    const invalid = rig()
    wire(on, invalid)
    expect((await run($, 'correct d1')).text).toContain('사용법 오류')
    expect((await run($, 'decisions extra')).text).toContain('사용법 오류')
    expect(invalid.calls).toEqual([])
  })

  test('a plain sentence starts an explicit run with the chosen UI', async ($, on) => {
    const r = rig()
    r.uiChoice = 'composer'
    wire(on, r)
    const result = await run($, '로그인 오류를 고쳐줘')
    expect(r.calls).toEqual(['startExplicit(로그인 오류를 고쳐줘,composer)'])
    expect(r.ui).toEqual(['composer'])
    expect(result.text).toBe('입력한 텍스트로 개선을 시작합니다.')
  })

  test('a bare command starts from the composer draft', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, '')
    expect(r.calls).toEqual(['startExplicit(,pane)'])
    expect(result.text).toBe('현재 입력창 초안으로 개선을 시작합니다.')
  })

  test('a refused start answers with the reason instead of announcing a run', async ($, on) => {
    const reason = '이미 개선 작업이 진행 중입니다.'
    const r = rig({ results: { startExplicit: { ok: false, reason } } })
    wire(on, r)
    expect((await run($, '로그인 오류를 고쳐줘')).text).toBe(reason)
    expect((await run($, '')).text).toBe(reason)
  })

  test('accept, send, raw and cancel each call their controller method once', async ($, on) => {
    const r = rig()
    wire(on, r)
    await run($, 'accept')
    await run($, 'send')
    await flushScheduled(r)
    await run($, 'raw')
    await flushScheduled(r)
    await run($, 'cancel')
    expect(r.calls).toEqual(['accept', 'sendDraft', 'sendOriginal', 'cancel'])
  })

  test('send and raw defer the controller call until after the command returns', async ($, on) => {
    const r = rig()
    wire(on, r)

    const sent = await run($, 'send')
    expect(sent.text).toBe('개선안 전송을 예약했습니다.')
    // Nothing yet: a submit made inside `command.run` would be refused.
    expect(r.calls).toEqual([])
    await flushScheduled(r)
    expect(r.calls).toEqual(['sendDraft'])

    const raw = await run($, 'raw')
    expect(raw.text).toBe('원문 전송을 예약했습니다.')
    expect(r.calls).toEqual(['sendDraft'])
    await flushScheduled(r)
    expect(r.calls).toEqual(['sendDraft', 'sendOriginal'])
  })

  test('a run mid-flight is refused synchronously and never scheduled', async ($, on) => {
    const r = rig({ current: liveState({ workflow: workflow({ phase: 'sending' }) }) })
    wire(on, r)
    for (const args of ['send', 'raw']) {
      expect((await run($, args)).text).toBe('개선 작업을 처리하는 중입니다.')
    }
    expect(r.scheduled).toEqual([])
    expect(r.calls).toEqual([])
  })

  test('an empty draft or original is refused synchronously and never scheduled', async ($, on) => {
    const emptyDraft = rig({ current: liveState({ workflow: workflow({ draft: '' }) }) })
    wire(on, emptyDraft)
    expect((await run($, 'send')).text).toBe('전송할 개선안이 없습니다.')
    expect(emptyDraft.scheduled).toEqual([])

    const emptyOriginal = rig({ current: liveState({ workflow: workflow({ original: '' }) }) })
    wire(on, emptyOriginal)
    expect((await run($, 'raw')).text).toBe('전송할 원문이 없습니다.')
    expect(emptyOriginal.scheduled).toEqual([])
  })

  test('a deferred controller refusal toasts only the in-flight reason', async ($, on) => {
    const inFlight = rig({ results: { sendDraft: { ok: false, reason: '개선 작업을 처리하는 중입니다.' } } })
    wire(on, inFlight)
    await run($, 'send')
    await flushScheduled(inFlight)
    expect(inFlight.toasts).toEqual(['개선 작업을 처리하는 중입니다.'])

    // Every other failure is already notified by the controller: no second toast.
    const other = rig({ results: { sendDraft: { ok: false, reason: '전송이 차단되었습니다: no target' } } })
    wire(on, other)
    await run($, 'send')
    await flushScheduled(other)
    expect(other.toasts).toEqual([])
  })

  test('a deferred send that throws toasts the failure and does not escape', async ($, on) => {
    const r = rig()
    r.deps.controller.sendDraft = async () => {
      throw new Error('boom')
    }
    wire(on, r)
    await run($, 'send')
    await flushScheduled(r)
    expect(r.toasts).toEqual(['전송에 실패했습니다: boom'])
  })

  test('a deferred send carries the workflow id captured at command time', async ($, on) => {
    const r = rig()
    wire(on, r)

    const sent = await run($, 'send')
    expect(sent.text).toBe('개선안 전송을 예약했습니다.')
    // A different run replaces the captured one before the callback runs; the
    // deferred call must still name the run the person sent from.
    r.deps.controller.getState = () => liveState({ workflow: workflow({ id: 'wf-2' }) })
    await flushScheduled(r)

    expect(r.sendCalls).toEqual([{ method: 'draft', workflowId: 'wf-1' }])
  })

  test('a throwing toast sink is contained and never becomes an unhandled rejection', async ($, on) => {
    const r = rig({ results: { sendDraft: { ok: false, reason: '개선 작업을 처리하는 중입니다.' } } })
    r.toastThrows = true
    wire(on, r)

    await run($, 'send')
    await flushScheduled(r)

    expect(r.toasts).toEqual([])
  })

  test('successful actions keep their success lines', async ($, on) => {
    const r = rig()
    wire(on, r)
    expect((await run($, 'accept')).text).toBe(
      '개선안을 입력창으로 가져왔습니다. 내용을 확인하고 Enter를 누르세요.',
    )
    expect((await run($, 'send')).text).toBe('개선안 전송을 예약했습니다.')
    await flushScheduled(r)
    expect((await run($, 'raw')).text).toBe('원문 전송을 예약했습니다.')
    await flushScheduled(r)
    expect((await run($, 'cancel')).text).toBe('개선 작업을 취소했습니다.')
  })

  test('a refused cancel answers with the controller reason, not a success', async ($, on) => {
    // A cancel during a transfer is refused by the controller; the command must
    // relay that reason instead of its blanket "취소했습니다." line.
    const r = rig({ results: { cancel: { ok: false, reason: '전송 중이라 취소할 수 없습니다' } } })
    wire(on, r)
    const result = await run($, 'cancel')
    expect(r.calls).toEqual(['cancel'])
    expect(result.text).toBe('전송 중이라 취소할 수 없습니다')
  })

  test('a refused accept answers with the controller reason; a deferred send refuses via toast', async ($, on) => {
    const r = rig({
      results: {
        accept: { ok: false, reason: '입력창이 개선안을 거부했습니다' },
        sendDraft: { ok: false, reason: '전송이 차단되었습니다: no target' },
        sendOriginal: { ok: false, reason: '전송에 실패했습니다: boom' },
      },
    })
    wire(on, r)
    expect((await run($, 'accept')).text).toBe('입력창이 개선안을 거부했습니다')
    // send/raw answer with the deferral line; a blocked send surfaces no second
    // toast because the controller already notified the reason.
    expect((await run($, 'send')).text).toBe('개선안 전송을 예약했습니다.')
    expect((await run($, 'raw')).text).toBe('원문 전송을 예약했습니다.')
    await flushScheduled(r)
    expect(r.calls).toEqual(['accept', 'sendDraft', 'sendOriginal'])
    expect(r.toasts).toEqual([])
  })

  test('retry passes the instruction, or none when absent', async ($, on) => {
    const r = rig()
    wire(on, r)
    expect((await run($, 'retry 더 짧게')).text).toBe('보완 내용으로 다시 다듬습니다.')
    // The round takes as long as the model does, so the answer never waits for it.
    expect(r.calls).toEqual([])
    await flushScheduled(r)
    expect((await run($, 'retry')).text).toBe('같은 요청으로 다시 다듬습니다.')
    await flushScheduled(r)
    expect(r.calls).toEqual(['retry(더 짧게)', 'retry()'])
  })

  test('retry during a running round reports the refusal instead of announcing a retry', async ($, on) => {
    for (const phase of ['collecting', 'generating', 'transferring', 'sending'] as const) {
      const base = liveState()
      const r = rig({ current: { ...base, workflow: { ...base.workflow!, phase } } })
      wire(on, r)
      expect((await run($, 'retry 더 짧게')).text).toBe('개선 작업을 처리하는 중입니다.')
      await flushScheduled(r)
      expect(r.calls).toEqual([])
    }
  })

  test('retry at the round limit names the limit and the way on, and starts no round', async ($, on) => {
    const base = liveState()
    const { maxRounds } = config()
    for (const [patch, guide] of [
      [{ question: '형식?' }, '미해결 질문이 남아 있습니다'],
      [{ question: null, correctionPending: true }, '정정한 결정이 아직 반영되지 않았습니다'],
      [{ question: null, correctionPending: false }, '/optimize accept'],
    ] as const) {
      const r = rig({ current: { ...base, workflow: { ...base.workflow!, rounds: maxRounds, ...patch } } })
      wire(on, r)
      const { text } = await run($, 'retry')
      expect(text).toContain('개선 횟수 한도에 도달했습니다')
      expect(text).toContain(guide)
      expect(text).not.toContain('다시 다듬습니다')
      // The controller opens its approval dialog; nothing is left scheduled.
      expect(r.calls).toEqual(['retry()'])
      expect(r.scheduled).toHaveLength(0)
    }
  })

  test('a retry deferred past a replaced run leaves the new run alone', async ($, on) => {
    const base = liveState()
    const current = { ...base, workflow: { ...base.workflow! } }
    const r = rig({ current })
    wire(on, r)
    await run($, 'retry')
    current.workflow = { ...current.workflow, id: 'wf-other' }
    await flushScheduled(r)
    expect(r.calls).toEqual([])
  })

  test('a deferred retry that throws becomes one toast', async ($, on) => {
    const r = rig()
    r.deps.controller.retry = async () => { throw new Error('boom') }
    wire(on, r)
    await run($, 'retry')
    await flushScheduled(r)
    await Promise.resolve()
    expect(r.toasts).toEqual(['다시 다듬지 못했습니다: boom'])
  })

  test('more approves five rounds through the controller without changing settings', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'more')
    expect(result.text).toBe('이번 개선 작업에 5회를 추가로 허용했습니다.')
    expect(r.calls).toEqual(['extendRounds'])
    expect(r.sets).toEqual([])
    expect(r.configSets).toEqual([])
  })

  test('a refused more command preserves the controller reason', async ($, on) => {
    const reason = '추가 라운드 승인 창에서 답을 선택하세요.'
    const r = rig({ results: { extendRounds: { ok: false, reason } } })
    wire(on, r)
    expect((await run($, 'more')).text).toBe(reason)
    expect(r.calls).toEqual(['extendRounds'])
    expect(r.sets).toEqual([])
    expect(r.configSets).toEqual([])
  })

  test('an active-workflow command with no run says so and calls nothing', async ($, on) => {
    const r = rig({ current: liveState({ workflow: null }) })
    wire(on, r)
    for (const args of ['accept', 'send', 'raw', 'cancel', 'retry', 'more']) {
      const result = await run($, args)
      expect(result.text).toContain('진행 중인 개선 작업이 없습니다')
    }
    expect(r.calls).toEqual([])
    expect(r.sets).toEqual([])
  })

  test('trailing text after an argument-less command changes nothing', async ($, on) => {
    // A sendable draft is active, so `send`/`raw`/`cancel`/`off` would each act
    // if the parser dropped the trailing text; the usage error must pre-empt it.
    const r = rig()
    wire(on, r)
    for (const args of [
      'send 내용',
      'raw 내용',
      'cancel 내용',
      'off 내용',
      'accept 내용',
      'more 내용',
      'on 내용',
      'status 내용',
      'help 내용',
    ]) {
      const result = await run($, args)
      expect(result.text).toContain('사용법 오류:')
    }
    expect(r.calls).toEqual([])
    expect(r.sets).toEqual([])
    expect(r.configSets).toEqual([])
    expect(r.scheduled).toEqual([])
    expect(r.ui).toEqual([])
  })

  test('a trailing-text syntax error reads the same with no active workflow', async ($, on) => {
    const r = rig({ current: liveState({ workflow: null }) })
    wire(on, r)
    const result = await run($, 'send 내용')
    expect(result.text).toBe(
      '사용법 오류: /optimize send 명령은 추가 인자를 받지 않습니다. 이 문장을 개선하려면 /optimize -- send ... 처럼 입력하세요.',
    )
    expect(r.calls).toEqual([])
    expect(r.scheduled).toEqual([])
    expect(r.sets).toEqual([])
  })

  test('a controller throw becomes one error line and does not escape', async ($, on) => {
    const r = rig()
    r.deps.controller.accept = async () => {
      throw new Error('controller exploded')
    }
    wire(on, r)
    const result = await run($, 'accept')
    expect(result.text).toBe('오류: controller exploded')
  })
})

describe('registerCommands — review and undo intents', () => {
  function revision(id: string, draft: string, over: Partial<DraftRevision> = {}): DraftRevision {
    return {
      id,
      successfulRound: 1,
      draft,
      message: '',
      question: null,
      questionId: null,
      options: [],
      dialogue: [],
      decisions: { entries: [], nextId: 1 },
      ...over,
    }
  }

  /** A workflow holding two retained successes, the second being current. */
  function historyState(over: Partial<Workflow> = {}): RuntimeState {
    return liveState({
      workflow: workflow({
        draft: '현재 초안 첫 줄',
        revisions: [revision('r1', '직전 초안 첫 줄'), revision('r2', '현재 초안 첫 줄')],
        currentRevisionId: 'r2',
        nextRevisionId: 3,
        ...over,
      }),
    })
  }

  test('undo calls the controller and answers with the shared success notice', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'undo')
    expect(result.text).toBe(UNDO_NOTICE)
    expect(r.calls).toEqual(['undo'])
  })

  test('undo answers the controller refusal verbatim', async ($, on) => {
    const r = rig({ results: { undo: { ok: false, reason: '되돌릴 이전 성공 라운드가 없습니다.' } } })
    wire(on, r)
    expect((await run($, 'undo')).text).toBe('되돌릴 이전 성공 라운드가 없습니다.')
    expect(r.calls).toEqual(['undo'])
  })

  test('undo on a host without the method says so instead of starting a run', async ($, on) => {
    const r = rig()
    wire(on, r)
    delete (r.deps.controller as Partial<typeof r.deps.controller>).undo
    expect((await run($, 'undo')).text).toBe('되돌리기를 지원하지 않는 호스트입니다.')
    expect(r.calls).toEqual([])
  })

  test('undo without a workflow never reaches the controller', async ($, on) => {
    const r = rig({ current: liveState({ workflow: null }) })
    wire(on, r)
    expect((await run($, 'undo')).text).toContain('진행 중인 개선 작업이 없습니다')
    expect(r.calls).toEqual([])
  })

  test('show returns the full stored text for each target', async ($, on) => {
    const r = rig({ current: historyState() })
    wire(on, r)
    expect((await run($, 'show')).text).toBe('현재 개선안:\n현재 초안 첫 줄')
    expect((await run($, 'show draft')).text).toBe('현재 개선안:\n현재 초안 첫 줄')
    expect((await run($, 'show original')).text).toBe('사용자 원문:\n원본 요청')
    expect((await run($, 'show previous')).text).toBe('직전 성공 라운드 개선안:\n직전 초안 첫 줄')
    expect(r.calls).toEqual([])
  })

  test('show previous matches the retained-history boundary', async ($, on) => {
    const first = rig({ current: historyState({ revisions: [revision('r1', '유일한 초안')], currentRevisionId: 'r1' }) })
    wire(on, first)
    expect((await run($, 'show previous')).text).toBe('비교할 이전 성공 라운드가 없습니다.')

    const evicted = rig({
      current: historyState({
        revisions: [revision('r6', '가장 오래된 보관 초안'), revision('r7', '현재 초안')],
        currentRevisionId: 'r7',
      }),
    })
    wire(on, evicted)
    expect((await run($, 'show previous')).text).toBe('직전 성공 라운드 개선안:\n가장 오래된 보관 초안')
  })

  test('show without a draft yet says so instead of printing an empty text', async ($, on) => {
    const r = rig({ current: historyState({ draft: '' }) })
    wire(on, r)
    expect((await run($, 'show')).text).toBe('아직 생성된 개선안이 없습니다.')
  })

  test('diff compares the stored draft against the chosen baseline, never the composer', async ($, on) => {
    const r = rig({ current: historyState() })
    wire(on, r)
    const againstOriginal = (await run($, 'diff')).text ?? ''
    expect(againstOriginal.startsWith('원문 대비 변경\n')).toBe(true)
    expect(againstOriginal).toContain('-원본 요청')
    expect(againstOriginal).toContain('+현재 초안 첫 줄')
    expect(againstOriginal).not.toContain('요약 생략')

    const againstPrevious = (await run($, 'diff previous')).text ?? ''
    expect(againstPrevious.startsWith('직전 성공 라운드 대비 변경\n')).toBe(true)
    expect(againstPrevious).toContain('-직전 초안 첫 줄')
    expect(againstPrevious).toContain('+현재 초안 첫 줄')
    expect(r.calls).toEqual([])
  })

  test('diff summarizes beyond 80 rendered lines with the omitted count', async ($, on) => {
    // No shared line: one removal plus 101 additions, 102 rendered lines.
    const draft = ['현재 첫 줄', ...Array.from({ length: 100 }, (_, i) => `추가 ${i + 1}`)].join('\n')
    const r = rig({ current: historyState({ draft }) })
    wire(on, r)
    const text = (await run($, 'diff previous')).text ?? ''
    expect(text).toContain('변경: +101 -1')
    const lines = text.split('\n')
    // Title, heading, the kept window of 80, then the omitted-count line.
    expect(lines).toHaveLength(83)
    expect(lines.filter(line => line.startsWith('+'))).toHaveLength(79)
    expect(lines.filter(line => line.startsWith('-'))).toHaveLength(1)
    expect(text).toContain('… 외 22줄 요약 생략')
    expect(text).toContain('전체 텍스트는 /optimize show previous 와 /optimize show 로 확인')
  })

  test('diff previous and show previous share the same predecessor error', async ($, on) => {
    const r = rig({ current: historyState({ revisions: [revision('r1', '유일한 초안')], currentRevisionId: 'r1' }) })
    wire(on, r)
    expect((await run($, 'diff previous')).text).toBe('비교할 이전 성공 라운드가 없습니다.')
    expect((await run($, 'show previous')).text).toBe('비교할 이전 성공 라운드가 없습니다.')
  })

  test('diff without a draft says there is nothing to compare', async ($, on) => {
    const r = rig({ current: historyState({ draft: '' }) })
    wire(on, r)
    expect((await run($, 'diff')).text).toBe('비교할 개선안이 없습니다.')
  })

  test('sources combine the decision ledger with the collector records', async ($, on) => {
    const r = rig({
      current: liveState({
        workflow: workflow({
          decisions: {
            entries: [{
              id: 'd1',
              text: '경영진',
              source: {
                kind: 'user-answer', questionId: 'q:wf-1:1:1', question: '대상 독자는?',
                options: ['경영진', '개발팀'], answeredAfterRound: 1,
              },
            }],
            nextId: 2,
          },
          context: {
            conversation: '', rules: '', location: '', tools: '', text: '', chars: 0,
            repositorySources: [
              { path: 'docs/GLOSSARY.md', excerpt: 'docs/GLOSSARY.md\n3: 독자: 경영진과 개발팀', kind: 'domain' },
            ],
          },
        }),
      }),
    })
    wire(on, r)
    const result = await run($, 'sources')
    expect(result.text).toContain('확정된 사용자 결정:')
    expect(result.text).toContain('- d1 · 활성')
    expect(result.text).toContain('수집한 저장소 근거 · 현재 요청 포함 여부는 별도:')
    expect(result.text).toContain('- [domain] docs/GLOSSARY.md')
    expect(result.text).toContain('  3: 독자: 경영진과 개발팀')
    expect(result.text).toContain('미확정 제안')
    expect(r.calls).toEqual([])
  })

  test('sources without a workflow never reads a port or starts a run', async ($, on) => {
    const r = rig({ current: liveState({ workflow: null }) })
    wire(on, r)
    expect((await run($, 'sources')).text).toContain('진행 중인 개선 작업이 없습니다')
    expect(r.calls).toEqual([])
  })

  test('review and undo answers stay command text with no optimizer data in the transcript', async ($, on) => {
    const r = rig({ current: historyState() })
    wire(on, r)
    for (const args of ['undo', 'show', 'diff', 'sources']) {
      const result = await run($, args)
      expect(Object.keys(result).sort()).toEqual(['text'])
      expect(result.text?.length).toBeGreaterThan(0)
    }
    // No port was touched: no model, prompt or submit spy fired.
    expect(r.calls).toEqual(['undo'])
    expect(r.scheduled).toEqual([])
  })
})

describe('registerCommands — result shape and pass-through', () => {
  test('the result carries text only, never a context for the main model', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await run($, 'on')
    // `ref` is the engine's own run tag; what must never appear is `context`.
    expect(result.text).toBe('자동 가로채기를 켰습니다.\n설정에 저장했습니다.')
    expect(result.context).toBeUndefined()
    expect('context' in result).toBe(false)
  })

  test('another command passes through to the hooks beneath', async ($, on) => {
    const r = rig()
    wire(on, r)
    const result = await $.command.run({
      command: 'other',
      args: '',
      origin: { kind: 'composer' },
      presentation: { isFullscreen: false, columns: 80 },
    })
    expect(result.text).toBe('base:other')
    expect(r.calls).toEqual([])
    expect(r.sets).toEqual([])
  })
})
