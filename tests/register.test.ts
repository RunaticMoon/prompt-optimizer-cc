import type {
  ModelCompleteRequest,
  ModelUsage,
  PromptBox,
  PromptEditInput,
  PromptFillInput,
  PromptSubmitInput,
} from 'claude-code'
import type { Engine } from 'claude-code/testing'
import { describe, expect, mock, test, type Plugin } from 'claude-code/testing'

const USAGE: ModelUsage = {
  input_tokens: 12,
  output_tokens: 6,
  cache_read_input_tokens: 0,
  cache_creation_input_tokens: 0,
}

const DRAFT = '개선된 요청'

/** The fixed JSON contract the optimizer's one completion returns. */
function answered(draft: string): { isAnswered: true; text: string; usage: ModelUsage } {
  return {
    isAnswered: true,
    text: JSON.stringify({ draft, message: '다듬었습니다', question: null }),
    usage: USAGE,
  }
}

const COMMAND_RUN = {
  command: 'optimize',
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 80 },
}

const SESSION_START = {
  cwd: '/tmp/prompt-optimizer-register',
  surface: 'terminal' as const,
  isInteractive: true,
}

/** The `command.run` envelope a foreign plugin's fill trigger carries. */
const FOREIGN_RUN = {
  command: 'foreign-fill',
  args: '',
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 80 },
}

/** A `config.set` input: the test `$` wants the pinned fields the real menu fills. */
function configChange(key: string, value: string) {
  return {
    key,
    value,
    previous: value,
    provider: { plugin: 'prompt-optimizer', tier: 'user' as const },
    origin: { kind: 'plugin' as const, name: 'register-test' },
  }
}

const FOREIGN_FILL_TEXT = '외부 플러그인 텍스트'

/**
 * A second plugin whose command makes a `prompt.fill` of its own, so the
 * optimizer's `prompt.fill` hook sees a foreign origin. Self-contained, as an
 * inline plugin must be.
 */
const FOREIGN_FILL: Plugin = {
  name: 'foreign-fill-plugin',
  register(on) {
    on('command.run', { command: 'foreign-fill' }, async ($, _e) => {
      // Inline, as an inline plugin's module closes over nothing of the test.
      const r = await $.prompt.fill({ text: '외부 플러그인 텍스트', mode: 'replace' })
      return { text: r.isFilled ? 'foreign landed' : 'foreign refused' }
    })
  },
}

/** The fragment a foreign `append` fill adds to the box. */
const FOREIGN_APPEND_FRAGMENT = '외부 조각'

/**
 * A foreign plugin that fills in `append` mode: its input's `text` is only the
 * fragment, while the box keeps what was already there.
 */
const FOREIGN_APPEND: Plugin = {
  name: 'foreign-append-plugin',
  register(on) {
    on('command.run', { command: 'foreign-append' }, async ($, _e) => {
      const r = await $.prompt.fill({ text: '외부 조각', mode: 'append' })
      return { text: r.isFilled ? 'foreign appended' : 'foreign append refused' }
    })
  },
}

/** The `command.run` envelope the append fill trigger carries. */
const FOREIGN_APPEND_RUN = {
  command: 'foreign-append',
  args: '',
  origin: { kind: 'composer' } as const,
  presentation: { isFullscreen: false, columns: 80 },
}

/**
 * The engine's typed `prompt.edit` before a person's Enter: a key press that
 * leaves the draft where it is. Without it the plugin never saw the draft, and
 * an unobserved draft reads as pasted and passes straight through (PSTB-2735
 * §7). The test must have registered a bottom `prompt.edit` hook first.
 */
async function typedEdit($: Engine, draft: string): Promise<void> {
  await ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit({
    origin: { kind: 'composer' },
    key: { key: 'a' },
    text: draft,
    cursor: draft.length,
    start: draft.length,
    end: draft.length,
    inputText: '',
  })
}

