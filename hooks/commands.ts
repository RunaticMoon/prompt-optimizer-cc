/**
 * The `/optimize` slash command (DESIGN ⑥ 설정과 명령, 작업 J).
 *
 * `parseOptimizeArgs` turns the typed argument string into one intent, without
 * touching the engine; `registerCommands` binds that intent to the controller
 * and the settings port through a single `command.run` hook, narrowed to
 * `{ command: 'optimize' }` so every other command passes through untouched.
 *
 * The hook answers with `{ text }` alone: its lines are what the person sees,
 * and no `context` is ever returned, so nothing of the optimizer's dialogue
 * reaches the main transcript or the main model.
 *
 * Two loader facts shape the module:
 *
 * - `$` may only be used at its call site (`$.noun.method(...)`). `portsOf`
 *   builds an {@link EnginePorts} of closures here and the controller receives
 *   that plain object, never `$` itself.
 * - A `command.run` registration is matched, never bare: another file (task L)
 *   owns `command.register` and the session wiring.
 */

import type { CommandSpec, EngineInterface, On } from 'claude-code'

import type {
  ConfigKey,
  EnginePorts,
  GuidanceStatus,
  OptimizerConfig,
  RefinementLevel,
  RuntimeState,
  SubmissionStatus,
  Workflow,
} from './contracts'
import {
  CORRECTION_LIMIT_NOTICE,
  CORRECTION_NOTICE,
  IN_FLIGHT_REASON,
  LIMIT_NOTICE,
  UNDO_NOTICE,
  type ActionResult,
  extensionGuide,
} from './controller'
import { formatDecisions } from './decision-view'
import { undoTarget } from './revisions'
import { NO_PREVIOUS_NOTICE, formatDraftDiff, formatShow, formatSources } from './review-view'
import { canStartRound, workflowRoundLimit } from './state'
import { formatSubmissionStatus } from './submission-status'
import type { UiPorts } from './ui/ui-ports'

/** The `/optimize` command spec; task L passes it to `$.command.register`. */
export const OPTIMIZE_COMMAND: CommandSpec = {
  name: 'optimize',
  description: '프롬프트 옵티마이저: 개선 시작·승인·전송·설정',
  argumentHint:
    '[text|on|off|accept|send|raw|cancel|retry|more|status|decisions|correct <id> <text>|model <id>|undo|show|diff|sources]',
  immediate: true,
}

/**
 * The slice of the settings the command needs: the current config for `status`,
 * and one validated write for `on`/`off`/`model`. The host owns persistence and
 * validation; the command only reports what came back.
 */
export interface SettingsPort {
  /** The config in force now. */
  get(): OptimizerConfig
  /** Writes one key; a rejected value returns `{ ok: false, error }`. */
  set(key: ConfigKey, value: unknown): Promise<{ ok: true } | { ok: false; error: string }>
}

/**
 * The controller surface the command drives (task I's `OptimizerController`).
 *
 * Declared locally with only the members used here; TypeScript's structural
 * typing lets task I's implementation pass as-is. The actions that may be
 * refused return the controller's {@link ActionResult}, so the command answers
 * with the reason it carried when it did not succeed. Each method takes the
 * engine ports the command built, never `$`.
 */
export interface CommandController {
  /** The current serializable state, for `status`. */
  getState(): Readonly<RuntimeState>
  /**
   * The target model applied to the last request actually sent, or `null`
   * before one is sent and after a session start/end. Optional so a host
   * without the round-level detection still answers `status`. Reads stored
   * state only: it never calls the model getter or any other port.
   */
  getGuidanceStatus?(): Readonly<GuidanceStatus> | null
  /**
   * The last classified composer submission's verdict and its reason, or `null`
   * before one exists and after a session start/end. Optional so a controller
   * without the diagnostic still answers `status`. Reads stored state only: it
   * never calls the model getter or any other port.
   */
  getSubmissionStatus?(): Readonly<SubmissionStatus> | null
  /** Starts an explicit optimization; `text` absent means the composer draft. */
  startExplicit(ports: EnginePorts, text: string | undefined, ui: 'pane' | 'composer'): Promise<ActionResult>
  /** Continues the dialogue with one supplement. */
  refine(ports: EnginePorts, instruction: string): Promise<void>
  /** Re-runs the last completion, optionally with a supplement. */
  retry(ports: EnginePorts, instruction?: string): Promise<void>
  /** Explicitly approves five more rounds for the active job. */
  extendRounds(ports: EnginePorts): Promise<ActionResult>
  /** Explicitly replaces one active decision; absent on an older host. */
  correctDecision?(id: string, text: string): ActionResult
  /** Restores the preceding successful revision; absent on an older host. */
  undo?(): ActionResult
  /** Restores the draft into the composer. */
  accept(ports: EnginePorts): Promise<ActionResult>
  /** Sends the improved draft now. */
  sendDraft(ports: EnginePorts, workflowId?: string): Promise<ActionResult>
  /** Sends the stored original. */
  sendOriginal(ports: EnginePorts, workflowId?: string): Promise<ActionResult>
  /** Cancels the active run. */
  cancel(ports: EnginePorts): Promise<ActionResult>
}

