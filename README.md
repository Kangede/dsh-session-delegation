# Session delegation

Adds nine tools that let one session start and drive other sessions:

| Tool | What it does |
|---|---|
| `session_create` | Creates a session in a workspace (or a directory, which becomes a workspace) and optionally sends it a first task. Returns the `sessionId`. |
| `session_delegate` | Sends a task to an existing session: `queue` after its current turn, or `steer` at the next step boundary of the running turn. |
| `session_wait` | Waits until a session stops working or needs input, and returns its assistant messages from a cursor. |
| `session_progress` | Reads what a session is doing right now without waiting: state, turn and step, queued tasks, recent committed activity, and any question or approval it is blocked by. |
| `session_transcript` | Reads the committed transcript of one turn or the last few turns, including the text written between tool calls and, on request, the model's reasoning blocks. |
| `session_answer` | Answers a question a session is waiting on, using the `callId` and question ids `session_progress` reports. |
| `session_list` | Lists workspaces and their sessions so a coordinating session can find ids. |
| `session_cancel` | Stops the turn a session is currently running, keeping its queued messages. |
| `session_rename` | Renames a session; the title appears in the sidebar and in the attribution line of the tasks it sends. |

A created session is an ordinary conversation. It appears in the sidebar under its workspace, keeps its own log, uses the deployment default model, and the user can open or continue it like any other session.

## Usage

Ask a session to coordinate other sessions, for example: "Create a session in `D:\work\api` for the migration, and one in `D:\work\web` for the client, then tell me when both are done." The coordinating session creates both, waits on each, and reports their messages. It can keep delegating follow-up tasks to the same sessions.

## The attribution line

A delegated task arrives as the plain task text: no prefix, no framing, nothing extra for the model to read. Above that prompt the Chat view shows one quiet line, `Sent from another session: <title>` (Chinese: `由「<title>」从另一个会话发送`), with a small reply glyph. Clicking the line opens the sending session.

The line is rendered from the durable `user/message` source, so it survives reloads and replay. It links by session id and shows the sender's current title, so renaming a session never breaks the link and the line follows the rename. A deployment without this bundle's Client half still shows an ordinary user prompt.

## Reading a turn

A turn interleaves model text and tool calls: the model narrates, calls a tool, reads the result, narrates again. Every step commits its own `assistant/message`, so that text is durable and readable — `session_progress` shows the last few rows of it, and `session_transcript` returns a whole turn in order:

```
- seq 108 · turn 8 step 1 · text: 接下来我会执行第一条命令，输出 ONE。
- seq 109 · turn 8 step 1 · tool-call: pwsh {"command":"Write-Output ONE"}
- seq 112 · turn 8 step 1 · tool-result: pwsh: ONE
- seq 115 · turn 8 step 2 · text: 第一条命令已完成，接下来执行第二条命令…
```

`session_transcript` takes `turn` (one exact turn) or `turns` (how many of the most recent), and `includeReasoning` adds the model's reasoning blocks for those turns. Reasoning is persisted in the assistant message, so it is readable when the deployment records it; a deployment that strips reasoning returns no reasoning rows. Injected runtime context (time snapshots and the like) is skipped, so the transcript reads as task → thinking → tools → answer.

To read a whole session, page backwards: each result carries a `cursor` (the oldest seq it returned), and passing it as `beforeSeq` returns the rows before it. `maxRows` and `turns` have no practical ceiling, so the caller decides how much of the log to pull into its own context. What the transcript does not carry: the system prompt and other non-message events, images and attachments (rendered as text only), and anything the deployment did not persist.

## Questions and approvals

When a session asks through `ask_user_question`, `session_progress` reports the question with its id, options, and descriptions — read from the durable tool call, so it works in every ask mode. `session_answer` delivers an answer batch that reaches that session as a user message and lets it continue.

Whether the coordinator may answer depends on how the question is routed:

- **Blocking mode** (the shipped presets): the question holds the worker's turn and its card waits for the user. `session_progress` shows the question and `session_answer` reports that the user must answer in that session.
- **Timed mode** (`mode: timed` on the `tool-ask-user` row of the active preset): the card counts down; a question that passes its deadline becomes answerable, and `session_answer` settles it. The worker continues in the meantime.
- **Interception** (`interceptQuestions: true`): this plugin answers the question on the coordinator's behalf while the user's card stays live, and the first answer wins. When the coordinator answers first, the plugin ends the question's cancellation lifetime, so the Host cancels the request and the user's card closes instead of lingering on an answered question. There is no deadline on the user's card: it waits until someone answers, in either mode. `questionGraceMs` is not that deadline — it only starts when no client can answer at all (headless, or the card was closed without a reply), keeping the question open for the coordinator before the ask fails as it would without this plugin.