describe('register — the wired module', () => {
  test(
    'intercepts, runs one completion, restores and bypasses, and leaves foreign input alone',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const clock = mock.clock(on)

      // Stubs for the engine nouns the module reaches. Each sits beneath the
      // loaded plugin's own hooks, so a call proves the plugin dispatched it.
      const modelCalls: ModelCompleteRequest[] = []
      const fills: PromptFillInput[] = []
      const submits: PromptSubmitInput[] = []
      const configSets: Array<[string, unknown]> = []
      let forks = 0

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('config.set', (_$, e) => {
        configSets.push([e.key, e.value])
        return { value: e.value }
      })
      on('model.complete', (_$, e) => {
        modelCalls.push(e)
        return { value: answered(DRAFT) }
      })
      on('model.fork', () => {
        forks += 1
        return { deny: 'fork is never used' }
      })
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.fill', (_$, e) => {
        fills.push(e)
        return { isFilled: true }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)

      // 1. An eligible composer submission is dropped before any lower hook.
      await typedEdit($, '로그인 버그 고쳐줘')
      const dropped = await $.prompt.submit({
        text: '로그인 버그 고쳐줘',
        origin: { kind: 'composer' },
        wait: false,
      })
      expect(dropped).toEqual({ drop: '프롬프트를 다듬는 중입니다.' })
      expect(submits).toHaveLength(0)
      expect(modelCalls).toHaveLength(0)

      // 2. The scheduled round makes exactly one completion, on `sonnet`.
      await clock.advance(1)
      expect(modelCalls).toHaveLength(1)
      expect(modelCalls[0]?.model).toBe('sonnet')
      expect(submits).toHaveLength(0)

      // 3. `/optimize accept` fills the draft; resubmitting it bypasses once.
      const accepted = await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(accepted.text).toBe('개선안을 입력창으로 가져왔습니다. 내용을 확인하고 Enter를 누르세요.')
      expect(fills).toHaveLength(1)
      expect(fills[0]?.text).toBe(DRAFT)

      const bypassed = await $.prompt.submit({
        text: DRAFT,
        origin: { kind: 'composer' },
        wait: false,
      })
      expect(bypassed).toEqual({ text: DRAFT })
      expect(submits).toHaveLength(1)
      expect(submits[0]?.text).toBe(DRAFT)
      expect(modelCalls).toHaveLength(1)

      // 4. A plugin's own submission is never intercepted.
      await $.prompt.submit({
        text: '다른 플러그인 제출',
        origin: { kind: 'plugin', name: 'other-plugin' },
        wait: false,
      })
      expect(submits).toHaveLength(2)
      expect(submits[1]?.text).toBe('다른 플러그인 제출')
      expect(modelCalls).toHaveLength(1)

      // 5. `/optimize off` turns interception off and mirrors the row into
      //    persistent settings.
      const off = await $.command.run({ ...COMMAND_RUN, args: 'off' })
      expect(off.text).toBe('자동 가로채기를 껐습니다.\n설정에 저장했습니다.')
      expect(configSets).toEqual([['prompt-optimizer.enabled', false]])
      await $.prompt.submit({ text: '그대로 보내기', origin: { kind: 'composer' }, wait: false })
      expect(submits).toHaveLength(3)
      expect(submits[2]?.text).toBe('그대로 보내기')
      expect(modelCalls).toHaveLength(1)

      // 6. The fork path is never used.
      expect(forks).toBe(0)
    },
  )

  // The optimizer-off mode through the loaded plugin: typing the raw prefix at
  // the very start consumes those keys, arms the mode and repaints the hint.
  // The mode then survives ordinary edits, passes the next submission through
  // unchanged and clears itself; ctrl+u consumes the edit without deleting the
  // text; a landed fill clears the mode too. `ui.invalidate` is recorded at the
  // bottom, so each state flip is observable.
  test(
    'prompt.edit arms the optimizer-off mode; submit passes once; ctrl+u and fill clear it',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const invalidations: string[] = []
      const submits: PromptSubmitInput[] = []
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('ui.invalidate', (_$, e) => {
        invalidations.push(e.event)
        return { value: undefined }
      })
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.fill', (_$, e) => {
        box = e.mode === 'append' ? box + e.text : e.text
        return { isFilled: true, text: box }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)

      const edit = (input: PromptEditInput): Promise<PromptBox> =>
        ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit(input)
      // One key at the end of the box, as the core applies it when the chain
      // does not consume the edit.
      const type = async (key: string, inputText: string): Promise<PromptBox> => {
        const r = await edit({
          origin: { kind: 'composer' },
          key: { key },
          text: box,
          cursor: box.length,
          start: box.length,
          end: box.length,
          inputText,
        })
        box = r.text
        return r
      }

      // `>` `>` ` ` arms the mode: the third edit carries the whole marker and
      // is consumed, so the box it returns holds the rest (empty).
      await type('>', '>')
      await type('>', '>')
      const armed = await type(' ', ' ')
      expect(armed).toEqual({ text: '', cursor: 0 })
      expect(box).toBe('')
      expect(invalidations).toEqual(['ui.render'])

      // While armed, an ordinary edit is the person's own writing: it passes,
      // and the mode's remembered draft follows it with no extra repaint.
      const typed = await type('그', '그대로 보낼 내용')
      expect(typed.text).toBe('그대로 보낼 내용')
      expect(invalidations).toEqual(['ui.render'])

      // The submission is passed straight through and clears the one-shot mode.
      const passed = await $.prompt.submit({ text: box, origin: { kind: 'composer' }, wait: false })
      expect(passed).toEqual({ text: '그대로 보낼 내용' })
      expect(submits.map(s => s.text)).toEqual(['그대로 보낼 내용'])
      expect(invalidations).toEqual(['ui.render', 'ui.render'])

      // Re-arm, write, then ctrl+u: the edit is consumed and only the mode goes
      // off; the box keeps every character (a passed-through ctrl+u would have
      // cut `start`..`end`).
      box = ''
      await type('>', '>')
      await type('>', '>')
      await type(' ', ' ')
      await type('남', '남겨 둘 글')
      expect(box).toBe('남겨 둘 글')
      const released = await edit({
        origin: { kind: 'composer' },
        key: { key: 'u', ctrl: true },
        text: box,
        cursor: 3,
        start: 0,
        end: 3,
        inputText: '',
      })
      expect(released).toEqual({ text: '남겨 둘 글', cursor: 3 })
      expect(box).toBe('남겨 둘 글')
      expect(invalidations).toHaveLength(4)

      // Re-arm, then a landed fill (of any origin) clears the mode.
      box = ''
      await type('>', '>')
      await type('>', '>')
      await type(' ', ' ')
      const filled = await $.prompt.fill({
        text: '붙여넣은 내용',
        mode: 'replace',
        origin: { kind: 'plugin', name: 'register-test' },
      })
      expect(filled.isFilled).toBe(true)
      expect(box).toBe('붙여넣은 내용')
      expect(invalidations).toHaveLength(6)

      // With the mode cleared a bare submission is intercepted as usual.
      const afterFill = await $.prompt.submit({ text: box, origin: { kind: 'composer' }, wait: false })
      expect(afterFill).toEqual({ drop: '프롬프트를 다듬는 중입니다.' })
    },
  )

  // RAW-677D Q regression: a bypass permit issued by "put the draft in the
  // prompt box" must follow the box when the optimizer-off mode consumes an
  // edit. The consumed path used to skip `controller.onPromptEdit`, so a permit
  // issued over `hello` kept the pre-arm `>>hello` and the next Enter
  // re-optimized instead of passing.
  test(
    'prompt.edit: a consumed edit keeps the restored-draft bypass in step',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const clock = mock.clock(on)
      const submits: PromptSubmitInput[] = []
      let box = 'hello'

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered('hello') }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.fill', (_$, e) => {
        box = e.mode === 'append' ? box + e.text : e.text
        return { isFilled: true, text: box }
      })
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)

      // A run, then accept: the restored draft `hello` gets a bypass permit.
      await typedEdit($, '원문 요청')
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      const accepted = await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(accepted.text).toContain('입력창으로 가져왔습니다')
      expect(box).toBe('hello')

      const edit = (input: PromptEditInput): Promise<PromptBox> =>
        ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit(input)
      // Type at the start of the box, so the marker lands at column 0.
      const typeAt = async (key: string, inputText: string, cursor: number): Promise<PromptBox> => {
        const r = await edit({
          origin: { kind: 'composer' },
          key: { key },
          text: box,
          cursor,
          start: cursor,
          end: cursor,
          inputText,
        })
        box = r.text
        return r
      }

      // `>` `>` ` ` at the start arms and consumes the third edit, stripping
      // the marker: the box becomes `hello` again.
      await typeAt('>', '>', 0)
      await typeAt('>', '>', 1)
      const armed = await typeAt(' ', ' ', 2)
      expect(armed).toEqual({ text: 'hello', cursor: 0 })
      expect(box).toBe('hello')

      // ctrl+u releases, consuming the edit and keeping the box.
      const released = await edit({
        origin: { kind: 'composer' },
        key: { key: 'u', ctrl: true },
        text: box,
        cursor: 0,
        start: 0,
        end: 0,
        inputText: '',
      })
      expect(released).toEqual({ text: 'hello', cursor: 0 })
      box = released.text

      // The restored draft still bypasses interception exactly once.
      const passed = await $.prompt.submit({ text: box, origin: { kind: 'composer' }, wait: false })
      expect(passed).toEqual({ text: 'hello' })
      expect(submits.map(s => s.text)).toEqual(['hello'])
    },
  )

  test('config.set: the row takes the clamped value the chain resolved to', { options: {} }, async ($, on) => {
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    // Beneath the plugin, a hook clamps the requested value.
    on('config.set', () => ({ value: 'clamped-model' }))

    await $.session.start(SESSION_START)
    const set = await $.config.set(configChange('prompt-optimizer.model', 'sonnet'))
    expect(set).toEqual({ value: 'clamped-model' })

    const status = await $.command.run({ ...COMMAND_RUN, args: 'status' })
    expect(status.text).toContain('모델: clamped-model')
  })

  test('config.set: a denied row change leaves the effective value alone', { options: {} }, async ($, on) => {
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('config.set', () => ({ deny: 'locked by policy' }))

    await $.session.start(SESSION_START)
    const set = await $.config.set(configChange('prompt-optimizer.model', 'haiku'))
    expect(set).toEqual({ deny: 'locked by policy' })

    const status = await $.command.run({ ...COMMAND_RUN, args: 'status' })
    expect(status.text).toContain('모델: sonnet')
    expect(status.text).not.toContain('haiku')
  })

  test('config.set: an invalid row value keeps the old value and toasts', { options: {} }, async ($, on) => {
    const toasts: string[] = []
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    // Beneath the plugin, the row is written with an out-of-range value.
    on('config.set', (_$, e) => ({ value: e.value }))
    on('ui.toast', (_$, e) => {
      toasts.push(e.text)
      return { value: undefined }
    })

    await $.session.start(SESSION_START)
    const set = await $.config.set(configChange('prompt-optimizer.maxTokens', '99999'))
    expect(set).toEqual({ value: '99999' })
    expect(toasts).toEqual([
      'prompt-optimizer: maxTokens 값이 올바르지 않아 이전 값을 유지합니다: "maxTokens" must be between 128 and 32000; using default 16000',
    ])

    // The stored value was refused, so the effective setting is unchanged.
    const status = await $.command.run({ ...COMMAND_RUN, args: 'status' })
    expect(status.text).toContain('최대 토큰: 16000')
  })

  test(
    'config.set: refinementLevel defaults to deep, takes quick, and keeps it on invalid input',
    { options: {} },
    async ($, on) => {
      const toasts: string[] = []
      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('config.set', (_$, e) => ({ value: e.value }))
      on('ui.toast', (_$, e) => {
        toasts.push(e.text)
        return { value: undefined }
      })

      await $.session.start(SESSION_START)
      // The older options object omits refinementLevel; the loader resolves deep.
      const initial = await $.command.run({ ...COMMAND_RUN, args: 'status' })
      expect(initial.text).toContain('보완 수준: deep (심층 구체화)')

      const set = await $.config.set(configChange('prompt-optimizer.refinementLevel', 'quick'))
      expect(set).toEqual({ value: 'quick' })
      const quick = await $.command.run({ ...COMMAND_RUN, args: 'status' })
      expect(quick.text).toContain('보완 수준: quick (빠른 정리)')

      const invalid = await $.config.set(configChange('prompt-optimizer.refinementLevel', 'turbo'))
      expect(invalid).toEqual({ value: 'turbo' })
      expect(toasts).toEqual([
        'prompt-optimizer: refinementLevel 값이 올바르지 않아 이전 값을 유지합니다: "refinementLevel" must be "quick", "standard" or "deep"; using default "deep"',
      ])
      const kept = await $.command.run({ ...COMMAND_RUN, args: 'status' })
      expect(kept.text).toContain('보완 수준: quick (빠른 정리)')
    },
  )

  test(
    'prompt.fill: a refused foreign fill leaves the restored draft bypassing',
    { options: { uiMode: 'composer' }, plugins: [FOREIGN_FILL] },
    async ($, on) => {
      const clock = mock.clock(on)
      const submits: PromptSubmitInput[] = []
      let refuseForeign = false

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
      on('prompt.fill', (_$, e) => {
        if (
          refuseForeign &&
          e.origin.kind === 'plugin' &&
          e.origin.name === FOREIGN_FILL.name
        ) {
          return { isFilled: false }
        }
        return { isFilled: true }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)
      await typedEdit($, '원문 요청')
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      const accepted = await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(accepted.text).toContain('입력창으로 가져왔습니다')

      refuseForeign = true
      const foreign = await $.command.run(FOREIGN_RUN)
      expect(foreign.text).toBe('foreign refused')

      // The box never took the foreign text, so the restored draft still
      // bypasses interception exactly once.
      const passed = await $.prompt.submit({ text: DRAFT, origin: { kind: 'composer' }, wait: false })
      expect(passed).toEqual({ text: DRAFT })
      expect(submits.map(s => s.text)).toEqual([DRAFT])
    },
  )

  test(
    'prompt.fill: a landed foreign fill moves the bypass onto its text',
    { options: { uiMode: 'composer' }, plugins: [FOREIGN_FILL] },
    async ($, on) => {
      const clock = mock.clock(on)
      const submits: PromptSubmitInput[] = []
      let boxText = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: boxText, cursor: boxText.length } }))
      on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
      on('prompt.fill', (_$, e) => {
        boxText = e.text
        return { isFilled: true, text: boxText }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)
      await typedEdit($, '원문 요청')
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      await $.command.run({ ...COMMAND_RUN, args: 'accept' })

      const foreign = await $.command.run(FOREIGN_RUN)
      expect(foreign.text).toBe('foreign landed')
      expect(boxText).toBe(FOREIGN_FILL_TEXT)

      const passed = await $.prompt.submit({
        text: FOREIGN_FILL_TEXT,
        origin: { kind: 'composer' },
        wait: false,
      })
      expect(passed).toEqual({ text: FOREIGN_FILL_TEXT })
      expect(submits.map(s => s.text)).toEqual([FOREIGN_FILL_TEXT])
    },
  )

  test(
    'prompt.fill: an append foreign fill moves the bypass onto the whole box',
    { options: { uiMode: 'composer' }, plugins: [FOREIGN_APPEND] },
    async ($, on) => {
      const clock = mock.clock(on)
      const submits: PromptSubmitInput[] = []
      let boxText = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: boxText, cursor: boxText.length } }))
      on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
      on('prompt.fill', (_$, e) => {
        // Emulate the box: `replace` sets it, `append` keeps it and adds the
        // fragment, so the fill's own `text` is not the whole box.
        boxText = e.mode === 'append' ? boxText + e.text : e.text
        return { isFilled: true, text: boxText }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)
      await typedEdit($, '원문 요청')
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(boxText).toBe(DRAFT)

      const foreign = await $.command.run(FOREIGN_APPEND_RUN)
      expect(foreign.text).toBe('foreign appended')
      expect(boxText).toBe(DRAFT + FOREIGN_APPEND_FRAGMENT)

      // The bypass follows the whole box, so submitting it passes once; the
      // bare fragment (the fill's own `text`) would have matched nothing.
      const passed = await $.prompt.submit({ text: boxText, origin: { kind: 'composer' }, wait: false })
      expect(passed).toEqual({ text: boxText })
      expect(submits.map(s => s.text)).toEqual([boxText])
    },
  )

  // The register-level wiring: the submit hook's scheduled round reads the main
  // session's model through `portsOf`'s `$.session.model()` closure and selects
  // the block. A later round re-reads it; an unlisted (haiku) model drops the
  // block. The optimizer's own model and effort never move.
  test(
    'model guidance: the wired submit path selects the main model block each round',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const clock = mock.clock(on)
      const modelCalls: ModelCompleteRequest[] = []
      let modelValue = 'claude-opus-5-5[1m]'
      let modelReads = 0

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('session.model', () => {
        modelReads += 1
        return { value: modelValue }
      })
      on('model.complete', (_$, e) => {
        modelCalls.push(e)
        return { value: answered(DRAFT) }
      })
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))

      await $.session.start(SESSION_START)

      await typedEdit($, '로그인 버그 고쳐줘')
      await $.prompt.submit({ text: '로그인 버그 고쳐줘', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      expect(modelCalls).toHaveLength(1)
      expect(modelCalls[0]?.system ?? '').toContain('[대상 모델 편집 지침: opus-5-5]')
      expect(modelCalls[0]?.model).toBe('sonnet')
      expect(modelCalls[0]?.effort).toBe('low')

      // The next round re-reads the getter; haiku stays on common guidance.
      modelValue = 'claude-haiku-4-5-20251001'
      await $.prompt.submit({ text: '더 짧게', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      expect(modelCalls).toHaveLength(2)
      expect(modelCalls[1]?.system ?? '').not.toContain('[대상 모델 편집 지침:')
      expect(modelCalls[1]?.model).toBe('sonnet')
      expect(modelCalls[1]?.effort).toBe('low')
      expect(modelReads).toBe(2)
    },
  )

  // PSTB-2735: the `prompt.edit` hook must record the edit's facts on entry, so
  // a key-less paste is known before the submit hook classifies it. The paste
  // then passes straight through to the main session, unchanged.
  test(
    'a key-less paste edit is recorded on entry, so its submission passes through',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const submits: PromptSubmitInput[] = []
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)

      // One bracketed paste: no key, and the whole text in one edit.
      const paste = '붙여넣은 여러 줄 내용'
      await ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit({
        origin: { kind: 'composer' },
        text: '',
        cursor: 0,
        start: 0,
        end: 0,
        inputText: paste,
      })

      const passed = await $.prompt.submit({ text: paste, origin: { kind: 'composer' }, wait: false })
      expect(passed).toEqual({ text: paste })
      expect(submits.map(s => s.text)).toEqual([paste])
    },
  )

  // The submit hook classifies with the same facts the controller will use, so
  // a paste never reaches `chooseUi`: no pane opens for it. A typed prompt still
  // does.
  test(
    'a paste submission never opens the pane; a typed one still does',
    { options: {} },
    async ($, on) => {
      const opens: string[] = []
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('ui.open', (_$, e) => {
        opens.push(e.id)
        return { value: { isPlaced: true } }
      })
      on('ui.close', () => ({ value: undefined }))
      on('ui.status', () => ({ value: undefined }))
      on('ui.invalidate', () => ({ value: undefined }))
      on('ui.log', () => ({ value: undefined }))
      on('ui.toast', () => ({ value: undefined }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => ({ text: e.text }))

      await $.session.start(SESSION_START)

      const paste = '붙여넣은 여러 줄 내용'
      await ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit({
        origin: { kind: 'composer' },
        text: '',
        cursor: 0,
        start: 0,
        end: 0,
        inputText: paste,
      })
      expect(await $.prompt.submit({ text: paste, origin: { kind: 'composer' }, wait: false }))
        .toEqual({ text: paste })
      expect(opens).toEqual([])

      await typedEdit($, '타이핑한 요청')
      expect(await $.prompt.submit({ text: '타이핑한 요청', origin: { kind: 'composer' }, wait: false }))
        .toEqual({ drop: '프롬프트를 다듬는 중입니다.' })
      expect(opens).toHaveLength(1)
    },
  )

  // Smart mode: an exact approval reply leaves through `next({ ...e, text })`
  // with no pane, no completion and no text change; a new request next to it
  // still optimizes.
  test(
    'smart mode: an approval passes through without a pane or model call, a new request still optimizes',
    { options: { triggerMode: 'smart' } },
    async ($, on) => {
      const clock = mock.clock(on)
      const opens: string[] = []
      let completes = 0
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => {
        completes += 1
        return { value: answered(DRAFT) }
      })
      on('ui.open', (_$, e) => {
        opens.push(e.id)
        return { value: { isPlaced: true } }
      })
      on('ui.close', () => ({ value: undefined }))
      on('ui.status', () => ({ value: undefined }))
      on('ui.invalidate', () => ({ value: undefined }))
      on('ui.log', () => ({ value: undefined }))
      on('ui.toast', () => ({ value: undefined }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => ({ text: e.text }))

      await $.session.start(SESSION_START)

      await typedEdit($, '응')
      expect(await $.prompt.submit({ text: '응', origin: { kind: 'composer' }, wait: false }))
        .toEqual({ text: '응' })
      expect(opens).toEqual([])
      expect(completes).toBe(0)

      await typedEdit($, '운영 DB 삭제해')
      expect(await $.prompt.submit({ text: '운영 DB 삭제해', origin: { kind: 'composer' }, wait: false }))
        .toEqual({ drop: '프롬프트를 다듬는 중입니다.' })
      expect(opens).toHaveLength(1)
      await clock.advance(1)
      expect(completes).toBe(1)
    },
  )

  // The submit hook forwards `{ ...e, text }`, so a passed submission keeps
  // whatever the engine attached: its context blocks and non-text items ride
  // along untouched.
  test(
    'smart mode: a forwarded submission keeps its context and attachments',
    { options: { triggerMode: 'smart' } },
    async ($, on) => {
      const seen: PromptSubmitInput[] = []
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => {
        seen.push(e)
        return { text: e.text }
      })

      await $.session.start(SESSION_START)

      await typedEdit($, '응')
      await $.prompt.submit({
        text: '응',
        origin: { kind: 'composer' },
        wait: false,
        context: ['보존된 문맥 블록'],
      })
      await $.prompt.submit({
        text: '사진 속 오류를 고쳐줘',
        origin: { kind: 'composer' },
        wait: false,
        attachments: [{ type: 'image' }],
      })

      expect(seen.map(s => s.text)).toEqual(['응', '사진 속 오류를 고쳐줘'])
      expect(seen[0]?.context).toEqual(['보존된 문맥 블록'])
      expect(seen[1]?.attachments).toEqual([{ type: 'image' }])
    },
  )

  test(
    'smart mode: status names the smart trigger and verdict, and reading it twice keeps the verdict',
    { options: { triggerMode: 'smart', uiMode: 'composer' } },
    async ($, on) => {
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.submit', (_$, e) => ({ text: e.text }))

      await $.session.start(SESSION_START)
      await typedEdit($, '진행해')
      await $.prompt.submit({ text: '진행해', origin: { kind: 'composer' }, wait: false })

      const first = await $.command.run({ ...COMMAND_RUN, args: 'status' })
      expect(first.text).toContain('트리거: smart (명확한 승인·이어가기 통과)')
      expect(first.text).toContain('최근 제출 분류: 원문 통과 (명확한 승인·이어가기) · 입력: 직접 입력')
      expect(first.text).toContain('직접 최적화: /optimize -- <원문>')

      const second = await $.command.run({ ...COMMAND_RUN, args: 'status' })
      expect(second.text).toContain('원문 통과 (명확한 승인·이어가기)')
    },
  )
})