/** What `registerCommands` needs: the controller, the settings, and the UI choice. */
export interface CommandDeps {
  /** The improvement dialogue's controller. */
  controller: CommandController
  /** Read/validate settings for the `on`, `off`, `model` and `status` intents. */
  settings: SettingsPort
  /**
   * Asks the host to try a pane; its answer picks the explicit run's UI.
   *
   * The ports are the ones built inside this hook from the live `$`: opening
   * the pane inside the command's own dispatch is what lets a narrow terminal
   * still place it (2.1.285's user-gesture rule).
   */
  chooseUi(ui: UiPorts): Promise<'pane' | 'composer'>
}

/**
 * The persistent `/config` row `/optimize on|off|model` mirrors into. Kept as
 * the caller's request; the row key itself is spelled literally at the hook's
 * `$.config.set` call site.
 */
export type PersistRequest =
  | { kind: 'enabled'; value: boolean }
  | { kind: 'model'; value: string }

/**
 * What one `/optimize` run produced: the line(s) shown, and, when a settings
 * intent succeeded in memory, the row the caller should persist. The caller
 * performs the write (only it holds `$`) and appends its result to the text.
 */
export interface CommandOutcome {
  /** The line(s) the person sees. */
  text: string
  /** The setting to mirror into persistent config, when one changed. */
  persist?: PersistRequest
}

/** One parsed `/optimize` invocation. */
export type ParsedCommand =
  | { kind: 'start'; text?: string }
  | { kind: 'on' }
  | { kind: 'off' }
  | { kind: 'accept' }
  | { kind: 'send' }
  | { kind: 'raw' }
  | { kind: 'cancel' }
  | { kind: 'retry'; instruction?: string }
  | { kind: 'more' }
  | { kind: 'status' }
  | { kind: 'decisions' }
  | { kind: 'correct'; id: string; text: string }
  | { kind: 'undo' }
  | { kind: 'show'; target: 'draft' | 'original' | 'previous' }
  | { kind: 'diff'; baseline: 'original' | 'previous' }
  | { kind: 'sources' }
  | { kind: 'model'; model: string }
  | { kind: 'help' }
  | { kind: 'error'; message: string }

/** The `/optimize help` body. */
const HELP_TEXT = [
  '프롬프트 옵티마이저 명령:',
  '/optimize [text] — 입력한 텍스트(없으면 현재 입력창 초안)로 개선 시작',
  '/optimize on | off — 자동 가로채기 켜기 | 끄기',
  '/optimize accept — 개선안을 입력창으로 가져오기',
  '/optimize send — 개선안을 지금 보내기',
  '/optimize raw — 원문을 그대로 보내기',
  '/optimize retry [instruction] — 보완 내용으로 다시 다듬기',
  '/optimize more — 미해결 질문이나 반영할 정정이 남은 이번 작업에 5회 더 허용',
  '/optimize undo — 직전 성공 라운드로 되돌리기. 실패 뒤에도 마지막 성공의 이전 성공으로 돌아가며, 사용량과 라운드 한도는 유지됩니다',
  '/optimize show [draft|original|previous] — 현재 개선안·원문·직전 성공 라운드 전문 보기 (기본 draft)',
  '/optimize diff [original|previous] — 원문 또는 직전 성공 라운드 대비 변경 보기 (기본 original)',
  '/optimize cancel — 개선 작업 취소',
  '/optimize status — 설정과 진행 상황 보기',
  '/optimize decisions — 확정 결정과 출처 보기',
  '/optimize sources — 결정 출처와 읽은 저장소 근거 보기',
  '/optimize correct <id> <내용> — 결정 정정 후 /optimize retry로 반영',
  '/optimize model <id> — 옵티마이저 모델 변경',
  '/optimize -- <text> — 예약어로 시작하는 문장도 개선 시작',
].join('\n')

