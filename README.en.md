# prompt-optimizer (Claude Code Mod)

[한국어](README.md) | **English**

Every command, configuration key, and default in this document is taken only from values confirmed in this repository's code (`.claude-plugin/plugin.json`, `hooks/*`) and in the help of the installed CLI 2.1.292.

## 1. Introduction

When you press Enter in the normal prompt box, an eligible submission is intercepted before it reaches the main session. The optimizer refines that request with a separate cheap model and puts the result back in the prompt box. You press the final Enter.

Full flow (based on the code):

1. The `prompt.submit` event checks the origin, trigger, and in-progress state (`hooks/eligibility.ts`).
2. If the submission is to be intercepted, the original text and the submission context are kept in plugin memory.
3. Inside the same submit hook, it either opens a pane (it must open within the user's keypress so that it can be laid out even on a narrow terminal) or chooses the prompt-box dialogue mode (`chooseUi` in `hooks/register.ts`).
4. The submit hook does not wait for the model and returns `{ drop: '프롬프트를 다듬는 중입니다.' }` (the Korean means "Refining the prompt."). The original text does not go to the main model.
5. A job scheduled with `$.clock.after(1, ...)` reads the context once (`hooks/context.ts`) and calls `$.model.complete` once (`hooks/model.ts`).
6. Each time the user answers a question or refines in the pane/prompt box, one round is added (an initial limit of 5 rounds by default, including the initial generation). If an unresolved question or an unapplied correction remains at the limit, the optimizer asks permission for 5 more rounds.
7. "입력창에 넣기" (Put in prompt box) runs `prompt.fill` with the improved draft and issues a one-shot bypass. When the user edits it and presses Enter, only that draft passes through interception and goes to the main session.

**What it refines**

The optimizer is designed to turn a request into requirements that can be implemented and verified. It first looks for facts in the original request, recent conversation, and repository evidence collected through read-only access. When an open decision would materially change the outcome, scope, or contract, it asks **one question per round**, resolving prerequisites before dependent decisions. Where useful, it offers 2–3 options with a recommendation and reason, then carries the user's answers into the draft. A recommendation or an assumption in an earlier draft does not count as agreement. When the request can be read as applying to different targets or actions, or may use a term differently from the glossary, that reading is also treated as the user's decision and asked about. While rounds remain, it does not hand decisions that belong to the user over to the executing agent or a default, so a complex request can take several rounds of questions. The current draft can be put in the prompt box at any time.

A complex draft uses the sections it needs: **goal / evidence and context / agreed decisions / scope and contracts / acceptance criteria / open decisions**. It clarifies inputs, outputs, failure and boundary cases, domain terms, and the reasons for consequential decisions. Open decisions remain until user answers or evidence resolve them; recommendations do not count as agreement. Clear, simple requests stay short; diagnosis, research, planning, and writing retain their original intent. Diagnosis and research do not become interviews about symptoms or environments: the optimizer asks only when a fact known solely to the user would change the investigation's target. Project rules (`CLAUDE.md` and the like), which the main session also receives, are not copied into a separate section or list; a rule that blocks or changes a particular decision may be mentioned once as evidence for that decision. Open decisions and questions remain visible on the last allowed round, and further rounds require the user's approval. Add-on guidance matched to the main session model is described in 5.4.

For example, a request for an API returning each node's current properties and an image diff, plus internal Swagger and MCP, leaves the comparison baseline unclear: the previous image in change history and a deployment baseline imply different contracts. Even if a glossary defines the term, the optimizer does not record that meaning as agreed before the user confirms it, and asks about the baseline first. It then asks about the remaining meaning, such as whether properties are diffed too, and clarifies the exposure scope. It also distinguishes an OpenAPI document from Swagger UI. It must not invent paths or commands, or silently exclude the UI.

This is prompt editing with bounded context. It does not explore the entire repository, implement the API, or create glossary/ADR files. Repository facts still needing investigation are left in the draft with the target and purpose of that investigation.

**Why and how it is separated from the main session**

- The improvement dialogue lives only in the plugin's own state (`RuntimeState`) and is not recorded in the main transcript.
- There is only one model call, `$.model.complete`. It does not use `$.model.fork`, `agent.spawn`, the Agent SDK, `prompt.context`/`prompt.section`, or transcript rewriting/compaction. So it does not consume the main session's turns or context cache prefix.
- Context is read read-only only (`$.session.messages`, `$.fs`, `$.session.cwd/root/repo`).
- **However, it is billed against the same account's usage.** The separation above means it does not touch the main session's cache prefix or turns; it does not mean the optimizer calls are free or on a separate quota.

## 2. Requirements

| Item | Value | Basis |
|---|---|---|
| Claude Code | 2.1.292 or newer | The version used in this repository for verification and type generation: `2.1.292`. `plugin.json` has no minimum-version field, so it cannot be enforced. Below 2.1.292 the version check in `hooks/engine-version.ts`/`hooks/controller.ts` keeps the plain string request without prompt caching (an unsupported version). If you hit problems, update the CLI to 2.1.292 or newer. |
| Mod (function hook) support | GA (2.1.287 or newer) | Became GA in 2.1.287 and turns on without an environment variable. The 2.1.292 minimum includes it |
| Legacy environment variable | `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` | Needed to turn the hook modules on only below the minimum (2.1.292), which is not a supported target. Not needed on the minimum or newer |
| For development | Node.js + npm | Needed to run `scripts/*.mjs` and `claude plugin test` |

The minimum supported version is 2.1.292: caching needs the `$.model.complete` request to accept text block arrays (`ModelTextBlock`, `cache: true`), and that shape arrived in 2.1.292 (section 6). The 2.1.290 fixes for the repaint delay in panes and bands drawing long non-Latin (e.g. Korean) multi-line text and for the infinite repaint loop in trees whose height changes on every draw are included in 2.1.292. The version this repository verifies and generates types against is 2.1.292.

The Mod feature itself became GA in 2.1.287, but the declaration the CLI generates still says "EARLY ACCESS: this surface may change between releases without notice", so the contract can change. Indeed, the `model.complete` return shape changed between 2.1.277 → 2.1.285 (`docs/DESIGN.md`). Each time you upgrade the CLI, regenerate the types and verify with `npm run typecheck`.

## 3. Installation and running

The marketplace name is `prompt-optimizer-cc`, and the plugin name is `prompt-optimizer`.

Install from a terminal:

```bash
claude plugin marketplace add https://github.com/RunaticMoon/prompt-optimizer-cc.git
claude plugin install prompt-optimizer@prompt-optimizer-cc
```

Why the HTTPS URL: the `owner/repo` shorthand clones over SSH on a PC with SSH configured, so a key that is not registered with GitHub fails to add or update the marketplace with `Permission denied (publickey)`. The HTTPS URL fetches the public repository without authentication.

`marketplace add` has a `--scope` option (user by default / project / local).

To install from inside a session:

```text
/plugin marketplace add https://github.com/RunaticMoon/prompt-optimizer-cc.git
/plugin install prompt-optimizer@prompt-optimizer-cc
```

On 2.1.292 or newer it works right after installation with no extra setup. Only below the minimum (2.1.292) does the hook module need the `CLAUDE_CODE_ENABLE_FUNCTION_HOOKS=1` environment variable (not a supported target).

Update:

```bash
claude plugin marketplace update prompt-optimizer-cc
claude plugin update prompt-optimizer@prompt-optimizer-cc
```

If you already added it with the `owner/repo` shorthand (SSH) and updates fail, switch in this order.

```bash
claude plugin marketplace remove prompt-optimizer-cc
claude plugin marketplace add https://github.com/RunaticMoon/prompt-optimizer-cc.git
claude plugin install prompt-optimizer@prompt-optimizer-cc
```

`remove` also uninstalls this marketplace's plugin and deletes its saved options, secrets, and data. After reinstalling, set your configuration again in `/config` (or `/plugin configure prompt-optimizer@prompt-optimizer-cc`).

Remove:

```bash
claude plugin uninstall prompt-optimizer@prompt-optimizer-cc
```

### 3.1 For development and local checkouts

You can also load a checked-out directory directly into a session.

```bash
claude --plugin-dir /path/to/prompt-optimizer
```

- `--plugin-dir <path>`: loads the plugin into that session only (`claude --help`). It accepts a directory or a `.zip`, and can be given repeatedly.
- When it loads, the modules from `.claude-plugin/plugin.json` and `hooks/hooks.json` (`./register.ts`) come up together.
- On 2.1.292 or newer the hooks load directly with this command. Below the minimum (2.1.292) the legacy environment variable from the installation section above is needed (not a supported target).

Skill-directory scaffolding (`claude plugin init|new`) is not provided by this repository.

## 4. Usage

### 4.1 Basic flow

1. Type a request in the prompt box and press Enter.
2. The hook blocks the submission (`프롬프트를 다듬는 중입니다.`, "Refining the prompt.") and opens the pane (when possible). On a narrow terminal it falls back to prompt-box dialogue mode. After the engine restores a dropped submission, the optimizer clears the prompt box only if it still contains the original request or refinement it consumed, preserving any newly typed text.
3. In the pane, refine the improvement request, or use the buttons to handle the result once it arrives. When a question has two or more options, a selection dialog (AskUserQuestion, header `보완 질문`) opens first and refines again with that answer; if you close it with Esc, choose with the pane's `a`–`d` buttons.
4. Press **입력창에 넣기** (Put in prompt box) (recommended) to put the improved draft in the prompt box, review and edit it yourself, then press Enter.

### 4.2 Pane, band, and key flow

The pane title is `프롬프트 옵티마이저` ("Prompt Optimizer"), its requested height is 12 rows, focus is taken on the requested pane, and it can be closed with Esc (`hooks/ui/ui-ports.ts`). Actual height depends on placement and any size the user has set.

Pane mode splits the display in two.

- **Pane**: header (`프롬프트 옵티마이저 [단계] n/최대회 완료 누적 n토큰`) and key hint → the highlighted question and option buttons (`a`–`d`, up to 4) → the draft heading and body → `1` put in prompt box → the refinement input → the `0` original toggle. The full latest optimizer message appears below the pane only on surfaces where the band is not drawn.
- **Band above the prompt (AbovePrompt)**: the top header row shows the phase, round, and cumulative tokens from completed calls. While work is running, the spinner, elapsed time, and current activity come first. Below the header come the latest optimizer message → question → option hint (`→ 패널에서 답을 고르세요`, "choose the answer in the pane") → error summary (`오류: <사유>`). The original and the draft body live in the pane, not the band.

When a question has two or more options and approved rounds remain, Claude Code's selection dialog (`AskUserQuestion`, header `보완 질문`) opens once as the round ends. The engine appends `Type something.` (type your own) and `Chat about this` after options 1–4. Choosing an answer or typing one runs the next round with it right away, and focus returns to the pane. Closing the dialog with Esc or `Chat about this` leaves the pane's `a`–`d` buttons and the refinement input to answer. With 0–1 options, the question is answered in the pane without a question dialog. While the dialog is open the band is hidden behind it and the pane guide reads `→ 선택 창에서 답을 고르세요 (Esc: 패널에서 답하기)`; once it is closed or was never opened the band and pane guide reads `→ 패널에서 답을 고르세요`. Below 40 screen rows the compact inline view has the dialog covering the pane as well. The dialog also opens in composer mode and on surfaces without buttons or input. The dialog's question and answer are not left in the main transcript or model requests.

If an unresolved question or an unapplied correction remains at the default 5-round limit or a previously approved limit, a dialog offers **추가 5회 허용 / 현재 개선안 유지** (allow 5 more rounds / keep the current draft). Approval raises only this job's limit by 5 so you can answer the remaining question or apply the correction and continue. Declining or closing with Esc keeps the draft, open decisions and correction without another model call. You can approve later with `/optimize more` or the pane's **5회 더 허용** button. Other approval paths are blocked while the approval dialog is open. If another question remains when the extended limit is reached, permission is requested again. The `maxRounds` setting stays unchanged, and the next job starts with its configured limit (5 by default). You can accept or send the current draft regardless of whether you extend the limit.

The optimizer message, question, and options are always shown in Korean, while the draft follows the original's language. When a question has two or more options the dialog above opens first; pressing an option button under the question after closing it with Esc runs one more round with that answer's text (the same path as submitting the refinement input). The band height is capped at the smaller of half the screen and the rows the host grants. Each section gets one visible row first; remaining rows go to the message in pane mode and to the draft in composer mode. When content overflows, the band's last line shows `… n줄 더 · 패널에서 확인` ("… n more lines · see the pane"; composer mode: `… n줄 더 · /optimize accept · retry <답변>`), and the full text is checked in the pane or the next round. A failed refinement round keeps the previous draft and adds an `오류: <사유>` summary to the band.

For an inline pane below 40 screen rows (compact), the first view holds the draft preview → question/options → error/short message → `1` put in prompt box → refinement input, and the band above the prompt is omitted. While work is running, its progress appears at the top so the current activity and elapsed time are visible without scrolling. When the preview is truncated or whitespace cleanup differs from the source, the full draft, question, options, optimizer message, and original stay in the scrollable area just below. The header and hints for Tab navigation, scrolling, and Esc cancellation are there too. A dock pane keeps the layout above.

On a surface with no Button element, the dialog opens too when a question has two or more options. The pane shows the question and the numbered list (`1. …`) read-only and points refinement to `직접 입력: /optimize retry <선택지 답변 또는 보완 내용>`.

| Button / input | Behavior |
|---|---|
| **입력창에 넣기 (수정 후 전송)** (Put in prompt box; edit before sending) | Closes the pane, fills the prompt box with the improved draft via `replace`, and issues a one-shot bypass. Review or edit it, then send with Enter. |
| **Option buttons `a`–`d`** | After the dialog is closed or was never opened, runs one more round with the question's 1st–4th option text (the same path as submitting the refinement input). Shown (up to 4) only when there is a question; only the displayed option hotkeys are hinted. |
| **보완 내용** (Refinement) input (`Enter로 다시 다듬기`, Enter to refine again) | Runs one more round with the entered refinement (or option answer). After it completes, focus moves in order to the next question's first option, the refinement input, then accept. |
| **5회 더 허용** (Allow 5 more rounds) | Approves 5 additional rounds only for a job that has reached its limit with an unresolved question. If the approval dialog is open, choose there. |

If the pane is unfocused, use `ctrl+x tab` to focus it. While a question is waiting, focus starts on the first option button; a question without options starts on the refinement input; otherwise focus starts on **입력창에 넣기**. `Tab` moves through any option buttons (`a`→`d`), `1` put in prompt box, the refinement input, the review keys (`f`→`o`→`p`→`v`→`s`), `u` undo, and the `0` original toggle; an unavailable control is drawn as a hint text instead of a button and leaves the Tab order. One Tab from **입력창에 넣기** therefore takes you directly to refinement. Enter in the refinement input starts another refinement. Arrow keys (↑↓) depend on pane placement (a side pane moves focus; the bottom pane on a narrow terminal scrolls the body), so pane hints use `Tab` as the navigation guide. Pressing `Esc` in the pane cancels the job and restores its stored original to the prompt box. Separately written new input is protected (based on observed edits); an edit observed during the restore stops the automatic restore and leaves the captured text in the log (see the limitations below). Pressing Enter right after that restore sends the same original as is instead of starting a second optimization (the Enter race during a restore is avoided). An Enter pressed before the original is back in the box (within about 0.1 s of Esc) can be ignored by Claude Code as an Enter on an empty box; press Enter again once the original shows.

| Key | Action |
|---|---|
| `a`–`d` | Refine again with that option text of the question. Shown only when options exist. |
| `1` | Put in prompt box; edit then send (`입력창에 넣기`) |
| `4` | Allow 5 more rounds when the limit is reached with an unresolved question |
| `0` | Show / hide the full original. Provided even for a short original; the expanded original is shown inside the pane. In a compact inline pane it is in the lower scrollable area. |
| `f` | View the full draft. This is the default review view; pressing it from another review view returns to the full draft. |
| `o` | Changes vs the original: a `-`/`+` comparison of the current draft against the original (the 80-line window rule is the same as `/optimize diff` below). |
| `p` | Changes vs the preceding successful round. Turns into an unavailable notice when there is no previous successful round. |
| `v` | View the preceding successful round's draft in full. Turns into an unavailable notice when there is no previous successful round. |
| `s` | View decision sources: the confirmed decisions and the repository evidence the collector read and selected. |
| `u` | Undo to the preceding successful round (same as `/optimize undo`). Restores the draft, change note, question, dialogue and decisions in one state-only transition and keeps the prompt box, usage and call count. Turns into an unavailable notice while working (collecting/generating/transferring/sending), while a choice dialog is open, and when there is no previous successful round to go back to. |

The review keys `f`·`o`·`p`·`v`·`s` are read-only: they display stored state and change nothing. While work is running they all turn into the unavailable notice `작업이 끝나면 검토할 수 있습니다.` ("you can review once the work finishes"); `f`·`o`·`p` need a draft, `p`·`v` need a previous successful round (`비교할 이전 성공 라운드가 없습니다.`, "no previous successful round to compare"), and `s` is available any time the pane is not busy. The selected review button is marked `(선택됨)` ("selected"), and a new job resets the review view to the full draft (`f`).

`Cmd+Enter` is unsupported in the Pane: the Mods API accepts only one digit or lowercase letter for a Button `hotkey`. Options use `a`–`d`, actions use `0`, `1`, and `4`, and review/undo use `f`, `o`, `p`, `v`, `s`, and `u`; when the same hotkey collides the later button wins. The pane's immediate-send buttons and shortcuts `2` and `3` have been removed. Use `/optimize send` for the improved draft or `/optimize raw` for the original when you need an immediate send.

The pane header shows the stage (`수집 중`/`생성 중`/`검토`/`실패`/`전달 중`/`전송 중`), `n/최대회` (n/max rounds), and cumulative tokens from completed calls, and the latest optimizer message appears in the band (or below the pane when there is none). Pane and band colors come from the user's theme: the header and stage badge (distinguishing in-progress, review, failed, and idle by color), the original and section labels such as refinement and message in the theme's default text color (labels in bold), the highlighted improved draft, unavailable items, and errors are each painted with a theme color. Light and dark themes both use the same theme keys. Even when the band is drawn in pane mode, the original and draft body stay in the pane, while the band shows the message, question, option hint, error, and progress. Press `0` to expand or collapse the full original inside the pane.

While work is running, an animated circle (`◐`/`◓`/`◑`/`◒`), elapsed time for the current round (`12초`, "12 seconds", or `1분 2초`, "1 minute 2 seconds"), and the current activity appear together. The Korean labels are `대화·프로젝트 맥락 확인 중` (collecting conversation and project context), `최적화 지침 읽는 중` (reading optimizer instructions), `대상 모델 확인 중` (checking the target model), and `개선안 생성 중` (generating the draft). Elapsed time restarts for each refinement round. Progress is visible in the pane, the band above the prompt, and the composer status line.

`완료 누적 n토큰` (cumulative tokens from completed calls) updates when a model response returns. The current `$.model.complete` API returns the whole response and its usage together, so it cannot provide a live token count during generation. While waiting, the spinner and elapsed time update, and the token total continues to show completed calls.

In a regular pane, the optimizer message and the `0` original toggle can fall below the first screen. Scroll the pane body to see them; the digit `0` still works even when the toggle is off-screen.

### 4.3 Display by surface

The pane `ui.render` hook checks the pane id without filtering by `surface`. The band `ui.render` hook draws only on `terminal` and `desktop`. On surfaces without a band, such as `vscode`, the pane also shows the full optimizer message (the original and draft are always in the pane regardless of surface). If a surface does not provide buttons or input elements (for example, mobile), the pane shows a read-only text summary with the numbered option list and points to the command path.

- Text-only pane display: stage, round, tokens, the question with its numbered option list, the full original text, the current improved draft, optimizer messages/errors, and `직접 입력: /optimize retry <선택지 답변 또는 보완 내용>` · `명령: /optimize accept · cancel · retry <보완>` (command: ...). When a question has two or more options the dialog opens; once it is closed or was never opened, this list and command path are the fallback.
- Even on surfaces without buttons or input, all the same actions can be performed with the `/optimize` command.

### 4.4 Narrow terminals and composer mode

If the pane cannot be laid out or `uiMode` is `composer`, the improvement dialogue takes place in the prompt box. An inline compact pane that is laid out follows the order in section 4.2 above. In prompt-box dialogue mode:

- On `terminal` and `desktop`, the band above the prompt shows the latest optimizer message → question → numbered option list (`1. …`, up to 4) → `개선안: …` (the full improved draft) → a guide line. When there is no draft yet, a preparing or empty message takes that place, and a failed refinement that kept its draft adds its error summary too. When the band overflows, the last line shows `… n줄 더 · /optimize accept · retry <답변>` ("… n more lines · ..."; the same height cap as in 4.2 applies). It yields when a survey or agent view occupies the band. Composer mode also opens the dialog when a question has two or more options; while the dialog is open the band is hidden behind it. Once it is closed or was never opened there are no option buttons, so the numbered list on the band is a guide; type the answer and press Enter.
- Status line: `옵티마이저 <단계> (n회) · 완료 누적 n토큰 · 보완 내용을 입력해 Enter · /optimize accept(입력창으로) · /optimize send · /optimize raw · /optimize cancel` ("Optimizer <stage> (n rounds) · cumulative completed tokens · type a refinement and press Enter · ..."). While work is running, the stage is replaced by the updating spinner, elapsed time, and activity, such as `◐ 12초 · 개선안 생성 중`.
- Type a refinement and press Enter → handled as a refinement request (`refine`).
- A prompt-box submission while still generating (collecting/generating/delivering/sending) is dropped with `프롬프트 옵티마이저가 작업 중입니다. /optimize cancel 로 취소할 수 있습니다.` ("The prompt optimizer is working. You can cancel with /optimize cancel.").
- End it with slash commands (table below).
- **How it is displayed**: composer mode updates the band and keeps its existing status line and `$.ui.log` output for drafts, optimizer messages, errors, and notifications (`hooks/ui/present.ts`). On surfaces without a band, the status line and logs carry the display. Pane mode uses only `$.ui.invalidate`/`$.ui.toast` and does not store the dialogue via `$.ui.log`.

### 4.5 Optimizer-off mode, pastes, and prefix mode

- **Optimizer-off mode**: typing `rawPrefix` (default `>> `) at the start of the prompt box makes those characters disappear and turns this mode on. While it is on, the hint line under the prompt box ends with `최적화 끔 ctrl+u 켜기` ("optimization off; ctrl+u turns it back on"). Pressing Enter then sends the text to the main session as is, without going through the optimizer, and the mode turns itself off. While it is on, `ctrl+u` (regardless of cursor position) turns only the mode off without deleting text (once it is off, `ctrl+u` deletes the line prefix as before). It recognizes direct typing, and a paste longer than the prefix (for example `>> quote …`) does not turn the mode on (pasting exactly the prefix does); setting `rawPrefix` to an empty string disables the mode.
- **`>> ` pastes and history navigation**: a `>> ` that arrives by paste (for example a second-level Markdown quote) does not turn the mode on; it stays as typed, so the optimizer treats it as ordinary text. Changing the prompt box through history navigation (↑↓) or Esc is released automatically on the next edit, but pressing Enter before that can send with the mode still on.
- **Sending pastes as-is**: a prompt that was filled **only by a paste** (or by another app such as Orca injecting text into the terminal) into an otherwise empty prompt box and sent with Enter **without typing a single key** goes to the main session as is, without going through the optimizer. There is no notice at submission time; the verdict reason is shown by the `최근 제출 분류:` ("last submission classification") line of `/optimize status` (4.6). That line shows the last composer submission's verdict (for example `원문 통과 (붙여넣기 추정) · 입력: 키 없는 긴 삽입` — "passed as original (estimated paste) · input: key-less long insert") and its input distinction, and for a submission that passed as a paste it appends the recovery hint `직접 최적화: /optimize -- <원문>` ("optimize this input directly: /optimize -- <original text>"). The record keeps only the verdict reason, never the original text; it resets to `없음` ("none") on session start/end and on a classification failure, and `/` (command) and `!` (shell) submissions never change it. The signals that identify a paste are an 8-character-or-longer insertion with no key information (a paste or another app's input), a long paste's `[Pasted text #N …]` placeholder, or a submission that arrives with no edit event at all. Recalling a prompt you submitted earlier in the same run (the same Claude Code process) from ↑ history and sending it with no edit event follows the verdict it got when you first sent it: a prompt you typed is refined as usual, and a paste-only prompt is sent as is again (the last 100 texts are remembered). History from before a Claude Code restart, or a text this run never sent, uses no such memory and is sent as is when it arrives with no edit event. Once you **type or delete even one character** after pasting (a key input), the draft is treated as the person's own writing and refined as usual; pasting after typing is also refined. The signals come from measurement on Claude Code 2.1.300 (a key-less fast-typing burst is at most six characters), so a short paste under 8 characters counts as typing. Orca's `orca terminal send --text … --enter` sends a bracketed paste and then Enter separately about 8 seconds later, so it is sent as is by this rule (measured on Orca 1.4.217). Higher-priority rules still apply first: the optimizer-off mode (`>> `), a restore bypass, a composer refinement answer, and the `triggerMode=prefix` or `smart` trigger prefix (in prefix mode and in smart mode, a paste starting with the trigger is refined). With `enabled=false` nothing is intercepted, and an original over 6,000 characters still passes through unchanged. Turn this off with the `pasteBypass` setting (section 5).
- **Prefix mode**: when `triggerMode` is `prefix`, only submissions starting with `triggerPrefix` (default `?? `) are improved. The prefix is stripped and the rest is trimmed to become the original text. If only the prefix was typed and the rest is empty, it neither refines nor sends and is dropped with `보낼 내용이 없습니다.` ("There is nothing to send.").
- **Smart mode**: when `triggerMode` is `smart`, a submission starting with `triggerPrefix` is improved just as in prefix mode — the prefix is stripped, the rest trimmed, and this outranks paste classification. Every other submission first follows the paste rules (4.5); only when the **whole input** (apart from leading/trailing whitespace) exactly equals one of `응`, `계속`, `진행해` does it go to the main session as is, with no model call (`최근 제출 분류: 원문 통과 (명확한 승인·이어가기)` — "last submission classification: passed as original (clear approval · continuation)"). Every other input, however short, is refined as usual. Variants such as `응.`, `응?`, `네`, `yes`, `계속해`, and sentences mixed with a new requirement, negation or constraint such as `응, 대신 DB 구조도 바꿔줘` or `운영 DB 삭제해` are not bypassed. An active improvement job still applies them as its refinement answer first, and `/optimize`, optimizer-off mode, restore bypass, attachments, in-progress turns and waiting submissions keep their existing priority. Setting `triggerPrefix` to an empty string only disables the prefix shortcut in smart mode; everything else stays. A passed approval can still be refined with `직접 최적화: /optimize -- <원문>` ("optimize directly: /optimize -- <original text>").
- If the two prefixes overlap, `rawPrefix` wins and `triggerPrefix` reverts to its default (`settlePrefixes` in `hooks/config.ts`).
- Up to 0.3.0 a submission had its leading prefix (`rawPrefix`) stripped before it was sent; now it is an input mode instead. `rawPrefix` is the string that turns the mode on (the default was `::raw ` up to 0.2.x; to keep using the previous prefix, set `prompt-optimizer.rawPrefix` to `::raw ` in `/config`).