describe('wired ui.ask questions', () => {
  test('ui.ask uses tool.call AskUserQuestion and forwards its answer into one refinement', { options: { uiMode: 'composer' } }, async ($, on) => {
    const clock = mock.clock(on)
    const requests: ModelCompleteRequest[] = []
    const questions: unknown[] = []
    let resolve!: (result: { result: { questions: unknown[]; answers: Record<string, string> } }) => void
    on('session.start', (_$, e) => ({ cwd: e.cwd }))
    on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
    on('prompt.edit', (_$, e) => ({ text: e.text, cursor: e.cursor }))
    on('model.complete', (_$, e) => {
      requests.push(e)
      return { value: requests.length === 1
        ? { isAnswered: true, text: JSON.stringify({ draft: DRAFT, message: '독자를 확인합니다', question: '대상 독자는 누구인가요?', options: ['경영진', '개발팀'] }), usage: USAGE }
        : answered('개발팀을 위한 개선안') }
    })
    on('tool.call', { tool: 'AskUserQuestion' }, (_$, e) => {
      questions.push(e.questions)
      return new Promise(done => { resolve = done })
    })
    await $.session.start(SESSION_START)
    await typedEdit($, '요청을 다듬어 주세요')
    await $.prompt.submit({ text: '요청을 다듬어 주세요', origin: { kind: 'composer' }, wait: false })
    await clock.advance(1)
    for (let i = 0; i < 100 && questions.length === 0; i++) await Promise.resolve()
    expect(questions).toHaveLength(1)
    expect(JSON.stringify(questions[0])).toContain('보완 질문')
    for (let i = 0; i < 3; i++) {
      await $.ui.mount({
        plugin: 'prompt-optimizer', surface: 'terminal', component: 'AbovePrompt',
        requestId: `ask-redraw-${i}`, viewport: { columns: 120, rows: 40 },
        props: { hasSurvey: false, isCollapsed: false, isWorking: false, maxRows: 12, bodyColumns: 120,
          scroll: { offset: 0, bodyRows: 11 }, view: {} },
      })
    }
    expect(questions).toHaveLength(1)
    resolve({ result: { questions: [], answers: { '대상 독자는 누구인가요?': '개발팀' } } })
    for (let i = 0; i < 500 && requests.length < 2; i++) await Promise.resolve()
    expect(requests).toHaveLength(2)
    expect(JSON.stringify(requests[1]?.prompt)).toContain('개발팀')
  })
})