/**
 * Parses the argument string after `/optimize`.
 *
 * The first whitespace-delimited token, compared case-insensitively, selects a
 * reserved command. `retry` and `model` take the rest as their argument, and
 * `correct` takes an id plus the rest as its replacement text; every other
 * reserved command takes none: trailing text after it is a usage error rather
 * than silently dropped, and the error points at the `--` escape.
 * `model` without an argument, or an unknown shape, becomes an `error`. Any
 * non-reserved first token (or a `--` escape) makes the whole trimmed argument
 * the optimization text, and an empty argument starts from the current
 * composer draft.
 */
export function parseOptimizeArgs(args: string): ParsedCommand {
  const trimmed = args.trim()
  if (trimmed === '') return { kind: 'start' }
  // `--` releases the rest as literal text, so a prompt that begins with a
  // reserved word can still be optimized.
  if (trimmed === '--') return { kind: 'start' }
  if (trimmed.startsWith('-- ')) {
    const text = trimmed.slice(3).trim()
    return text === '' ? { kind: 'start' } : { kind: 'start', text }
  }

  const gap = trimmed.search(/\s/)
  const head = (gap === -1 ? trimmed : trimmed.slice(0, gap)).toLowerCase()
  const rest = gap === -1 ? '' : trimmed.slice(gap + 1).trim()

  switch (head) {
    case 'on':
      return rest === '' ? { kind: 'on' } : rejectExtraArgument(head)
    case 'off':
      return rest === '' ? { kind: 'off' } : rejectExtraArgument(head)
    case 'accept':
      return rest === '' ? { kind: 'accept' } : rejectExtraArgument(head)
    case 'send':
      return rest === '' ? { kind: 'send' } : rejectExtraArgument(head)
    case 'raw':
      return rest === '' ? { kind: 'raw' } : rejectExtraArgument(head)
    case 'cancel':
      return rest === '' ? { kind: 'cancel' } : rejectExtraArgument(head)
    case 'more':
      return rest === '' ? { kind: 'more' } : rejectExtraArgument(head)
    case 'status':
      return rest === '' ? { kind: 'status' } : rejectExtraArgument(head)
    case 'decisions':
      return rest === '' ? { kind: 'decisions' } : rejectExtraArgument(head)
    case 'undo':
      return rest === '' ? { kind: 'undo' } : rejectExtraArgument(head)
    case 'sources':
      return rest === '' ? { kind: 'sources' } : rejectExtraArgument(head)
    case 'show':
      return parseShowTarget(rest)
    case 'diff':
      return parseDiffBaseline(rest)
    case 'correct':
      return parseCorrection(rest)
    case 'help':
      return rest === '' ? { kind: 'help' } : rejectExtraArgument(head)
    case 'retry':
      return rest === '' ? { kind: 'retry' } : { kind: 'retry', instruction: rest }
    case 'model':
      return rest === '' ? { kind: 'error', message: '모델 이름이 필요합니다. 예: /optimize model haiku' } : { kind: 'model', model: rest }
    default:
      return { kind: 'start', text: trimmed }
  }
}

/**
 * The usage error for trailing text after an argument-less command. It names
 * the lowercased head and the escape example, and never repeats the rest of
 * the typed line back as if it were input.
 */
function rejectExtraArgument(head: string): ParsedCommand {
  return {
    kind: 'error',
    message: `/optimize ${head} 명령은 추가 인자를 받지 않습니다. 이 문장을 개선하려면 /optimize -- ${head} ... 처럼 입력하세요.`,
  }
}

/**
 * Parses `correct <id> <text>`. Both parts are required; an unknown id stays a
 * correction (answered as an error by the controller), never a new start.
 */
function parseCorrection(rest: string): ParsedCommand {
  const gap = rest.search(/\s/)
  if (rest === '' || gap === -1) {
    return {
      kind: 'error',
      message: '정정할 결정 id와 내용이 필요합니다. 예: /optimize correct d1 로컬에서만 처리',
    }
  }
  const id = rest.slice(0, gap).trim()
  const text = rest.slice(gap + 1).trim()
  if (id === '' || text === '') {
    return {
      kind: 'error',
      message: '정정할 결정 id와 내용이 필요합니다. 예: /optimize correct d1 로컬에서만 처리',
    }
  }
  return { kind: 'correct', id, text }
}

const SHOW_TARGETS = ['draft', 'original', 'previous'] as const
const DIFF_BASELINES = ['original', 'previous'] as const

/** The usage error for `show`; one optional known target, nothing else. */
const SHOW_USAGE = 'show 대상은 draft, original, previous 중 하나입니다. 예: /optimize show original'