An approval is different: it is a synchronous permission decision inside the tool call, and the Host routes it to the user's approval UI. This plugin reports it (`approvals` in `session_progress`) so the coordinator can stop and tell the user which tool is waiting, but it cannot grant it — the user decides in that session.

## Behavior worth knowing

- `waitSeconds` on `session_create` and `session_delegate` blocks the calling turn until the target stops; omitted, the call returns immediately and the caller follows up with `session_wait`.
- `session_wait` returns when the target stops, needs input, or the timeout elapses. A timeout result means the target is still working: call it again with the returned `cursor` as `afterSeq`.
- A follow-up returns the newest assistant messages that fit its output budget and drops the oldest; the returned `cursor` lets the next call continue from there.
- While a session works, `session_progress` is the non-blocking read: it reports the running state, the current turn and step, how many tasks are queued, and the last committed tool calls, their results, and assistant text. `session_wait` with a short timeout returns the same committed output but blocks until the timeout.
- `session_progress` has two budgets. Its message window (how far back it reads) grows with `maxActivity` up to the whole log, and `maxActivity` caps how many activity rows come back — it has no upper bound, so the caller decides how much context to spend. A wide window can still return fewer rows than asked when that span holds little activity, and `activityTruncated` is set only when rows were actually dropped.
- `waitSeconds` on `session_create` needs a `task`: without one the new session has nothing to run, and the call is rejected.
- A directory that is not a workspace yet is registered as one, so the new session is reachable from the sidebar. The result reports this.
- Every tool addresses a session by id, never by title. Renaming a session from the sidebar, from the row's rename action, or with `session_rename` never changes how it is reached.
- A session cannot delegate to itself, a delegated subagent cannot use these tools, and a subagent session accepts no delegated task.

## Configuration

The plugin row in the profile's `cordis.patch.yml` accepts:

```yaml
- id: session-delegation
  name: '@local/dsh-session-delegation'
  config:
    maxWaitSeconds: 600         # ceiling of one wait, default 600
    allowSubagentCallers: false # let a delegated subagent create and drive sessions
    interceptQuestions: false   # let the coordinator answer a worker's blocking question
    questionGraceMs: 120000     # window kept for the coordinator when no client can answer
```

## Testing

`test/` holds an offline harness: it builds a fake Host context, runs every tool, validates each result against its declared output schema, and renders it — no running DSH session needed.

```powershell
$env:DSH_INSTALL_DIR = '<install>\resources\app.asar\dsh'
$env:DSH_NODE_EXECUTABLE = '<install>\DeepSeek Harness.exe'
pwsh ./test/run-asar.ps1 -Script ./test/plugin-test.mjs
```

It prints one line per check and ends with `ALL CHECKS PASSED`.

## Limitations

- A `steer` delivery enters the target's running turn and Chat renders it as a steering row, which keeps its untouched official DOM: those messages carry no attribution line. Use `queue` when the attribution matters.

- A `steer` waits for the session's current step to settle before it is spliced in: a running tool call finishes and keeps its result, and a streaming reply is written to the end before the message arrives. The plugin tracks `step/start` and `step/end` and resumes on that event, not on a timer, so the message lands in the millisecond after the step closes. The result reports `delivery` — `next-step` (steered into the running turn), `new-turn` (the session had gone idle), or `next-turn` (queued) — so the caller knows where the message landed. If a step runs longer than two minutes, the message is spliced in anyway rather than waiting forever.
- `session_progress` reads only committed events: a step's streaming text is not visible until the step ends, but a tool call is visible as soon as it is issued.
- `session_transcript` reads one turn or a few turns at a time, bounded by `maxRows`; older rows are dropped and flagged. Reading an old turn pages from the session log, so very long sessions cost more.
- An approval cannot be granted from another session: report it to the user and let them decide.
- A session that needs an approval or an answer to a question reports `input-required` to `session_wait`. Open that session in the sidebar to respond: the delegating session cannot answer for it.
- The tools cannot create a session that belongs to a specific agent preset unless `agentPreset` is passed; an unknown preset is rejected.
- Waiting is bounded by `maxWaitSeconds`; long work needs repeated `session_wait` calls.
- The receiving session sees the task as an ordinary user message; it is not a subagent and does not report to the caller automatically.
- This bundle is installed from this directory as a link. Moving or deleting the directory breaks the plugin until it is reinstalled.