### 4.6 The `/optimize` command

Command name `optimize`, description `프롬프트 옵티마이저: 개선 시작·승인·전송·설정` ("Prompt Optimizer: start, approve, send, configure improvements"), argument hint `[text|on|off|accept|send|raw|cancel|retry|more|status|decisions|correct <id> <text>|model <id>|undo|show|diff|sources]` (`hooks/commands.ts`). The first token is compared case-insensitively against the reserved words. `retry` and `model` take the whole rest as their argument, and `correct` takes the first token as the decision id and the whole rest as the replacement text. `show` and `diff` take at most one optional argument (`show` accepts `draft|original|previous`, defaulting to `draft`; `diff` accepts `original|previous`, defaulting to `original`); every other reserved word takes none, so trailing text after it returns a usage error.

| Command | Behavior |
|---|---|
| `/optimize [text]` | Starts improvement with the entered text. With no argument, it takes the current prompt-box draft. |
| `/optimize on` / `off` | Turns automatic interception on / off. |
| `/optimize accept` | Brings the improved draft to the prompt box. |
| `/optimize send` | Reserves a send of the improved draft. If a job is in progress or there is no improved draft to send, it does not reserve and prints the reason immediately. |
| `/optimize raw` | Reserves a send of the original text. The reservation conditions are the same as `send`. |
| `/optimize retry [instruction]` | Refines again with the refinement (or the last refinement if none). It answers at once and the round runs afterwards; while a round is running or at the round limit it starts nothing and says why. |
| `/optimize more` | Explicitly approves 5 more rounds for the current job when it has reached its limit with an unresolved question or an unapplied correction. Global settings stay unchanged. |
| `/optimize decisions` | Lists confirmed decisions with their id, status (active/replaced), source question, choices, raw answer and resolved choice. The original is shown as the always-applicable `사용자 원문` ("the user's original"). |
| `/optimize correct <id> <text>` | Replaces one active decision with the given text. It changes state only and calls no model; `/optimize retry` applies it. At the round limit, use `/optimize more` to approve 5 rounds and then retry. |
| `/optimize undo` | Restores the preceding successful round: draft, change note, question, choices, dialogue and decision state come back in one state-only transition. It is refused while generating, transferring, sending or while a choice dialog is open. Only the latest five successful rounds are kept in memory, so there is nothing before the first success or an evicted round; a later successful refine branches with a fresh id. It calls no model and keeps usage, round count and the approved round limit; the prompt box is untouched (the person still accepts and presses Enter). |
| `/optimize show [draft\|original\|previous]` | Shows a stored text in full. The default is the current draft; `original` shows the user's original and `previous` shows exactly the preceding successful round that undo would restore. Everything is read from the stored state, never from freshly typed prompt-box content. |
| `/optimize diff [original\|previous]` | Shows the changes between the current draft and the original (default) or the preceding successful round as a one-column `-`/`+` comparison. A comparison longer than 80 lines fills the window with the changed (`-`/`+`) lines first and keeps unchanged context lines only in the space left; the omitted count is summarized as `… 외 n줄 요약 생략` ("n more lines omitted from the summary"). The heading's added/removed counts always describe the whole comparison, not the kept window. The full texts are available through `show original`/`show previous` and `show`. |
| `/optimize sources` | Shows the confirmed decisions with their sources and the repository evidence (paths and excerpts) the collector actually read and selected. The whole draft and change note are always labeled `미확정 제안` ("unconfirmed proposal"): matching an evidence sentence is not user agreement. |
| `/optimize cancel` | Cancels the improvement job and restores its stored original to the prompt box. Separately written new input is protected (based on observed edits). |
| `/optimize status` | Shows the configuration, the current stage, and this session's usage. It includes `옵티마이저 모델:` (optimizer model), `모델별 지침: 켜짐`/`꺼짐(공통 지침만 사용)` (model-specific guidance on/off, off keeps common guidance only), and the target model applied to the last optimization (5.4). The `그대로 보내기:` line reads `그대로 보내기: 맨 앞에 ">> " 입력(ctrl+u로 해제)` when a trigger string is set and `그대로 보내기: 꺼짐` when it is empty, and adds `옵티마이저 끔 모드: 켜짐 (다음 제출은 그대로 전송)` while the mode is on. The `붙여넣기 그대로 보내기:` line reads `붙여넣기 그대로 보내기: 켬 (붙여넣기·외부 앱 입력만으로 채운 프롬프트는 다듬지 않음)` when on ("sending pastes as-is: on — a prompt filled only by a paste or another app's input is not refined") and `붙여넣기 그대로 보내기: 끔` when off. The next line, `최근 제출 분류:`, shows the verdict of the last composer submission classified in this run (`최적화 대상 (auto|prefix)` "optimization target (auto|prefix)", `보완 답변` "refinement answer", `진행 중 작업 우선` "the job in progress takes priority", `원문 우회` "original bypass", `복원 초안 우회` "the restored draft takes priority", `원문 통과 (사유)` "passed as original (reason)") and the input distinction (`직접 입력` "direct input", `붙여넣기 자리표시` "paste placeholder", `키 없는 긴 삽입` "key-less long insert", `입력 이벤트 없음` "no input events", `입력 관찰 (직접 입력·붙여넣기 신호 없음)` "input observed (no direct-typing or paste signal)", `기록의 기존 판정 (처음 사유)` "verdict recalled from history (original reason)"), and appends the recovery hint `직접 최적화: /optimize -- <원문>` ("optimize this input directly: /optimize -- <original text>") for a submission sent as is because it was estimated a paste or, in smart mode, was an exact approval/continuation (`원문 통과 (명확한 승인·이어가기)` — "passed as original (clear approval · continuation)"). If nothing has been classified yet the line reads `최근 제출 분류: 없음` ("none"), and an unknown input distinction reads `미확인` ("unverified"). The record keeps only the reason, never the original text. |
| `/optimize model <alias-or-id>` | Changes the optimizer model. |
| `/optimize -- <text>` | Starts improvement even for a sentence that begins with a reserved word. |
| `/optimize help` | Shows command help. |