/** The usage error for `diff`; one optional known baseline, nothing else. */
const DIFF_USAGE = 'diff 기준은 original 또는 previous 중 하나입니다. 예: /optimize diff previous'

/**
 * Parses `show [draft|original|previous]`. The target defaults to the current
 * draft; an unknown word or a second token is a usage error, never a start.
 */
function parseShowTarget(rest: string): ParsedCommand {
  if (rest === '') return { kind: 'show', target: 'draft' }
  if (rest.search(/\s/) !== -1) return { kind: 'error', message: SHOW_USAGE }
  const target = rest.toLowerCase()
  if ((SHOW_TARGETS as readonly string[]).includes(target)) {
    return { kind: 'show', target: target as (typeof SHOW_TARGETS)[number] }
  }
  return { kind: 'error', message: SHOW_USAGE }
}

/**
 * Parses `diff [original|previous]`. The baseline defaults to the original;
 * an unknown word or a second token is a usage error, never a start.
 */
function parseDiffBaseline(rest: string): ParsedCommand {
  if (rest === '') return { kind: 'diff', baseline: 'original' }
  if (rest.search(/\s/) !== -1) return { kind: 'error', message: DIFF_USAGE }
  const baseline = rest.toLowerCase()
  if ((DIFF_BASELINES as readonly string[]).includes(baseline)) {
    return { kind: 'diff', baseline: baseline as (typeof DIFF_BASELINES)[number] }
  }
  return { kind: 'error', message: DIFF_USAGE }
}

/** The status label for each refinement level; the config union is exhaustive. */
function describeRefinementLevel(level: RefinementLevel): string {
  switch (level) {
    case 'quick':
      return 'quick (빠른 정리)'
    case 'standard':
      return 'standard (일반 보완)'
    case 'deep':
      return 'deep (심층 구체화)'
  }
}

/**
 * The `/optimize status` body: the effective settings, the active run's stage
 * and rounds, this session's summed usage, the target model applied to the
 * last request actually sent, and the last classified composer submission's
 * verdict with its reason. Pure, so it is easy to test.
 *
 * `guidance` is the controller's stored last-applied snapshot; `status` reads
 * it directly and never calls the model getter or any other port. The same
 * holds for `submission`, the controller's stored last-submission diagnostic.
 */
export function formatStatus(
  config: OptimizerConfig,
  state: Readonly<RuntimeState>,
  guidance?: Readonly<GuidanceStatus> | null,
  submission?: Readonly<SubmissionStatus> | null,
): string {
  const lines: string[] = [
    `프롬프트 옵티마이저: ${config.enabled ? '켜짐' : '꺼짐'}`,
    `트리거: ${triggerLabel(config)} · UI: ${config.uiMode}`,
    `보완 수준: ${describeRefinementLevel(config.refinementLevel)}`,
    `옵티마이저 모델: ${config.model} · 최대 토큰: ${config.maxTokens} · 타임아웃: ${config.timeoutMs}ms · 최대 라운드: ${config.maxRounds}`,
    `모델별 지침: ${config.modelGuidance ? '켜짐' : '꺼짐(공통 지침만 사용)'}`,
    `마지막 최적화 대상: ${describeLastTarget(guidance)}`,
    `문맥: 최근 ${config.contextTurns}턴 · 최대 ${config.contextMaxChars}자`,
    config.rawPrefix !== ''
      ? `그대로 보내기: 맨 앞에 "${config.rawPrefix}" 입력(ctrl+u로 해제)`
      : '그대로 보내기: 꺼짐',
    `붙여넣기 그대로 보내기: ${config.pasteBypass ? '켬 (붙여넣기·외부 앱 입력만으로 채운 프롬프트는 다듬지 않음)' : '끔'}`,
    formatSubmissionStatus(submission),
  ]
  if (state.rawMode !== null) {
    lines.push('옵티마이저 끔 모드: 켜짐 (다음 제출은 그대로 전송)')
  }
  if (config.systemPromptFile !== '') lines.push(`시스템 프롬프트 파일: ${config.systemPromptFile}`)

  const workflow = state.workflow
  if (workflow === null) {
    lines.push('진행 중인 개선 작업: 없음')
  } else {
    lines.push(`진행 중인 개선 작업: ${workflow.id} · 단계 ${workflow.phase} · ${workflow.rounds}/${workflowRoundLimit(workflow, config.maxRounds)}회`)
    if (workflow.lastError !== undefined) lines.push(`마지막 오류: ${workflow.lastError}`)
    if (workflow.budgetError !== undefined) {
      const ids = workflow.budgetError.decisionIds.length === 0
        ? '없음'
        : workflow.budgetError.decisionIds.join(', ')
      lines.push(
        `마지막 요청 한도 초과: 필요 ${workflow.budgetError.requiredChars}자 / 한도 ${workflow.budgetError.limitChars}자 · 보호된 결정 ${ids}`,
      )
    }
  }

  const usage = state.usage
  lines.push(
    `이 세션 사용량: ${usage.calls}회 · 입력 ${usage.input} · 출력 ${usage.output} · 캐시 읽기 ${usage.cacheRead} · 캐시 쓰기 ${usage.cacheWrite}`,
  )
  return lines.join('\n')
}