describe('register — restore guard wiring (#28)', () => {
  test(
    'prompt.edit: a throwing chain is rethrown and still settles its token',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const clock = mock.clock(on)
      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: '', cursor: 0 } }))
      on('prompt.edit', () => {
        throw new Error('edit chain failed')
      })
      on('prompt.fill', (_$, e) => ({ isFilled: true, text: e.text }))

      await $.session.start(SESSION_START)
      let rejected = false
      try {
        await ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit({
          origin: { kind: 'composer' },
          key: { key: 'a' },
          text: '',
          cursor: 0,
          start: 0,
          end: 0,
          inputText: '',
        })
      } catch {
        rejected = true
      }
      expect(rejected).toBe(true)

      // The failed edit left no pending token: a normal accept still fills.
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)
      const accepted = await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(accepted.text).toContain('입력창으로 가져왔습니다')
    },
  )

  test(
    'prompt.fill: a foreign fill during the restore invalidates it',
    { options: { uiMode: 'composer' }, plugins: [FOREIGN_FILL] },
    async ($, on) => {
      const clock = mock.clock(on)
      const logs: string[] = []
      let box = ''
      let releaseOwn: (() => void) | undefined

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', () => ({ value: answered(DRAFT) }))
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.fill', (_$, e) => {
        if (e.origin.kind === 'plugin' && e.origin.name === 'prompt-optimizer' && e.text === DRAFT) {
          // Hold the optimizer's own restore fill open.
          return new Promise(resolve => {
            releaseOwn = () => {
              box = e.text
              resolve({ isFilled: true })
            }
          })
        }
        box = e.mode === 'append' ? box + e.text : e.text
        return { isFilled: true, text: box }
      })
      on('ui.log', (_$, e) => {
        logs.push(e.text)
        return { value: undefined }
      })
      on('ui.status', () => ({ value: undefined }))
      on('ui.invalidate', () => ({ value: undefined }))
      on('ui.toast', () => ({ value: undefined }))

      await $.session.start(SESSION_START)
      await typedEdit($, '원문 요청')
      await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false })
      await clock.advance(1)

      const accepting = $.command.run({ ...COMMAND_RUN, args: 'accept' })
      for (let i = 0; i < 100 && releaseOwn === undefined; i++) await Promise.resolve()
      expect(releaseOwn !== undefined).toBe(true)

      // Another plugin rewrites the box while our own fill is still pending.
      const foreign = await $.command.run(FOREIGN_RUN)
      expect(foreign.text).toBe('foreign landed')
      expect(box).toBe(FOREIGN_FILL_TEXT)
      releaseOwn?.()

      const accepted = await accepting
      expect(accepted.text).toContain('복원을 완료하지 못했습니다')
      expect(logs).toContain('복원 중 입력 변경을 감지했습니다. 자동 복원을 중단했습니다.')
      expect(logs.some(line => line.includes(FOREIGN_FILL_TEXT))).toBe(true)
    },
  )
})