- If it is not a reserved word (or is escaped with `--`), the entire argument is used as the improvement text. `on`/`off`/`accept`/`send`/`raw`/`cancel`/`more`/`status`/`decisions`/`help` accept no trailing text (`correct` takes the rest after the id as its new text): `/optimize send this prompt later` is now a usage error, and to improve that sentence use `/optimize -- send this prompt later` (previously the first word alone selected the command and the rest was dropped). Use `/optimize -- more ...` for a prompt starting with one of the new reserved words `more`, `decisions` or `correct`.
- `model` with no argument, or `correct` without both an id and text, returns a usage error.
- Calling `accept`/`send`/`raw`/`cancel`/`retry`/`more`/`decisions`/`correct` when there is no job in progress returns a single line `진행 중인 개선 작업이 없습니다. ...` ("There is no improvement job in progress. ...").
- **Confirmed-decision preservation**: only answers and choices the person authored become confirmed decisions in the ledger. Each entry keeps its `d1` … id, the question id, question and choices on screen, and the round at which it arrived; a correction records `supersedes` on a new entry and deactivates the replaced value. Model drafts, change notes and recommendations are not confirmed decisions. `/optimize decisions` shows the full history, while the next request's `<user_decisions>` carries only active decisions.
- **Visible request-limit refusal**: when the confirmed decisions and required input alone exceed the request limit (18,000 characters), no model is called. The plugin shows `확정 결정과 필수 입력이 요청 한도(18000자)를 초과했습니다. 결정을 정정하거나 새 작업으로 나눠 주세요. 모델은 호출하지 않았습니다.` and records the failed stage. Rounds, usage, limits, draft, dialogue and decisions are preserved, so `correct`/`cancel`/`accept` remain available, and `/optimize status` keeps the exact required/limit character counts and protected decision ids.
- The settings line in `/optimize status` keeps the configured `maxRounds`, while the active-job line shows its approved limit (for example, `5/10회`).
- The command hook returns only `{ text }` and never carries `context`. In other words, running the command itself does not put the optimizer dialogue into the main model/transcript.
- `send` and `raw` do not call `$.prompt.submit` directly inside the `command.run` hook. While the hook still holds the command turn the host refuses the submission (it would make the submission wait for the in-progress turn), so the command reserves the send with `$.clock.after(0)` and immediately prints `개선안 전송을 예약했습니다.` ("Reserved sending the improved draft.") or `원문 전송을 예약했습니다.` ("Reserved sending the original text."). If a job is in progress or there is no text to send, it does not reserve and prints the reason immediately. If the actual send later fails after the reservation, it is shown as a notification (toast).