/**
 * The value half of the `트리거` status line, per mode. The smart wording names
 * what the mode actually changed: exact approval replies pass through.
 */
function triggerLabel(config: OptimizerConfig): string {
  if (config.triggerMode === 'always') return '항상'
  if (config.triggerMode === 'smart') return 'smart (명확한 승인·이어가기 통과)'
  return `접두어 "${config.triggerPrefix}"`
}

/**
 * The value half of the `마지막 최적화 대상` line. `null` (nothing sent yet, or
 * a session reset) reads as not detected; a stored snapshot distinguishes a
 * usable raw id from a deliberate skip (`disabled`) and a failure (`timeout`,
 * `error`, …). It never reads the current model: this is the last request's
 * applied value, not a live lookup.
 */
function describeLastTarget(guidance: Readonly<GuidanceStatus> | null | undefined): string {
  if (guidance === null || guidance === undefined) return '아직 감지하지 않음'
  const { target } = guidance
  // A blank raw carries no id (reason `empty`), so it reads as unconfirmed.
  if (target.raw !== null && target.raw.trim() !== '') {
    const applied = target.profile === 'common' ? `common (${target.reason})` : target.profile
    return `${displayRaw(target.raw)} · 적용: ${applied}`
  }
  if (target.reason === 'disabled') return '감지 생략 · 적용: common (disabled)'
  return `미확인 · 적용: common (${target.reason})`
}

/**
 * Renders a stored raw model string for one line: line breaks and other control
 * characters become spaces, and a value over 100 chars is cut with an ellipsis.
 * The stored value itself is never changed.
 */
function displayRaw(raw: string): string {
  const flat = raw.replace(/[\u0000-\u001f\u007f-\u009f]/g, ' ')
  return flat.length > 100 ? `${flat.slice(0, 100)}…` : flat
}

/**
 * Registers the single `command.run` hook for `/optimize`.
 *
 * Only this event is registered, and only under the `{ command: 'optimize' }`
 * matcher: `command.register` and the other events belong to task L, and a
 * bare second registration of the same event would fail the loader.
 */
export function registerCommands(on: On, deps: CommandDeps): void {
  on('command.run', { command: OPTIMIZE_COMMAND.name }, async ($, e) => {
    // A send's `$.prompt.submit` is refused while this hook still holds the
    // turn ("submit from a later event"), so it is deferred through this
    // `$.clock.after` callback, which runs once the hook has returned. `$` is
    // used at its call site here (the loader refuses a passed-around `$`).
    const schedule = (fn: () => void): void => {
      $.clock.after(0, fn)
    }
    const outcome = await runCommand(deps, portsOf($), uiPortsOf($), e.args, schedule)
    if (outcome.persist === undefined) return { text: outcome.text }

    // Mirror the in-memory change into persistent settings, best effort. The
    // row key is a literal per branch (the loader reads it here); this plugin's
    // own `config.set` hook never sees the call, so the override stands.
    const { kind, value } = outcome.persist
    try {
      const result =
        kind === 'enabled'
          ? await $.config.set({ key: 'prompt-optimizer.enabled', value })
          : await $.config.set({ key: 'prompt-optimizer.model', value })
      if (typeof result.deny === 'string') {
        return { text: `${outcome.text}\n이번 세션에만 적용됨(${result.deny})` }
      }
      return { text: `${outcome.text}\n설정에 저장했습니다.` }
    } catch (cause) {
      return { text: `${outcome.text}\n이번 세션에만 적용됨(${describeError(cause)})` }
    }
  })
}

/**
 * Keeps `$` at the hook site: builds the {@link EnginePorts} closures the
 * controller and helpers take, so no `$` crosses an import.
 */