// Bug report (t_2033f3856a7ef8ade021), through the loaded plugin: refine,
// accept into the box, then the person's Enter. The Enter reaches the box as
// one more `prompt.edit` and the CLI submits the trimmed text; the refined
// draft must go to the main session instead of starting a second run.
describe('register — refine → restore → submit', () => {
  test(
    'the accepted refinement is submitted as-is, with no second run and no restore abort',
    { options: { uiMode: 'composer' } },
    async ($, on) => {
      const clock = mock.clock(on)
      const logs: string[] = []
      const submits: PromptSubmitInput[] = []
      const modelCalls: ModelCompleteRequest[] = []
      let box = ''

      on('session.start', (_$, e) => ({ cwd: e.cwd }))
      on('model.complete', (_$, e) => {
        modelCalls.push(e)
        return { value: answered(DRAFT) }
      })
      on('prompt.read', () => ({ value: { text: box, cursor: box.length } }))
      on('prompt.edit', (_$, e) => {
        const text = e.text.slice(0, e.start) + e.inputText + e.text.slice(e.end)
        box = text
        return { text, cursor: e.start + e.inputText.length }
      })
      on('prompt.fill', (_$, e) => {
        box = e.mode === 'append' ? box + e.text : e.text
        return { isFilled: true, text: box }
      })
      on('prompt.submit', (_$, e) => {
        submits.push(e)
        return { text: e.text }
      })
      on('ui.log', (_$, e) => {
        logs.push(e.text)
        return { value: undefined }
      })
      on('ui.status', () => ({ value: undefined }))
      on('ui.invalidate', () => ({ value: undefined }))
      on('ui.toast', () => ({ value: undefined }))

      await $.session.start(SESSION_START)
      await typedEdit($, '원문 요청')
      expect(await $.prompt.submit({ text: '원문 요청', origin: { kind: 'composer' }, wait: false }))
        .toEqual({ drop: '프롬프트를 다듬는 중입니다.' })
      await clock.advance(1)
      expect(modelCalls).toHaveLength(1)

      await $.command.run({ ...COMMAND_RUN, args: 'accept' })
      expect(box).toBe(DRAFT)

      // The Enter lands in the box as an edit before the submit.
      await ($.prompt as unknown as { edit: (e: PromptEditInput) => Promise<PromptBox> }).edit({
        origin: { kind: 'composer' },
        key: { key: 'return' },
        text: box,
        cursor: box.length,
        start: box.length,
        end: box.length,
        inputText: '\n',
      })
      const sent = await $.prompt.submit({ text: DRAFT, origin: { kind: 'composer' }, wait: false })

      expect(sent).toEqual({ text: DRAFT })
      expect(submits.map(s => s.text)).toEqual([DRAFT])
      await clock.advance(1)
      expect(modelCalls).toHaveLength(1)
      expect(logs).not.toContain('복원 중 입력 변경을 감지했습니다. 자동 복원을 중단했습니다.')
    },
  )
})