These commands first pass through the `prompt.submit` classification as slash commands, and the `command.run` hook (`matcher: { command: 'optimize' }`) handles them.

### 4.7 Using it with long-term memory plugins

Long-term memory plugins such as claude-mem and OpenViking inject memory into a session through classic hooks (SessionStart/UserPromptSubmit/Stop). A submission this plugin intercepted, and the improvement dialogue, do not run those hooks, so the original text and the refinement dialogue are not recorded in that plugin's memory. The optimizer does not read the memory those plugins inject, nor send it to the optimizer model.

If you bring the improved draft over and press Enter, use `/optimize send|raw`, or send in the optimizer-off mode (4.5), UserPromptSubmit runs once with the final text, and the memory it injects at that point is included in the main request as usual (verified on Claude Code 2.1.286).

In the optimizer request, section tags such as `<context>` inside the context (snapshot) are replaced with `‹` (U+2039), so a string like `</context>` inside it cannot break a section boundary.

## 5. Configuration

The source of truth for configuration is `userConfig` in `plugin.json`, and the code's `DEFAULT_CONFIG` has the same defaults (`hooks/contracts.ts`).

| Key | Type | Default | Allowed range | Description |
|---|---|---|---|---|
| `enabled` | boolean | `true` | — | Whether to intercept eligible submissions |
| `modelGuidance` | boolean | `true` | — | Whether to detect the main session model and apply that model's add-on editing guidance. Off keeps the common guidance only (5.4) |
| `triggerMode` | string | `always` | `always` \| `prefix` \| `smart` | `always` improves every target submission, `prefix` only submissions that have the prefix, `smart` also passes only exact approval/continuation replies (`응`/`계속`/`진행해`) through as is (4.5) |
| `triggerPrefix` | string | `?? ` | reverts to the default in prefix mode when empty | Trigger prefix for prefix mode. Smart mode also recognizes the same prefix as an explicit improvement; when empty, smart mode's prefix shortcut is off |
| `rawPrefix` | string | `>> ` | — | Typed at the start of the prompt box, turns the optimizer-off mode on (an empty string disables it) |
| `uiMode` | string | `auto` | `auto` \| `pane` \| `composer` | `auto`·`pane` try the pane and fall back to prompt-box dialogue when it cannot be laid out; `composer` always uses the prompt box |
| `refinementLevel` | string | `deep` | `quick` \| `standard` \| `deep` | Refinement strength. `quick` tidies wording and asks only about major decisions, `standard` prioritizes decisions that change the outcome, and `deep` keeps the existing stepwise interview (5.5) |
| `model` | string | `sonnet` | non-empty string | Model alias/id used for the optimizer completions |
| `maxTokens` | number | `16000` | 128–32000 | Output cap for one completion (includes the model's thinking tokens) |
| `timeoutMs` | number | `120000` | 1000–300000 | Time limit for one completion (ms) |
| `maxRounds` | number | `5` | 1–5 | Initial round limit per job, including the initial generation. With an unresolved question or an unapplied correction, approval can extend that job by 5 rounds at a time |
| `contextTurns` | number | `4` | 0–8 | Number of recent user turns included in the context |
| `contextMaxChars` | number | `6000` | 0–8000 | Character budget for the context snapshot |
| `systemPromptFile` | string | `""`(none) | — | Optional extra system-instructions file; empty keeps the built-in prompt |
| `pasteBypass` | boolean | `true` | — | Whether a prompt filled only by a paste or another app's input (no key input) into an empty prompt box is sent as is instead of being refined (4.5) |

`auto` and `pane` for `uiMode` behave the same way: they try opening the pane first, and if it can be laid out they use the pane; otherwise they fall back to prompt-box dialogue. This matches the current description in `plugin.json` (`chooseUi` in `hooks/register.ts`).

> **Migration**: the `prompt-optimizer.memoryContext` setting, which used to let the optimizer read the long-term memory injected by other plugins, has been removed. If a value remains in your settings it is ignored without warning and can be deleted. There is no replacement setting that makes the optimizer read that memory again.

> **Refinement-level migration**: an existing configuration without `refinementLevel` is interpreted as `deep` without a warning. Neither existing users nor new installs get a silently changed refinement policy from updating alone. `quick` and `standard` apply only when the user explicitly selects them in `/config`.

### 5.1 `/config` rows

The `config.set` handler in `register.ts` handles keys starting with the `<plugin>.<key>` prefix, i.e. `prompt-optimizer.`. The `/config` menu shows the following rows.

```text
prompt-optimizer.enabled
prompt-optimizer.modelGuidance
prompt-optimizer.triggerMode
prompt-optimizer.triggerPrefix
prompt-optimizer.rawPrefix
prompt-optimizer.uiMode
prompt-optimizer.refinementLevel
prompt-optimizer.model
prompt-optimizer.maxTokens
prompt-optimizer.timeoutMs
prompt-optimizer.maxRounds
prompt-optimizer.contextTurns
prompt-optimizer.contextMaxChars
prompt-optimizer.systemPromptFile
prompt-optimizer.pasteBypass
```

Changing a value here is reflected in the base configuration, and any session-only override tied to the same key is cleared.

`claude plugin configure <plugin>` (present in the CLI help) also shows the option values and can save them with `--values-stdin`. However, its interaction with the `--plugin-dir` session-only loader must be verified separately.

### 5.2 Storage scope of `/optimize on|off|model`

- `/optimize on`·`off`·`model <id>` is first applied to the session override layer (`overrides` in `hooks/register.ts`) so it takes effect immediately, and once it passes validation it is saved to the persistent configuration with `$.config.set({ key: 'prompt-optimizer.enabled' | 'prompt-optimizer.model', value })` (`hooks/commands.ts`).
- On a successful save, `설정에 저장했습니다.` ("Saved to settings.") is appended to the result line, and the value is kept on the next run too.
- If the engine denies it (`deny`) or an exception occurs, `이번 세션에만 적용됨(<사유>)` ("Applied to this session only (<reason>)") is appended and it applies only to this session.
- Value validation is done with `validateConfigChange` before saving. If it is refused, only `...하지 못했습니다: <이유>` ("... failed: <reason>") is shown and nothing is saved.
- This save call does not go through the plugin's own `config.set` hook (that hook is for the `/config` menu), so the session override is kept as is.
- Changing the corresponding `/config` row directly changes the base configuration and removes the session override for that key.

### 5.3 Customizing the system prompt

- If `systemPromptFile` is empty, the built-in prompt (`BASE_SYSTEM_PROMPT` in `hooks/system-prompt.ts`) is used.
- If a file is specified, a leading `~` is expanded directly to `HOME` (with no shell execution) and the file is read with `$.fs`.
- At most the first 4000 characters are used; the excess is truncated and a warning is left.
- If the file is missing or cannot be read, it falls back to the built-in prompt and shows a `시스템 프롬프트 파일을 읽지 못해 기본 프롬프트를 사용합니다: <사유>` notification once for that job ("Could not read the system prompt file, so the default prompt is used: <reason>") (the file is read only once at job start, so the notification is also once per job).
- The extra instructions go under `[추가 지침]` ("[Additional instructions]"), and the role limits and JSON output contract (`[고정 계약]`, "[Fixed contract]") are always re-appended at the very end.
- Recommended location: `~/.claude/prompt-optimizer/system-prompt.md`.
- This file is read only once at the start of a job (workflow) and cached for that job. It is read again when a new job/session starts.

### 5.4 Model-specific prompting guidance

What the optimizer produces is **the user message to be sent to the main session model**; the `model` setting (default `sonnet`) is a separate model that edits that message. So the two are not confused, status labels the optimizer's own model `옵티마이저 모델:` (Korean for "Optimizer model:").

- **Re-read on every optimization.** Right before the request is assembled in every round — the first call, a retry, and a refinement (`retry`/`refine`) alike — it reads the main session model with `$.session.model()` and adds that model's short add-on guidance to the optimizer's system prompt. After `/model`, the next optimization reflects the new model. A draft already placed in the prompt box is not rewritten automatically.
- **If the model cannot be read within 500 ms or the read fails**, only the common guidance applies and the optimization proceeds as usual. Timeout, rejection, a synchronous throw, an empty value, and a missing port all fall back to common and never become an optimization failure or a change to the existing model settings.
- **The optimizer's own model and effort do not change.** `model` (default `sonnet`) and effort `low` stay as they are, and `/optimize model` changes only the optimizer model. The main conversation and the main model settings are untouched. There is no effort-based branching (the plugin cannot read the current effort).
- **Only what takes effect as request wording is distilled.** API/harness settings such as effort, thinking, and max_tokens are excluded from the guidance; only the parts expressible as the request's goal, scope, and completion criteria are kept.

**Supported models**

The raw string from `$.session.model()` is preserved exactly; only a lookup copy is trimmed, lowercased, and stripped of a single trailing `[1m]` and a single trailing `-YYYYMMDD` date. Model-specific guidance is used only when the whole string matches the allowlist exactly; partial matches never map (`hooks/target-model.ts`).

| Model ID | Applied profile |
|---|---|
| `claude-fable-5-2`, `claude-mythos-5-2` | `fable-5-2` |
| `claude-fable-5-1`, `claude-mythos-5-1` | `fable-5-1` |
| `claude-fable-5`, `claude-mythos-5` | `fable-5` |
| `claude-opus-5-6` | `opus-5-6` |
| `claude-opus-5-5` | `opus-5-5` |
| `claude-opus-5` | `opus-5` |
| `claude-opus-4-8` | `opus-4-8` |
| `claude-sonnet-5-6` | `sonnet-5-6` |
| `claude-sonnet-5-5` | `sonnet-5-5` |
| `claude-sonnet-5` | `sonnet-5` |
| `claude-haiku-5-5` | `haiku-5-5` |
| Haiku 4.5 (`claude-haiku-4-5-...`), every other model, alias-only values (`opus`, `sonnet`, …) | `common` (common guidance only; Haiku 4.5 stays here) |

- `[1m]` and date suffixes are ignored. For example, `claude-opus-5-5[1m]` and `claude-opus-5-5-20260901[1m]` → `claude-opus-5-5`.
- A version-less alias, a new version outside the allowlist, an empty value, or a non-string value uses the common guidance. It never falls back to a nearby version.
- IDs returned by other providers such as Bedrock, Vertex, and gateways have not been observed, so they use the common guidance.

**Status display**

`/optimize status` does not read the current model at query time; it shows only the detection result applied to the last request actually sent. Example values of `마지막 최적화 대상:` ("last optimization target"):

```text
아직 감지하지 않음
claude-opus-5-5[1m] · 적용: opus-5-5
미확인 · 적용: common (timeout)
감지 생략 · 적용: common (disabled)
```

- `아직 감지하지 않음` ("not detected yet"): no optimization has been detected or sent in this session yet (including session start/reset).
- `<raw> · 적용: <profile>` ("applied: <profile>"): detection succeeded. When it is `common`, the reason is shown too, as `· 적용: common (<reason>)`.
- `미확인 · 적용: common (<reason>)` ("unconfirmed"): the value could not be read (timeout, error, …) and the common guidance was applied.
- `감지 생략 · 적용: common (disabled)` ("detection skipped"): `modelGuidance` is off, so no lookup was made at all.

Right after a setting change, the current toggle and the last round's applied value can differ; the `마지막 최적화 대상` ("last optimization target") label keeps them distinct.

**System prompt assembly order**

`composeSystemPrompt` in `hooks/system-prompt.ts` assembles the final text in this order.

1. The selected refinement level's built-in prompt (which carries that level's editing guidance and round policy). `deep` is byte-for-byte identical to the existing `BASE_SYSTEM_PROMPT` (5.5).
2. The target model's add-on block — omitted when the profile is `common`. Its heading names only the code-defined profile, e.g. `[대상 모델 편집 지침: opus-5-5]` ("[Target-model editing guidance: opus-5-5]"); no raw model string is added.
3. The user's extra instructions (`systemPromptFile`, 5.3) — added under `[추가 지침]` ("[Additional instructions]") only when non-blank after trimming.
4. The fixed contract (`[고정 계약]`, "[Fixed contract]") — always last. It restates the role limits and the JSON output contract, and no additional instruction can override it.