function portsOf($: EngineInterface): EnginePorts {
  return {
    session: {
      // The controller only calls `messages()` with no argument; the cast keeps
      // the overloaded call type without reading the method as a value.
      messages: (() => $.session.messages()) as unknown as EnginePorts['session']['messages'],
      cwd: () => $.session.cwd(),
      root: () => $.session.root(),
      repo: () => $.session.repo(),
      model: () => $.session.model(),
      version: () => $.session.version(),
    },
    clock: {
      sleep: (ms, options) => $.clock.sleep(ms, options),
      every: (ms, fn) => $.clock.every(ms, fn),
    },
    fs: {
      stat: (path, options) => $.fs.stat(path, options),
      read: ((path: string) => $.fs.read(path)) as unknown as EnginePorts['fs']['read'],
      list: path => $.fs.list(path),
    },
    // The loader wants a literal env name; `HOME` is the only one read.
    env: { get: () => $.env.get('HOME') },
    model: { complete: (request, options) => $.model.complete(request, options) },
    prompt: {
      read: () => $.prompt.read(),
      fill: args => $.prompt.fill(args),
      submit: args => $.prompt.submit(args),
    },
    ui: {
      close: args => $.ui.close(args),
      ask: (question, options) => $.ui.ask(question, options),
      log: (text, options) => $.ui.log(text, options),
    },
  }
}

/**
 * Keeps `$` at the hook site: the UI boundary `chooseUi` receives, so the pane
 * is opened inside the command's own user-gesture dispatch.
 */
function uiPortsOf($: EngineInterface): UiPorts {
  return {
    open: args => $.ui.open(args),
    close: id => $.ui.close({ id }),
    invalidate: () => $.ui.invalidate('ui.render'),
    status: text => $.ui.status(text),
    log: text => $.ui.log(text),
    toast: text => $.ui.toast(text),
  }
}

/** Runs one parsed intent and returns its outcome. */
async function runCommand(
  deps: CommandDeps,
  ports: EnginePorts,
  ui: UiPorts,
  args: string,
  schedule: (fn: () => void) => void,
): Promise<CommandOutcome> {
  const parsed = parseOptimizeArgs(args)
  try {
    return await dispatch(deps, ports, ui, parsed, schedule)
  } catch (error) {
    // A failing controller method (or a refused UI choice) becomes one line,
    // never an exception escaping the command hook.
    return { text: `오류: ${describeError(error)}` }
  }
}

/** Executes one parsed intent. */
async function dispatch(
  deps: CommandDeps,
  ports: EnginePorts,
  ui: UiPorts,
  command: ParsedCommand,
  schedule: (fn: () => void) => void,
): Promise<CommandOutcome> {
  switch (command.kind) {
    case 'on':
      return settingOutcome(
        deps.settings,
        'enabled',
        true,
        '자동 가로채기를 켰습니다.',
        '자동 가로채기를 켜지 못했습니다',
        { kind: 'enabled', value: true },
      )
    case 'off':
      return settingOutcome(
        deps.settings,
        'enabled',
        false,
        '자동 가로채기를 껐습니다.',
        '자동 가로채기를 끄지 못했습니다',
        { kind: 'enabled', value: false },
      )
    case 'model':
      return settingOutcome(
        deps.settings,
        'model',
        command.model,
        `옵티마이저 모델을 "${command.model}"로 설정했습니다.`,
        '모델을 바꾸지 못했습니다',
        { kind: 'model', value: command.model },
      )
    case 'status':
      return {
        text: formatStatus(
          deps.settings.get(),
          deps.controller.getState(),
          deps.controller.getGuidanceStatus?.() ?? null,
          deps.controller.getSubmissionStatus?.() ?? null,
        ),
      }
    case 'decisions': {
      const workflow = deps.controller.getState().workflow
      return { text: workflow === null ? NO_WORKFLOW : formatDecisions(workflow) }
    }
    case 'sources': {
      const workflow = deps.controller.getState().workflow
      return { text: workflow === null ? NO_WORKFLOW : formatSources(workflow) }
    }
    case 'show': {
      const workflow = deps.controller.getState().workflow
      if (workflow === null) return { text: NO_WORKFLOW }
      return showOutcome(workflow, command.target)
    }
    case 'diff': {
      const workflow = deps.controller.getState().workflow
      if (workflow === null) return { text: NO_WORKFLOW }
      return diffOutcome(workflow, command.baseline)
    }
    case 'undo': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      const undo = deps.controller.undo
      if (undo === undefined) return { text: '되돌리기를 지원하지 않는 호스트입니다.' }
      const result = undo.call(deps.controller)
      return { text: result.ok ? UNDO_NOTICE : result.reason }
    }
    case 'correct': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      const correct = deps.controller.correctDecision
      if (correct === undefined) return { text: '결정 정정을 지원하지 않는 호스트입니다.' }
      const result = correct.call(deps.controller, command.id, command.text)
      if (!result.ok) return { text: result.reason }
      // Match the controller's notice: only a round below the limit can apply
      // the correction directly.
      return {
        text: canStartRound(deps.controller.getState(), deps.settings.get().maxRounds)
          ? CORRECTION_NOTICE
          : CORRECTION_LIMIT_NOTICE,
      }
    }
    case 'help':
      return { text: HELP_TEXT }
    case 'error':
      return { text: `사용법 오류: ${command.message}` }

    case 'start': {
      const choice = await deps.chooseUi(ui)
      return actionOutcome(
        await deps.controller.startExplicit(ports, command.text, choice),
        command.text === undefined
          ? '현재 입력창 초안으로 개선을 시작합니다.'
          : '입력한 텍스트로 개선을 시작합니다.',
      )
    }

    case 'accept': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return actionOutcome(
        await deps.controller.accept(ports),
        '개선안을 입력창으로 가져왔습니다. 내용을 확인하고 Enter를 누르세요.',
      )
    }
    case 'send': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return scheduleSend(deps, ports, ui, 'draft', schedule)
    }
    case 'raw': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return scheduleSend(deps, ports, ui, 'original', schedule)
    }
    case 'cancel': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return actionOutcome(await deps.controller.cancel(ports), '개선 작업을 취소했습니다.')
    }
    case 'more': {
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return actionOutcome(
        await deps.controller.extendRounds(ports),
        '이번 개선 작업에 5회를 추가로 허용했습니다.',
      )
    }
    case 'retry':
      if (!hasWorkflow(deps)) return { text: NO_WORKFLOW }
      return retryOutcome(deps, ports, ui, command.instruction, schedule)
  }
}

/** A friendly line when a command needs a run and none is active. */
const NO_WORKFLOW = '진행 중인 개선 작업이 없습니다. `/optimize <텍스트>`로 새로 시작하세요.'

/** The headings `show` prints above each stored text. */
const SHOW_LABELS = {
  draft: '현재 개선안:',
  original: '사용자 원문:',
  previous: '직전 성공 라운드 개선안:',
} as const

/**
 * Resolves a `show` target to a stored text, whole. `previous` selects the
 * same preceding retained success undo would restore; a first success or an
 * evicted predecessor has nothing to show. Everything is read from the
 * workflow state — never from the composer draft.
 */
function showOutcome(
  workflow: Readonly<Workflow>,
  target: 'draft' | 'original' | 'previous',
): CommandOutcome {
  if (target === 'original') return { text: formatShow(SHOW_LABELS.original, workflow.original) }
  if (target === 'draft') {
    if (workflow.draft === '') return { text: '아직 생성된 개선안이 없습니다.' }
    return { text: formatShow(SHOW_LABELS.draft, workflow.draft) }
  }
  const plan = undoTarget(workflow, workflow.currentRevisionId)
  if (plan === null) return { text: NO_PREVIOUS_NOTICE }
  return { text: formatShow(SHOW_LABELS.previous, plan.target.draft) }
}

/**
 * Resolves a `diff` baseline and compares it with the current draft. Both
 * sides are stored texts: the baseline is the original or the same preceding
 * snapshot `show previous` uses, never uncommitted composer content.
 */
function diffOutcome(
  workflow: Readonly<Workflow>,
  baseline: 'original' | 'previous',
): CommandOutcome {
  if (workflow.draft === '') return { text: '비교할 개선안이 없습니다.' }
  if (baseline === 'original') {
    return { text: formatDraftDiff(workflow.original, workflow.draft, 'original') }
  }
  const plan = undoTarget(workflow, workflow.currentRevisionId)
  if (plan === null) return { text: NO_PREVIOUS_NOTICE }
  return { text: formatDraftDiff(plan.target.draft, workflow.draft, 'previous') }
}

/** Whether an active workflow exists to act on. */
function hasWorkflow(deps: CommandDeps): boolean {
  return deps.controller.getState().workflow !== null
}

/**
 * The command's answer to one controller action: the success line when it
 * succeeded, or the controller's own refusal reason when it did not. Never a
 * blanket success over a refusal (e.g. `/optimize cancel` mid-transfer).
 */
function actionOutcome(result: ActionResult, success: string): CommandOutcome {
  return { text: result.ok ? success : result.reason }
}