Turning `modelGuidance` off still keeps the common editing guidance, and the fixed contract is always appended last.

**Sources**

- The recommendations in [Anthropic's prompt engineering best practices](https://platform.claude.com/docs/en/build-with-claude/prompt-engineering/claude-prompting-best-practices) and the per-model pages (Fable, Opus, Sonnet, Haiku) were distilled into request wording. The source text is not downloaded at runtime or included in the repository.
- The request classification, the four-field goal/context/scope/done-criteria structure, and the idea of resolving referents came from the `fable-prompt` skill in [oh-my-fable](https://github.com/Junhan2/oh-my-fable) (MIT). That skill's "execute after improving" procedure and its rule of copying the blocks verbatim are not adopted.
- Requirements clarification draws on [grill-me](https://github.com/mattpocock/skills/blob/main/skills/productivity/grill-me/SKILL.md), [grill-with-docs](https://github.com/mattpocock/skills/blob/main/skills/engineering/grill-with-docs/SKILL.md), and [grilling](https://github.com/mattpocock/skills/blob/main/skills/productivity/grilling/SKILL.md): decision dependencies and the distinction between discoverable facts and user choices. This adaptation uses one question in the existing UI and a bounded read-only snapshot instead of a full frontier of questions and sub-agent exploration.
- Terminology and decision rationale draw on [domain-modeling](https://github.com/mattpocock/skills/blob/main/skills/engineering/domain-modeling/SKILL.md), the [ADR format](https://github.com/mattpocock/skills/blob/main/skills/engineering/domain-modeling/ADR-FORMAT.md), and the [glossary format](https://github.com/mattpocock/skills/blob/main/skills/engineering/domain-modeling/GLOSSARY-FORMAT.md). Agreed terms and significant trade-offs go in the draft; these skills are not executed and document files are not created automatically.

### 5.5 Refinement levels

`refinementLevel` sets the requirements-refinement strength for a job. It is separate from the model, max tokens, max rounds, and timeout; changing the level neither uses a new model nor changes the round limit automatically.

| Value | Policy | Question rule |
|---|---|---|
| `quick` | Preserves the original language, goal, scope, work type, constraints, and every target while tidying wording and constraints. Never expands into implementation structure, architecture, or a checklist. | Confirms only the decision that actually changes the outcome, scope, API contract, or safety as the single most important question. Every other detail stays in the draft as undecided or proposed. |
| `standard` | Concretizes around the outcome, scope, interface, input/output, error contract, and comparison baseline. | Asks about the user decisions that change those contracts one at a time in dependency order. Facts discoverable in the repository or checkable by the execution agent are never asked and are recorded as investigation items; optional naming/format/sort/rounding details are asked only when explicitly required or contract-affecting. |
| `deep` | Keeps the existing policy. While rounds remain it asks about the undecided choices the user must make, step by step, and leaves them in the draft even on the last round. | Same as the current behavior (default). |

- **The default is `deep`.** Existing settings without a value and new installs keep the current behavior. An invalid value falls back to `deep` with a warning, and a rejected `/config` change during a run keeps the previous value.
- **It applies from the next round.** The configuration is read and the request assembled at the start of a round, so changing the value while generating does not alter a request already sent; the next round uses the new level.
- **`question` being `null` does not mean every detail is agreed.** Each level leaves unanswered decisions in the draft as undecided or proposed and never invents an answer when the rounds reach 0.
- **Round extension follows the existing user-approval flow.** No automatic send, send button, or automatic round increase is added.
- **Status**: the `보완 수준:` line of `/optimize status` shows the current selection among `quick (빠른 정리)`, `standard (일반 보완)`, and `deep (심층 구체화)`.
- **Semantic evaluation is separate.** Comparing the actual question counts and draft quality per level for the same input is done by a #37 evaluation run or a separately approved real-model smoke, not by the mock tests. The deterministic tests verify only policy assembly, the configuration path, and draft retention; the comparison procedure is in section 4 of `docs/smoke.md`.

## 6. Cost and privacy

- **Call count**: exactly one `$.model.complete` per round. A job starts with a `maxRounds` limit (default 5). If an unresolved question or an unapplied correction remains at the limit, each explicit approval adds 5 rounds to that job only. Approval itself does not call the model; subsequent answers, refinements and correction applications incur additional calls and cost. There is no automatic retry, higher-model fallback, or fork.
  - However, even if the plugin calls once, **the engine's API client can retry the same request itself on 5xx errors**. In local mock API verification (2.1.285), a single HTTP 500 produced 3 requests (1 initial + 2 retries). `$.model.complete` has no retry option, so the plugin cannot turn it off. In the same verification, a response delay (15 seconds) was aborted after `timeoutMs` (12 seconds) and the original text was restored. It was not checked whether retries are included within the timeout.
- **Default parameters**: model `sonnet`, effort `low` (fixed), `maxTokens 16000`, `timeoutMs 120000`. Current models always think, and those tokens count toward the output cap, so the limits leave room for the draft of a long request to finish. They are only caps and do not raise usage for short requests. Previously saved settings keep their values: if you saved `2048` or `30000` yourself, raise them in `/config`. To keep the 0.22.x limits, explicitly set `maxTokens=2048` and `timeoutMs=30000`. To retain the 0.4.x defaults, explicitly set `prompt-optimizer.model=haiku`, `maxTokens=1024`, `timeoutMs=12000`, and `maxRounds=3` in `/config`.
  - In the real-model semantic evaluation (`docs/smoke.md` §2.2), `haiku` asked the user for facts the repository holds, invented call sites without evidence, and still asked a question on the last round, so the default moved to `sonnet`. `sonnet` answers more slowly per round (with the current guidance, evaluation median about 11 seconds, at most about 16) and uses more output tokens, so it costs more. The reply JSON first names the request's language (`lang`) and a per-target, per-action status list for the original (`checks`) before the draft, which improves accuracy; both values are discarded but still count as output tokens. To favour speed and cost, switch with `/optimize model haiku`.
- **Request composition**: `<context>` + `<original_prompt>` + (if present) `<user_decisions>` + `<pending_question>` + `<current_draft>` + `<dialogue>` + `<instruction>` + `<refinement_round>` + the JSON output instruction. `<user_decisions>` sits outside the cached context+original prefix and carries only active decisions with their question and choices. If the full prompt + system exceeds 18000 characters (`MAX_REQUEST_CHARS`), older dialogue, the context tail, and then the previously generated draft are reduced. The original, active decisions and required input are preserved; when the protected content alone exceeds the budget, no model is called and the limit notice in 4.6 is shown.
- **Prompt cache (2.1.292 or newer)**: on a supported version the whole `system` and the `<context>`–`</original_prompt>` front of the prompt are sent as `cache: true` text blocks, giving two breakpoints (`hooks/model.ts`). When a job's refinement rounds continue within 5 minutes, that part is read from the cache (`usage.cache_read_input_tokens`); writing it fresh is counted in `cache_creation_input_tokens`. It is not cached below the model's minimum cache length. When the version cannot be read or is below 2.1.292, the request goes as the previous plain string without cache marks, and a one-time notice is shown per controller (`hooks/controller.ts`; the decision is in `hooks/engine-version.ts`). Cache tokens appear in `캐시 읽기`/`캐시 쓰기` ("cache read"/"cache write") of `/optimize status` and in the pane header's token total.
- **System-guidance caps**: 2400 characters for common guidance, 800 for one model's add-on, 1300 for the base prompt excluding common guidance, 700 for the fixed contract, and 200 for headings/separators give a system cap of 5400 without an extra file. With up to 4000 characters from the extra-instructions file, the overall system cap is 9400 (`GUIDANCE_SYSTEM_MAX_CHARS`). These character budgets make room for requirements clarification; effort `low` and the current completion and model-detection timeouts remain unchanged.
- **Preparation time limits**: context, system instructions and the version check share one preparation budget (5000 ms total) before any model call. Each ordinary read/getter is capped at 500 ms, repository evidence keeps its 2000 ms cap, and target-model detection keeps its 500 ms cap, all within the remaining overall budget. Only sections that finish in time are used. Context/instruction fallbacks are announced once in the round that fell back, and a version delay once per controller, using one of `준비 시간 제한으로 일부 문맥을 생략했습니다.`, `시스템 지침 준비가 지연되어 기본 지침을 사용합니다.`, or `버전 확인이 지연되어 프롬프트 캐시 없이 동작합니다.` When a section is skipped because of a read error or an unavailable host timer rather than a timeout, the neutral notices `일부 문맥을 읽지 못해 생략했습니다.` and `시스템 지침을 읽지 못해 기본 지침을 사용합니다.` are used instead, so no time limit is claimed. `contextMaxChars=0` starts no conversation/location/rule collection, and `contextTurns=0` skips only the conversation. User cancellation settles the preparation wait immediately but does not abort the host's read I/O itself, so a late result never reaches the cache, UI or the next job. `timeoutMs` keeps its existing meaning: it applies to one model completion after preparation finishes, and no setting key or migration is added. Perceived duration also includes composer reads/writes and model execution, so 5000 ms + `timeoutMs` is not an overall SLA.
- **Context limits**: from the most recent `contextTurns` (default 4) user turns, newest first, at most 8 messages/4000 characters, 1200 characters per message (with `[중략]`, "[omitted]", in the middle), 1200 characters of project rules, 400 characters of cwd/repo, 400 characters of tool names, and 6000 characters total (`contextMaxChars` default). When the total budget is exceeded, older conversation is reduced first. With repository evidence present and enough room, up to two recent messages (500 characters each) are preserved by reducing the tool tails after rules and evidence. For rule files, only the candidates `root/CLAUDE.md`, `root/.claude/CLAUDE.md`, `root/AGENTS.md`, `cwd/CLAUDE.md`, `cwd/AGENTS.md` are read, and any over 256 KiB is skipped.
- **Repository evidence**: excerpts with paths from relevant source, documentation, glossaries, ADRs, and package scripts join the context. Collection uses `$.fs.list/stat/read`; older hosts and read failures fall back to the available context. The snapshot is collected once per job, within `contextMaxChars` (default 6,000) minus the 1,000-character follow-up reserve (5,000), with initial project excerpts limited to 2,000 of the 3,000-character project budget (the remaining 1,000 is the follow-up reserve).
  - Reads are limited to 120 directories and 240 files, 256 KiB per file, 6 MiB in total and 2 seconds; code files containing the request's rarer words are excerpted first. The excerpt sent to the model stays the same length however much is read. Hidden, dependency, and build directories, sensitive filenames, symlinks, and paths outside the project are excluded. `contextMaxChars=0` also disables repository evidence and the follow-up refresh. Partial excerpts cannot establish that an omitted feature does not exist.
  - **Follow-up refresh**: a fresh refinement or retry answer triggers at most two extra bounded scans per job (60 directories, 100 files, 240 stats, 2 MiB total, 1 second) only when it names a new target: a safe relative path, a code-shaped or backtick-quoted identifier, a known alias concept, or a Hangul noun directly followed by 기능/화면/모듈/대상/처리. Choice or style answers, repeated aliases, and concepts the initial scan already searched never scan. Results join as a `<repository_followup>` block without cache marks inside the reserved 1,000 characters; the fixed snapshot and cache prefix are never rewritten. The full contract is in `docs/search-evidence.md`.
- **Tool results and image transcripts are not sent.** Recent tools contribute names only. Selected repository file contents are sent to the optimizer model within the evidence budget above.
- **There is no separate model call to summarize the context.**
- **No disk storage (plugin state)**: prompts, context, dialogue, bypasses, and usage are only in plugin memory, and the plugin does not write them to files or `$.store`.
- **Transcript rows from composer notifications**: in composer (prompt-box dialogue) mode, the improved draft, optimizer messages, errors, and notifications are emitted as `$.ui.log` notifications, so the host may record them as notification rows in the session transcript file. This is not a dialogue sent as main-model input, and pane mode uses only `$.ui.invalidate`/`$.ui.toast` instead of `$.ui.log`, so it uses only local state (`hooks/ui/present.ts`).
- **No monetary display**: only token usage is shown (the pane header total, and the session total in `/optimize status`). Prices are not fixed. The 0 in a cancel response is "returned usage" and does not guarantee a final provider charge of 0.

## 7. Limitations

- **Attachments (images/audio/documents)**: submissions with attachments are not intercepted. The engine handles them by their original path.
- **In-progress turns and waiting submissions**: submissions where a turn is running or that enter the engine queue as waiting (`turnId` set, or `wait === true`) are left to the main session's queue as is and are not intercepted (4.5).
- **Slash commands and shell input**: input starting with `/` or `!` is not intercepted (commands are handled by `command.run`).
- **Overly long originals**: if the original exceeds 6000 characters (`MAX_ORIGINAL_CHARS`), it is passed through without improvement.
- **Conservative smart-trigger boundary**: smart mode passes an input through only when its whole text — apart from leading/trailing Unicode whitespace as removed by `String.prototype.trim()` (this includes U+FEFF and U+00A0) — exactly equals one of `응`, `계속`, `진행해`. Punctuation (`응.`), other languages (`네`, `yes`), variants (`계속해`), and any other character mixed in — emoji, code, quotes, or characters `trim()` does not remove such as the zero-width space U+200B — prevent the bypass and the input is refined. This is the deliberate choice that missing a pass (one unnecessary optimization) is safer than passing wrongly (losing a new requirement); widening the list needs its own fixtures and review. With smart mode off (`always`, the default) this pass rule never applies.
- **Context loss on explicit send (Mod hooks only)**: `/optimize send` and `/optimize raw` call only `$.prompt.submit({ text, asUser: true })`. The engine's `PromptSubmitArgs` has no `context` field, so blocks that a Mod hook above this plugin may have attached with `context` on the initial submission are not re-attached on an explicit send. Classic hooks (settings/plugin `hooks.json`), by contrast, run again on an explicit send, so the long-term memory injection is kept (verified on 2.1.286). The default path, where the user restores to the prompt box and presses Enter themselves, is unaffected (that path sends the final text the user put in the prompt box, not the original submission context).
- **Cancel refusals**: cancel is refused while already transferring to the prompt box (`transferring`) or while sending (`sending`) (respectively `입력창으로 옮기는 중이라 취소할 수 없습니다`, "Cannot cancel while transferring to the prompt box", and `전송 중이라 취소할 수 없습니다`, "Cannot cancel while sending"). At the points where an in-progress call is aborted (`collecting`/`generating`/`reviewing`/`failed`), cancel works normally.
- **Stale detection in optimizer-off mode**: if the prompt box changes through a path that does not raise `prompt.edit` (history navigation with ↑↓, Esc), the mode is released on the next edit. Pressing Enter before that can send with the mode still on (4.5).
- **False positives in sending pastes as-is**: an input method that commits 8 or more characters at once (for example committing a Japanese IME conversion), or key repeat and macros, can be mistaken for a paste and sent as is without being refined. A short paste under 8 characters counts as typing and is refined as usual (conversely, a short paste and a fast-typing burst cannot be told apart with the current signals). A submission with no input event at all, such as Enter right after a paste, reads as a paste no matter what. Recalling history with ↑ produces no edit event, so it looks like a paste; recalling a text you sent earlier in the same run follows the verdict it got then (a prompt you typed is refined, a paste-only prompt is sent as is), while history from before a Claude Code restart, or a text this run never sent, is sent as is. This verdict memory lives only inside the Claude Code process. Turn it off with `pasteBypass=false` (4.5). The verdict reason can be checked on the `최근 제출 분류:` line of `/optimize status` (4.6), and that record keeps no original text. Synthetic fixtures and mock tests verify only the documented event shapes, so they do not claim misclassification is gone for real input-method·terminal combinations; the remaining verification follows the manual procedure in `docs/smoke.md` section 4, and until its results arrive the threshold 8 and the defaults stay unchanged.
- **Closing the pane = cancel**: pressing Esc/closing in the pane (origin `person`) cancels the job in progress and restores its stored original to the prompt box. This works after the box has been cleared or while intercepted original/refinement text remains; a separately written new draft is protected (based on observed edits). Esc in a question or round-approval dialog closes only that dialog and keeps the job active.
- **Restore conflict protection (based on observed edits)**: a restore closes the pane, reads the box, then replaces it with a separate `prompt.fill`. This plugin stops the fill when it has observed, in that window, a completed `prompt.edit`, another plugin's `prompt.fill`, a changed autocomplete display, or a session/workflow change. It then refuses with `draft-conflict` (input changed) or `stale-owner` (ownership lost), and a refused fill issues no bypass. A conflict observed after the fill was dispatched cannot be undone: the host may already have overwritten the box, and the plugin never attempts a compensating fill. Instead it revokes only the bypass derived from that restore and logs the whole captured text through `ui.log` for manual copying (`복원 중 감지한 입력입니다. 필요한 내용을 복사하세요:`); an empty string is preserved as a real deletion. The text the restore meant to place (the refined draft or the original) is logged too (`입력창에 넣지 못한 내용입니다. 필요하면 아래 텍스트를 복사해 사용하세요:`, "this could not be placed in the prompt box; copy the text below if needed"), also when the fill is refused or throws, so a refinement is never lost. The box echoing the text being restored (an autocomplete display or a completed edit of exactly that text) and the user's own Enter that submits that restored text are not input changes; when the submit comes first the restore ends quietly with no conflict notice. It is unknown whether the host offers a conditional fill, and input arriving between the last synchronous check and the fill commit cannot be stopped when it was not observed or its event never arrives. The read/edit/fill commit order on a real terminal, IME, long paste, history navigation and session changes remain manual verification items.
- **Bypass lifetime**: a bypass issued by a restore expires after 10 minutes and is consumed only once. It is compared in the form the CLI submits (surrounding whitespace trimmed, line endings unified). An original cancelled with `Esc` or `/optimize cancel`, or put back after its first round failed, is likewise sent as is the next time that same text is submitted, once, even when it contains a paste whose restore was refused or shows as a paste chip (`원문 통과 (취소·실패로 되돌린 원문)` — "passed as original (original restored after a cancel or failure)"). Separately, a refined draft this session put in the prompt box or sent (the last 20, in memory only) is sent as is when submitted again, even after its bypass was consumed, expired or changed (`최근 제출 분류: 원문 통과 (이미 다듬은 개선안)` — "passed as original (already-refined draft)"); use `/optimize -- <text>` to refine it again. The memory is cleared on session start/end. If the user edits, it follows the edited text; if the prompt box is cleared, it is invalidated. If another plugin fills the prompt box, the bypass follows that new text (so it no longer has effect on the original improved draft) and the next Enter is not intercepted, sending that text instead.
- **Composer notifications may remain in the transcript**: in composer mode, the improved draft and messages go out as `$.ui.log` notifications, so the host may save them as notification rows in the session transcript file. Such a row is recorded with the shape `type: "system"`, `subtype: "informational"`, `isMeta: false`, and no role (measured). It does not affect transcript parsers that select user messages only (for example a memory plugin's Stop hook), but a parser that filters on `isMeta` alone can include this row. The improvement dialogue in pane mode does not remain in the transcript (measured). It is not sent as main-model input, and pane mode does not use this path.
- **No classic-hook load note in a managed environment**: this plugin registers no classic hooks (`classic.SessionStart`/`classic.UserPromptSubmit`). So the `Its hooks on classic.SessionStart, classic.UserPromptSubmit do not run here…` note that used to appear at load in an organization-managed Claude Code no longer appears (measured on 2.1.300, in an isolated environment with managed settings).
- **Usage is memory-only**: this session's usage is only in plugin memory (`RuntimeState.usage`) and is not saved to `$.store`. It disappears when the session ends.
- **System prompt file fallback notification**: if `systemPromptFile` cannot be read, a `시스템 프롬프트 파일을 읽지 못해 기본 프롬프트를 사용합니다: <사유>` notification ("Could not read the system prompt file, so the default prompt is used: <reason>") is shown once for that job, and the built-in prompt is used.
- **The real effect of the model-specific guidance is unverified**: whether the guidance improves the actual model response depends on the model's response. There is no automated quality evaluation in this repository; the tests guarantee only the normalization, selection, and assembly contract (5.4).
- **500 ms model-detection limit**: reading the main session model must finish within 500 ms (`TARGET_MODEL_TIMEOUT_MS`). If it does not, that round uses only the common guidance and the optimization continues. The `마지막 최적화 대상` ("last optimization target") in `/optimize status` is the last request actually sent, not the current model at query time.
- **Provider-specific model IDs**: ID formats returned by other providers such as Bedrock, Vertex, and gateways have not been observed, so only the common guidance applies.
- **Mod API contract can change**: the generated declaration still says `EARLY ACCESS: this surface may change between releases without notice`, so the contract can change (there is a return-shape change history from 2.1.277 → 2.1.285; in 2.1.292 the `prompt`/`system` fields of the `$.model.complete` request widened to `string | readonly ModelTextBlock[]` for prompt caching — this plugin sends that block shape with `cache: true` on 2.1.292 or newer, and the previous string when the version is below that or cannot be read (section 6)). After a CLI update, regenerate the types and verify with `npm run typecheck`.
- **Organization-managed policy (`allowManagedModsOnly`)**: when this policy is on, only Mods managed by the organization are loaded, so this plugin is not loaded (CLI message: "mods are limited to your organization's by policy (allowManagedModsOnly); … was not loaded").
- **Real terminal screen verification status**: pane layout, focus, option buttons (`a`–`d`), and the original toggle were verified on an actual Claude Code 2.1.292 terminal on 2026-10-07 (120×40 dock, 80×24 inline; `docs/smoke.md` procedure). As of the same time, `desktop`, `vscode`, mobile apps, other terminals/themes, screen readers, and the real composer screen are outside that capture scope and remain **unverified**. The automated tests guarantee only the contract on the mock engine.

## 8. Development

```bash
npm ci
```

Type declarations are generated by the CLI into `.claude-plugin/types/` when it loads the Mod. This also creates `claude-code/`, `claude-code-tools/`, `claude-code-mcp/`, and `tsconfig.json` there. This folder is gitignored and is not committed. If it is still missing, generate it once with the following command that the typecheck script points to (`scripts/check-types.mjs`):

```bash
claude --plugin-dir . -p "type generation" \
  --setting-sources "" --strict-mcp-config --mcp-config '{"mcpServers":{}}'
```

This command makes one short model call through `-p`, so it uses a little of your account usage. A normal interactive session opened with `--plugin-dir .` writes the same declarations.

Check commands:

| Command | What actually runs | What it does |
|---|---|---|
| `npm run typecheck` | `node scripts/check-types.mjs` | Checks that the generated types exist, then runs `tsc -p tsconfig.json` |
| `npm test` | `claude plugin test .` | Runs the Mod tests (no API cost, mock engine) |
| `npm run validate` | `claude plugin validate .claude-plugin/marketplace.json && claude plugin validate .claude-plugin/plugin.json` | Validates the marketplace, manifest and hooks |
| `npm run check:package` | `node scripts/check-package.mjs` | Checks that no generated types/references/official declarations are among the tracked files |
| `npm run version:bump` | `node scripts/bump-version.mjs <major\|minor\|patch\|X.Y.Z>` | Bumps the version in all three files (`plugin.json`, `package.json`, `package-lock.json`) together and prints the new version |
| `npm run check:version` | `node scripts/bump-version.mjs --check` | Checks that the three files' versions agree |

**PR checks**

`.github/workflows/pr-checks.yml` runs these independent checks on pull requests to `main` and on manual dispatch (`workflow_dispatch`): `version` (version agreement), `package` (no generated types or references among tracked files), `validate` (marketplace, manifest and hooks), and `test (cli 2.1.292)`/`test (cli 2.1.304)` (mock tests on the minimum supported and current verified CLI). The CLI versions are written once in the workflow `env`. `test (cli latest)` is an exploratory job that tracks the newest CLI; it uses `continue-on-error` and is not required.

PR CI does not run `typecheck`: generating the declarations in `.claude-plugin/types/` requires a real model call (see the `scripts/check-types.mjs` note above). No typecheck check run is created; instead, the final step of the `package` job records the omission in its job summary and a warning annotation. PR CI also never runs real-model semantic evaluation. The workflow uses only `contents: read` and no secrets. Whether to make these checks required is decided separately in repository settings.

File structure:

```text
.claude/
  skills/
    release-label/
      SKILL.md         # the Claude Code skill that picks the release label
.claude-plugin/
  plugin.json          # manifest: name and the 14 userConfig keys
  marketplace.json     # Marketplace definition (name, owner, plugins)
  types/               # generated by the CLI, gitignored, do not commit
.github/
  workflows/
    pr-checks.yml      # PR: version, package, manifest and mock-test matrix (read-only)
    version-bump.yml   # bumps, commits and tags after a merge to main
hooks/
  hooks.json           # {"modules":["./register.ts"]}
  register.ts          # assembly: config resolution, 6 events + UI/command wiring
  contracts.ts         # shared types and constants (defaults, ranges, caps)
  config.ts            # option normalization, reading systemPromptFile
  eligibility.ts       # submission classification rules
  context.ts           # context snapshot collection
  model-guidance.ts    # common and per-model editing guidance strings
  system-prompt.ts     # built-in prompt + fixed contract
  target-model.ts      # main model string → guidance profile normalization
  resolve-target-model.ts # 500 ms bounded target-model lookup (common on failure)
  model.ts             # single-completion request/response mapping
  state.ts             # pure reducer
  decisions.ts         # decision ledger, source and correction helpers
  revisions.ts         # successful-round snapshots and undo helpers
  draft-diff.ts        # one-column draft comparison (line-based, bounded LCS)
  delivery.ts          # prompt-box restore (prompt.fill) and explicit send (prompt.submit)
  controller.ts        # improvement dialogue controller
  commands.ts          # /optimize parsing and dispatch
  decision-view.ts     # read-only `/optimize decisions` output
  review-view.ts       # read-only `/optimize show`·`diff`·`sources` output
  ui/
    register.tsx       # ui.render/press/input/close hooks
    present.ts         # composer status/log display
    ui-ports.ts        # pane arguments and UI boundary types
tests/                 # per-module unit tests, UI tests, smoke tests
scripts/
  check-types.mjs
  check-package.mjs
  bump-version.mjs     # bump the version, or check agreement with --check
docs/
  DESIGN.md            # the design document
  smoke.md             # manual and verifier smoke procedure
tsconfig.json          # extends .claude-plugin/types/tsconfig.json
```

Rules:

- The official type declarations in `.claude-plugin/types/` are under Anthropic's proprietary license, so they are not committed to the repository (enforced by `.gitignore` + `scripts/check-package.mjs`).
- Reference folders, official examples, and official `.d.ts` files are likewise not copied and committed.

### 8.1 Versioning and releases

When a PR is merged into `main`, the `Version bump` workflow (`.github/workflows/version-bump.yml`) runs, bumps the version in `.claude-plugin/plugin.json`, `package.json`, and `package-lock.json`, and pushes a `chore(release): vX.Y.Z` commit and a `vX.Y.Z` annotated tag to `main`.

| PR label | Level |
|---|---|
| `semver:major` | major (milestone releases like v1/v2; only when the user asks) |
| `semver:minor` | minor |
| (none) | patch |
| `skip-release` | no bump (docs/CI-only PRs, etc.) |

- For that reason, do not edit the version value in a PR. The workflow bumps it after the merge.
- Claude Code identifies plugin updates by the version in `plugin.json`, so the version must change for users to get the new code with a `/plugin` update.
- The PR label is chosen by the Claude Code `release-label` skill (`.claude/skills/release-label/SKILL.md`): it reads the change, creates the `semver:`/`skip-release` labels when missing, and applies one of major, minor or skip-release to the PR (no label for a patch).
- Incompatible changes (renamed config keys, changed defaults, changed prefix meanings, etc.) also go to minor, with a migration note in the PR body and README (how to keep the previous behavior).
- The manual commands are `npm run version:bump -- <major|minor|patch|X.Y.Z>` (updates all three files at once and prints the new version) and `npm run check:version` (checks that the three files agree).
- It uses the `pull_request` `closed` event and checks out the merged `main`, never the PR head. A fork PR gets a read-only token and cannot bump the version (the workflow fails), so its change is released with the next merged PR from this repository. Pick that PR's label with the fork PR's change in mind.

## 9. License

This repository is under the MIT License. See [LICENSE](LICENSE).