/**
 * Answers a `send`/`raw` intent, deferring the controller call to `schedule`.
 *
 * `controller.send` ends in `$.prompt.submit`, which the host refuses while a
 * `command.run` hook still owns the turn ("submit from a later event,
 * turn.complete"). The synchronous pre-check reports the refusals the
 * controller would answer with anyway; an accepted call is handed to
 * `schedule`, which runs it once the hook has returned and released the turn.
 * The active run's id is captured now and passed back, so the deferred call
 * refuses a different run that replaced it before it ran.
 */
function scheduleSend(
  deps: CommandDeps,
  ports: EnginePorts,
  ui: UiPorts,
  source: 'draft' | 'original',
  schedule: (fn: () => void) => void,
): CommandOutcome {
  const state = deps.controller.getState()
  const blocker = sendBlocker(state, source)
  if (blocker !== null) return { text: blocker }
  const workflowId = state.workflow?.id

  schedule(() => {
    const sending =
      source === 'draft'
        ? deps.controller.sendDraft(ports, workflowId)
        : deps.controller.sendOriginal(ports, workflowId)
    void sending
      .then(result => {
        // The controller notifies every failure except the in-flight refusal,
        // which it returns silently; toast only that one, never twice.
        if (!result.ok && result.reason === IN_FLIGHT_REASON) ui.toast(result.reason)
      })
      .catch(error => ui.toast(`전송에 실패했습니다: ${describeError(error)}`))
      .catch(() => {
        // A throwing toast sink must not itself become an unhandled rejection,
        // the same double catch `controller`'s `scheduleTask` uses.
      })
  })
  return { text: source === 'draft' ? '개선안 전송을 예약했습니다.' : '원문 전송을 예약했습니다.' }
}

/**
 * Answers a `retry` intent. A round runs for as long as the model takes, so it
 * is deferred to `schedule` and the answer comes back at once instead of after
 * the round it announces. A refusal the controller would give is reported
 * here; at the limit the controller is still called, because it opens the
 * approval dialog and makes no model call.
 */
async function retryOutcome(
  deps: CommandDeps,
  ports: EnginePorts,
  ui: UiPorts,
  instruction: string | undefined,
  schedule: (fn: () => void) => void,
): Promise<CommandOutcome> {
  const state = deps.controller.getState()
  const workflow = state.workflow
  if (workflow === null) return { text: NO_WORKFLOW }
  if (workflow.phase !== 'reviewing' && workflow.phase !== 'failed') return { text: IN_FLIGHT_REASON }
  if (!canStartRound(state, deps.settings.get().maxRounds)) {
    await deps.controller.retry(ports, instruction)
    return { text: `${LIMIT_NOTICE}. ${extensionGuide(workflow)}` }
  }

  const { id } = workflow
  schedule(() => {
    // A run that replaced this one before the callback must not be retried.
    if (deps.controller.getState().workflow?.id !== id) return
    void deps.controller.retry(ports, instruction)
      .catch(error => ui.toast(`다시 다듬지 못했습니다: ${describeError(error)}`))
      .catch(() => {
        // A throwing toast sink must not itself become an unhandled rejection.
      })
  })
  return {
    text: instruction === undefined ? '같은 요청으로 다시 다듬습니다.' : '보완 내용으로 다시 다듬습니다.',
  }
}

/**
 * Why a `send`/`raw` cannot proceed now, or `null` when it can. Pure and
 * synchronous, so the command can refuse before scheduling; the guards mirror
 * the controller's own `send`.
 */
function sendBlocker(state: Readonly<RuntimeState>, source: 'draft' | 'original'): string | null {
  const workflow = state.workflow
  if (workflow === null) return NO_WORKFLOW
  if (workflow.phase !== 'reviewing' && workflow.phase !== 'failed') return IN_FLIGHT_REASON
  const text = source === 'draft' ? workflow.draft : workflow.original
  if (text === '') return source === 'draft' ? '전송할 개선안이 없습니다.' : '전송할 원문이 없습니다.'
  return null
}

/**
 * Applies one settings write and reports success or the returned error. A
 * success also carries the row to persist, for the hook to mirror.
 */
async function settingOutcome(
  settings: SettingsPort,
  key: ConfigKey,
  value: unknown,
  success: string,
  failure: string,
  persist: PersistRequest,
): Promise<CommandOutcome> {
  const result = await settings.set(key, value)
  return result.ok ? { text: success, persist } : { text: `${failure}: ${result.error}` }
}

/** A thrown value's message, for a one-line error. */
function describeError(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}
