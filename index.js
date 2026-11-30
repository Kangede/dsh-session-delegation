/**
 * Model-facing Session delegation: create independent Sessions inside a
 * Workspace, hand them tasks, follow their output, and stop their turns.
 *
 * A created Session is an ordinary conversation: it appears in the user's
 * sidebar under its Workspace, keeps its own log, and can be opened or
 * continued by the user. This plugin only mints and drives those Sessions
 * through the Host Session controller; it owns no state of its own.
 * @module @local/dsh-session-delegation
 */
import { randomUUID } from 'node:crypto'
import { isAbsolute, resolve as resolvePath } from 'node:path'

/** Plugin name registered with the Loader. */
export const name = 'session-delegation'

/** Host services this plugin acts through; the plugin stays inert without them. */
export const inject = ['tools', 'systemPrompt', 'sessionController', 'workspaceRegistry']

/** Default wait of one explicit follow-up call, in seconds. */
const DEFAULT_WAIT_SECONDS = 60

/** Hard ceiling of one wait, in seconds, before the config may lower it. */
const MAX_WAIT_SECONDS = 600

/** Default number of Sessions one listing returns. */
const DEFAULT_LIST_LIMIT = 20

/** Largest number of Sessions one listing returns. */
const MAX_LIST_LIMIT = 50

/** Default number of assistant messages one wait returns. */
const DEFAULT_MAX_MESSAGES = 8

/** Largest number of assistant messages one wait returns. */
const MAX_MAX_MESSAGES = 20

/** Per-message character budget of returned assistant text. */
const MAX_MESSAGE_CHARS = 4_000

/** Whole-result character budget of returned assistant text. */
const MAX_OUTPUT_CHARS = 12_000

/** Largest number of Workspaces one listing describes. */
const MAX_LISTED_WORKSPACES = 40

/** Messages one progress page asks the history reader for at minimum. */
const PROGRESS_MIN_MESSAGES = 4

/** Upper bound of the message window one progress read opens; large enough to reach the log start. */
const PROGRESS_MAX_MESSAGES = 100_000

/** Activity rows one progress result returns. */
const DEFAULT_ACTIVITY = 8

/** Activity-row ceiling; the caller decides how much of the log to read. */
const MAX_ACTIVITY = Number.MAX_SAFE_INTEGER

/** Per-row character budget of one activity line. */
const MAX_ACTIVITY_CHARS = 240

/** Turns one transcript read returns when the caller names none. */
const TRANSCRIPT_DEFAULT_TURNS = 1

/** Largest number of turns one transcript read returns. */
const TRANSCRIPT_MAX_TURNS = 500

/** Rows one transcript result returns. */
const TRANSCRIPT_DEFAULT_ROWS = 60

/** Largest number of rows one transcript result returns. */
const TRANSCRIPT_MAX_ROWS = 5_000

/** Per-row character budget of one transcript row. */
const MAX_TRANSCRIPT_CHARS = 800

/** Message budget of the page one transcript read opens; the turn window does the real bounding. */
const TRANSCRIPT_PAGE_MESSAGES = 100_000

/** How long a failed UI answer path leaves the question open for the coordinator. */
const QUESTION_GRACE_MS = 120_000

/** How long one steering delivery waits for the session's current step to settle. */
const STEER_QUIET_MS = 120_000


const SESSION_ERROR_CODES = [
  'invalid_request', 'path_not_found', 'session_not_found', 'session_busy',
  'subagent_session', 'internal_error',
]

/** Error result of one tool, limited to the codes its output schema declares. */
function errorSchema(codes) {
  return {
    type: 'object',
    additionalProperties: false,
    properties: {
      code: { type: 'string', required: true, enum: codes },
      message: { type: 'string', required: true },
      sessionId: { type: 'string' },
    },
  }
}

const SESSION_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    delivery: { type: 'string', enum: ['next-step', 'next-turn', 'new-turn'] },
    title: { type: 'string' },
    cwd: { type: 'string' },
    workspaceId: { type: 'string' },
    workspaceTitle: { type: 'string' },
    workspaceCreated: { type: 'boolean' },
    agentPreset: { type: 'string' },
    running: { type: 'boolean', required: true },
    cursor: { type: 'integer', required: true },
    pendingInput: { type: 'array', required: true, items: { type: 'string' } },
    reason: { type: 'string', enum: ['idle', 'input-required', 'timeout'] },
    output: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true },
          text: { type: 'string', required: true },
        },
      },
    },
    outputTruncated: { type: 'boolean' },
  },
}

const SESSION_OUTPUT = { oneOf: [SESSION_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const LIST_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    workspaces: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          id: { type: 'string', required: true },
          title: { type: 'string', required: true },
          path: { type: 'string', required: true },
          sessions: { type: 'integer', required: true },
        },
      },
    },
    sessions: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          sessionId: { type: 'string', required: true },
          title: { type: 'string' },
          cwd: { type: 'string' },
          workspaceId: { type: 'string' },
          running: { type: 'boolean', required: true },
          blank: { type: 'boolean', required: true },
          updatedAt: { type: 'string', required: true },
        },
      },
    },
    shown: { type: 'integer', required: true },
    total: { type: 'integer', required: true },
  },
}

const LIST_OUTPUT = { oneOf: [LIST_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const CANCEL_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    cancelled: { type: 'boolean', required: true },
  },
}

const CANCEL_OUTPUT = { oneOf: [CANCEL_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const RENAME_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    title: { type: 'string', required: true },
    seq: { type: 'integer', required: true },
  },
}

const RENAME_OUTPUT = { oneOf: [RENAME_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const PROGRESS_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    title: { type: 'string' },
    cwd: { type: 'string' },
    workspaceId: { type: 'string' },
    workspaceTitle: { type: 'string' },
    running: { type: 'boolean', required: true },
    cursor: { type: 'integer', required: true },
    pendingInput: { type: 'array', required: true, items: { type: 'string' } },
    queued: { type: 'integer', required: true },
    turn: { type: 'integer' },
    step: { type: 'integer' },
    activity: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true },
          kind: { type: 'string', required: true, enum: ['assistant', 'tool-call', 'tool-result', 'tool-error'] },
          text: { type: 'string', required: true },
        },
      },
    },
    activityTruncated: { type: 'boolean' },
    questions: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          callId: { type: 'string' },
          state: { type: 'string', required: true, enum: ['open', 'continued', 'parked'] },
          answerable: { type: 'boolean', required: true },
          questions: {
            type: 'array',
            required: true,
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                id: { type: 'string', required: true },
                question: { type: 'string', required: true },
                header: { type: 'string' },
                detail: { type: 'string' },
                multiSelect: { type: 'boolean' },
                options: {
                  type: 'array',
                  items: {
                    type: 'object',
                    additionalProperties: false,
                    properties: {
                      label: { type: 'string', required: true },
                      description: { type: 'string' },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    approvals: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          tool: { type: 'string', required: true },
          reason: { type: 'string' },
        },
      },
    },
  },
}

const PROGRESS_OUTPUT = { oneOf: [PROGRESS_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const TRANSCRIPT_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    title: { type: 'string' },
    turns: { type: 'array', required: true, items: { type: 'integer' } },
    rows: {
      type: 'array',
      required: true,
      items: {
        type: 'object',
        additionalProperties: false,
        properties: {
          seq: { type: 'integer', required: true },
          turn: { type: 'integer', required: true },
          step: { type: 'integer' },
          kind: {
            type: 'string',
            required: true,
            enum: ['task', 'text', 'reasoning', 'tool-call', 'tool-result', 'tool-error'],
          },
          text: { type: 'string', required: true },
        },
      },
    },
    truncated: { type: 'boolean' },
    cursor: { type: 'integer' },
  },
}

const TRANSCRIPT_OUTPUT = { oneOf: [TRANSCRIPT_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const ANSWER_OUTPUT_SCHEMA = {
  type: 'object',
  additionalProperties: false,
  properties: {
    sessionId: { type: 'string', required: true },
    callId: { type: 'string' },
    accepted: { type: 'boolean', required: true },
  },
}

const ANSWER_OUTPUT = { oneOf: [ANSWER_OUTPUT_SCHEMA, errorSchema(SESSION_ERROR_CODES)] }

const CREATE_DESCRIPTION =
  'Create a new independent session in a workspace and optionally give it a first task. '
  + 'The session appears in the sidebar like a conversation the user opened: it has its own log, model, and tools, '
  + 'and the user can open or continue it. Use it for work that should run as its own conversation, '
  + 'such as a coordinating session starting parallel workers. '
  + 'With task, the task is delivered immediately; pass waitSeconds to block until the session first stops, '
  + 'otherwise call session_wait later. To start several workers, omit waitSeconds and wait on them afterwards. '
  + 'The result carries the sessionId that every follow-up call needs.'

const DELEGATE_DESCRIPTION =
  'Send a task to an existing session. queue delivers after the session finishes its current turn; '
  + 'steer adds it to the running turn immediately. '
  + 'The task reaches the session as a normal user prompt; the user sees it attributed to this session, '
  + 'with a link back here, so the prompt itself carries no extra text. '
  + 'Pass waitSeconds to block until the session stops, otherwise call session_wait later. '
  + 'Delegate only to a session this conversation created or the user named. '
  + 'Only ordinary sessions accept tasks: a subagent session belongs to its parent and is rejected.'

const WAIT_DESCRIPTION =
  'Wait until a session stops working, needs input, or the timeout elapses, and return its assistant messages. '
  + 'Pass the previous result cursor as afterSeq to receive only newer messages; omit it for the latest messages. '
  + 'A timeout result means the session is still working: call again to keep following it. '
  + 'An input-required result means the user must answer in that session; tell the user to open it.'

const LIST_DESCRIPTION =
  'List workspaces and their sessions, newest first, so a coordinating session can find a session id or workspace id. '
  + 'It lists every session of this profile, including the user\'s other conversations; use it to look up ids, '
  + 'not as a directory of work you may delegate to. '
  + 'Subagent sessions and empty sessions are hidden unless requested.'

const CANCEL_DESCRIPTION =
  'Stop the turn a session is currently running, keeping its queued messages. '
  + 'The session stays usable; a later task starts a new turn.'

const RENAME_DESCRIPTION =
  'Rename a session. The title appears in the sidebar and in the attribution line above tasks the session sends; '
  + 'every tool keeps addressing the session by its id, so a rename never breaks a delegation.'

const PROGRESS_DESCRIPTION =
  'Read what a session is doing right now without waiting for it. '
  + 'Returns its running state, the current turn and step, how many tasks are queued behind it, '
  + 'the recent committed activity (assistant messages, tool calls, and their results), '
  + 'and any question it is waiting on or approval it is blocked by. '
  + 'Use it to report progress while a delegated session works, or to decide whether to cancel, answer, or add a task. '
  + 'It reads the durable log, so a step that is still streaming shows only the events it has committed.'

const TRANSCRIPT_DESCRIPTION =
  'Read the committed transcript of one turn, or of the most recent turns, of a session: '
  + 'the task it was given, the text it wrote between tool calls, the tool calls and their results, '
  + 'and — when includeReasoning is set — the model\'s reasoning blocks for those turns. '
  + 'Use it to review why a delegated session did something after the fact; session_progress is the live view. '
  + 'Only committed events are visible, and a deployment that does not persist reasoning returns no reasoning rows.'

const ANSWER_DESCRIPTION =
  'Answer a question a session is waiting on, using the callId and question ids that session_progress reports. '
  + 'The reply is delivered to that session as a user message, so it continues with the answer. '
  + 'A question is answerable here only when the deployment runs the timed ask mode and the question has '
  + 'continued past its deadline; a blocking question must be answered by the user in that session. '
  + 'An approval is always the user\'s decision, so report it instead of trying to grant it.'

const WORKSPACE_HELP =
  'Workspace id or title, or a directory path to use as the session workspace. '
  + 'A directory that is not a workspace yet is added to the sidebar. '
  + 'Defaults to the calling session\'s own workspace. Mutually exclusive with cwd.'

const CWD_HELP =
  'Directory path for the new session, absolute or relative to the calling session\'s directory. '
  + 'Use it when you have a path rather than a workspace. '
  + 'A directory that is not a workspace yet is added to the sidebar. Mutually exclusive with workspace.'

/** Build one error value of the declared shape. */
function fail(code, message, sessionId) {
  return { code, message, ...(sessionId === undefined ? {} : { sessionId }) }
}

/**
 * Copy the author annotations of one schema node.
 * @param node - author-facing schema node.
 * @returns its annotation keywords.
 */
function annotationsOf(node) {
  const annotations = {}
  for (const key of ['description', 'title', 'default', 'examples']) {
    if (Object.hasOwn(node, key)) annotations[key] = node[key]
  }
  return annotations
}

/**
 * Compile one author-facing schema node into the raw JSON Schema subset the
 * Tool runtime enforces, turning per-property `required: true` into the
 * containing object's `required` list.
 * @param node - author-facing schema node.
 * @returns the enforced raw schema node.
 */
function compileSchema(node) {
  if (node === null || typeof node !== 'object') throw new TypeError('a schema node must be an object')
  if (node.oneOf !== undefined) {
    return { ...annotationsOf(node), oneOf: node.oneOf.map(branch => compileSchema(branch)) }
  }
  if (node.type === 'json') return { ...annotationsOf(node) }
  if (node.type === 'object') {
    const properties = {}
    const required = []
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (child.required === true) required.push(key)
      properties[key] = compileSchema(child)
    }
    return {
      ...annotationsOf(node),
      type: 'object',
      ...(node.additionalProperties === undefined ? {} : { additionalProperties: node.additionalProperties }),
      properties,
      ...(required.length === 0 ? {} : { required }),
    }
  }
  if (node.type === 'array') {
    return {
      ...annotationsOf(node),
      type: 'array',
      ...(node.items === undefined ? {} : { items: compileSchema(node.items) }),
    }
  }
  return {
    ...annotationsOf(node),
    ...(node.type === undefined ? {} : { type: node.type }),
    ...(node.enum === undefined ? {} : { enum: [...node.enum] }),
    ...(node.const === undefined ? {} : { const: node.const }),
  }
}

/**
 * Compile the implicit open parameter object into raw JSON Schema.
 * @param spec - per-property parameter definitions.
 * @returns an object-rooted raw schema.
 */
function parametersOf(spec) {
  const properties = {}
  const required = []
  for (const [key, child] of Object.entries(spec)) {
    if (child.required === true) required.push(key)
    properties[key] = compileSchema(child)
  }
  return { type: 'object', properties, ...(required.length === 0 ? {} : { required }) }
}

/** Whether one JSON value satisfies one schema type. */
function matchesType(type, value) {
  switch (type) {
    case 'string': return typeof value === 'string'
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'integer': return Number.isSafeInteger(value)
    case 'boolean': return typeof value === 'boolean'
    case 'null': return value === null
    case 'array': return Array.isArray(value)
    case 'object': return typeof value === 'object' && value !== null && !Array.isArray(value)
    default: return true
  }
}

/** Collect the paths of one value that violate its raw schema. */
function walkSchema(node, value, path, violations) {
  if (node.oneOf !== undefined) {
    const matches = node.oneOf.filter(branch => validateArguments(branch, value, path).length === 0)
    if (matches.length !== 1) violations.push(`${path} must match exactly one variant`)
    return
  }
  if (node.type !== undefined && !matchesType(node.type, value)) {
    violations.push(`${path} must be ${node.type}`)
    return
  }
  if (node.enum !== undefined && !node.enum.includes(value)) {
    violations.push(`${path} must be one of ${node.enum.map(item => JSON.stringify(item)).join(', ')}`)
    return
  }
  if (node.type === 'object') {
    for (const key of node.required ?? []) {
      if (!Object.hasOwn(value, key)) violations.push(`${path}.${key} is required`)
    }
    for (const [key, child] of Object.entries(node.properties ?? {})) {
      if (Object.hasOwn(value, key)) walkSchema(child, value[key], `${path}.${key}`, violations)
    }
    if (node.additionalProperties === false) {
      for (const key of Object.keys(value)) {
        if (!Object.hasOwn(node.properties ?? {}, key)) violations.push(`${path}.${key} is not accepted`)
      }
    }
  }
  if (node.type === 'array') {
    value.forEach((item, index) => walkSchema(node.items ?? {}, item, `${path}[${index}]`, violations))
  }
}

/** Validate model arguments against one compiled parameter schema. */
function validateArguments(schema, value, path = 'arguments') {
  const violations = []
  walkSchema(schema, value, path, violations)
  return violations
}

/**
 * Define one first-party tool with strict argument validation and a canonical
 * output contract, matching the runtime's enforced schema subset without
 * importing a package (a linked profile bundle resolves only Node builtins).
 * @param options - tool definition in the author-facing schema form.
 * @returns a registry-ready tool definition.
 */
function defineTool(options) {
  const parameters = parametersOf(options.parameters)
  return {
    name: options.name,
    description: options.description,
    parameters,
    output: { schema: compileSchema(options.output.schema), render: options.output.render },
    ...(options.isConcurrencySafe === undefined ? {} : { isConcurrencySafe: options.isConcurrencySafe }),
    ...(options.presentCall === undefined ? {} : { presentCall: options.presentCall }),
    async execute(args, exec) {
      const violations = validateArguments(parameters, args)
      if (violations.length > 0) throw new Error(`invalid arguments: ${violations.join('; ')}`)
      return await options.execute(args, exec)
    },
  }
}

/** Keep a numeric option inside its supported range. */
function clampInteger(value, fallback, minimum, maximum) {
  return Number.isSafeInteger(value) ? Math.min(Math.max(value, minimum), maximum) : fallback
}

/** Read the folded title of one live session, when the deployment mounts titles. */
function titleOf(ctx, session) {
  const titles = ctx.get('sessionTitle')
  if (titles === undefined || session === undefined) return undefined
  try {
    return titles.get(session)?.title
  } catch {
    return undefined
  }
}

/** Pin an explicit title on one live session; a failure keeps the automatic title. */
function renameSession(ctx, sessionId, title) {
  const titles = ctx.get('sessionTitle')
  const session = ctx.get('sessions')?.get(sessionId)
  if (titles === undefined || session === undefined) return false
  try {
    titles.rename(session, title)
    return true
  } catch (error) {
    ctx.logger?.warn?.(`session-delegation: could not title ${sessionId}: ${String(error)}`)
    return false
  }
}

/** Whether this Agent is a delegated subagent rather than a session of its own. */
function isDelegatedSubagent(agent) {
  const header = agent?.session?.header
  return header?.origin === 'subagent' || (header?.delegationDepth ?? 0) > 0
}

/** Describe one Workspace for a tool result. */
function workspaceFields(workspace) {
  return { workspaceId: workspace.id, workspaceTitle: workspace.title, cwd: workspace.path }
}

/** The Workspace that accounts for one session, if any. */
function workspaceOfSession(ctx, sessionId) {
  for (const workspace of ctx.workspaceRegistry.list()) {
    if (workspace.sessionIds.includes(sessionId)) return workspace
  }
  return undefined
}

/**
 * Resolve the directory a new session should live in, registering a directory
 * that is not a workspace yet so the session is reachable from the sidebar.
 * @param create - register a directory that is not a workspace yet.
 * @returns {{ workspace: object, created: boolean }}
 */
async function resolveWorkspace(ctx, request, callerDirectory, create = true) {
  if (request.workspace !== undefined && request.cwd !== undefined) {
    throw Object.assign(new Error('Provide workspace or cwd, not both.'), { code: 'invalid_request' })
  }
  let raw
  if (request.workspace !== undefined) {
    const requested = request.workspace.trim()
    if (requested === '') throw Object.assign(new Error('workspace must not be blank.'), { code: 'invalid_request' })
    const workspaces = ctx.workspaceRegistry.list()
    const byId = workspaces.find(workspace => workspace.id === requested)
    if (byId !== undefined) return { workspace: byId, created: false }
    const byTitle = workspaces.filter(workspace => workspace.title === requested)
    if (byTitle.length === 1) return { workspace: byTitle[0], created: false }
    if (byTitle.length > 1) {
      throw Object.assign(
        new Error(`Workspace title "${requested}" is ambiguous; use the workspace id from session_list.`),
        { code: 'invalid_request' },
      )
    }
    raw = requested
  } else {
    raw = (request.cwd ?? callerDirectory ?? '').trim()
    if (raw === '') throw Object.assign(new Error('No working directory is available.'), { code: 'invalid_request' })
  }
  const absolute = isAbsolute(raw) ? raw : resolvePath(callerDirectory ?? process.cwd(), raw)
  let existing
  try {
    existing = await ctx.workspaceRegistry.resolveByPath(absolute)
  } catch (error) {
    throw Object.assign(
      new Error(`Cannot use "${absolute}" as a workspace: ${describePathFailure(error)}`),
      { code: 'path_not_found', cause: error },
    )
  }
  if (existing !== undefined) return { workspace: existing, created: false }
  if (!create) {
    throw Object.assign(new Error(`"${absolute}" is not a workspace.`), { code: 'path_not_found' })
  }
  try {
    return { workspace: await ctx.workspaceRegistry.create(absolute), created: true }
  } catch (error) {
    throw Object.assign(
      new Error(`Cannot use "${absolute}" as a workspace: ${describePathFailure(error)}`),
      { code: 'path_not_found', cause: error },
    )
  }
}

/** One readable reason for a rejected directory. */
function describePathFailure(error) {
  const code = typeof error?.code === 'string' ? error.code : undefined
  if (code === 'ENOENT') return 'the directory does not exist'
  if (code === 'ENOTDIR') return 'the path is not a directory'
  if (code === 'EACCES' || code === 'EPERM') return 'the directory is not readable'
  return error instanceof Error ? error.message : String(error)
}

/** Freeze one value graph, matching the immutable message contract of the Session store. */
function deepFreeze(value) {
  if (value === null || typeof value !== 'object' || Object.isFrozen(value)) return value
  Object.freeze(value)
  for (const key of Object.keys(value)) deepFreeze(value[key])
  return value
}

/**
 * Build the durable source of one delegated task. The source keeps the ordinary
 * `user` kind, so the message renders as a normal prompt and the model sees only
 * the task text; `sessionDelegation` is the marker the Client Chat seat reads to
 * attribute the prompt to the sending session.
 * @param caller - delegating Agent.
 * @param callerTitle - its current title, when the deployment folds titles.
 * @returns the durable message source.
 */
function delegationSource(caller, callerTitle) {
  return {
    kind: 'user',
    rpcId: randomUUID(),
    sessionDelegation: {
      fromSessionId: caller.session.id,
      ...(callerTitle === undefined ? {} : { fromTitle: callerTitle }),
    },
  }
}

/**
 * Deliver one task into a Session without adding text the model would read.
 * The Client attributes the prompt from its durable source; a deployment
 * without that Client half still renders an ordinary user message.
 * @param text - task text, delivered verbatim.
 * @param mode - queue after the current turn, or steer the running turn.
 * @param signal - caller cancellation before admission.
 */
async function deliverTask(ctx, state, sessionId, text, mode, caller, signal) {
  signal?.throwIfAborted()
  // Steering waits for the session's current step to settle: a running tool call
  // keeps its result, and a streaming reply finishes before the message lands.
  const quiet = mode === 'steer' ? await awaitQuietStep(ctx, state, sessionId, signal) : 'closed'
  signal?.throwIfAborted()
  const resolved = await ctx.sessionController.resolveAgent(sessionId)
  if (resolved.error !== undefined) throw resolved.error
  const agent = resolved.agent
  const message = deepFreeze(structuredClone({
    id: randomUUID(),
    role: 'user',
    content: [{ type: 'text', text }],
    source: delegationSource(caller, titleOf(ctx, caller.session)),
  }))
  let delivery
  if (mode === 'steer' && quiet !== 'idle') {
    agent.steer(message)
    delivery = 'next-step'
  } else {
    agent.followup(message)
    delivery = mode === 'steer' ? 'new-turn' : 'next-turn'
  }
  await ctx.get('sessions')?.flush(agent.session)
  return delivery
}

/**
 * Wait until one session's current step has settled, so a steering message is
 * spliced in after its tool calls and its streamed reply rather than during them.
 * The wait is event driven: it resumes on the step's `step/end`, not on a timer.
 * @param state - per-plugin routing state carrying the step map and waiters.
 * @returns `idle` when the session stopped, `closed` at a step boundary, or
 *   `timeout` when the step outlasted the quiet budget.
 */
async function awaitQuietStep(ctx, state, sessionId, signal) {
  signal?.throwIfAborted()
  const current = await ctx.sessionController.state({ sessionId }, signal)
  if (!current.running) return 'idle'
  if (state.steps.get(sessionId) !== 'open') return 'closed'
  let release
  const settled = new Promise((resolve) => { release = resolve })
  const waiters = state.stepWaiters.get(sessionId) ?? new Set()
  waiters.add(release)
  state.stepWaiters.set(sessionId, waiters)
  const abort = () => { release() }
  signal?.addEventListener('abort', abort, { once: true })
  let timer
  try {
    await Promise.race([
      settled,
      new Promise((resolve) => {
        timer = setTimeout(resolve, STEER_QUIET_MS)
        timer.unref?.()
      }),
    ])
  } finally {
    clearTimeout(timer)
    signal?.removeEventListener('abort', abort)
    const pending = state.stepWaiters.get(sessionId)
    if (pending !== undefined) {
      pending.delete(release)
      if (pending.size === 0) state.stepWaiters.delete(sessionId)
    }
  }
  signal?.throwIfAborted()
  const after = await ctx.sessionController.state({ sessionId }, signal)
  return after.running ? 'closed' : 'idle'
}

/** Wake every steering wait of one session after its step settled. */
function notifyStep(state, sessionId) {
  const waiters = state.stepWaiters.get(sessionId)
  if (waiters === undefined) return
  state.stepWaiters.delete(sessionId)
  for (const release of waiters) release()
}

/** Extract assistant text from one message's content blocks. */
function textOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join('\n')
    .trim()
}

/** Turn newest-first assistant records into bounded chronological text items. */
function assistantText(records) {
  const items = []
  let budget = MAX_OUTPUT_CHARS
  let truncated = false
  // The controller returns newest first: keep the newest messages and drop the
  // oldest, because a coordinator needs the conclusion more than the preamble.
  for (let index = 0; index < records.length; index += 1) {
    const event = records[index]?.event
    const text = textOfBlocks(event?.data?.message?.content)
    if (text === '') continue
    let body = text
    if (body.length > MAX_MESSAGE_CHARS) {
      // Keep the tail: the conclusion of a long answer sits at its end.
      body = `…${body.slice(-MAX_MESSAGE_CHARS)}`
      truncated = true
    }
    if (body.length > budget) {
      truncated = true
      break
    }
    budget -= body.length
    items.push({ seq: event.seq, text: body })
  }
  // Report oldest first so a reader follows the session.
  items.sort((left, right) => left.seq - right.seq)
  return { items, truncated }
}

/**
 * Wait for one session to stop and collect what it said.
 * A question parked for the coordinator ends the wait early with
 * `input-required`, so the caller can answer instead of blocking until the
 * session stops.
 * @param state - per-plugin question routing state, when the caller can answer.
 * @returns the wait outcome.
 */
async function awaitStop(ctx, state, sessionId, afterSeq, timeoutSeconds, maxMessages, signal) {
  const watcher = state === undefined ? undefined : watchPark(state, sessionId)
  try {
    const waiting = ctx.sessionController.wait({
      sessionId,
      timeoutMs: Math.round(timeoutSeconds * 1_000),
      afterSeq,
      maxMessages,
    }, signal)
    if (watcher === undefined) {
      const value = await waiting
      return waitOutcome(value)
    }
    const raced = await Promise.race([waiting.then(waitOutcome), watcher.promise.then(() => null)])
    if (raced !== null) return raced
    const current = await sampleState(ctx, sessionId, signal)
    return {
      reason: 'input-required',
      cursor: current.cursor,
      running: current.running,
      pendingInput: ['question'],
      output: [],
      outputTruncated: false,
    }
  } finally {
    watcher?.dispose()
  }
}

/** Project one controller wait value into the tool result shape. */
function waitOutcome(value) {
  const output = assistantText(value.output.records)
  return {
    reason: value.reason,
    cursor: value.state.cursor,
    running: value.state.running,
    pendingInput: [...value.state.pendingInput],
    output: output.items,
    outputTruncated: output.truncated || value.output.truncated,
  }
}

/** Read the current passive state of one session without waiting. */
async function sampleState(ctx, sessionId, signal) {
  const state = await ctx.sessionController.state({ sessionId }, signal)
  return { cursor: state.cursor, running: state.running, pendingInput: [...state.pendingInput] }
}

/** Collapse whitespace and cap one activity line. */
function oneLine(text) {
  const normalized = text.replace(/\s+/g, ' ').trim()
  return normalized.length > MAX_ACTIVITY_CHARS
    ? `${normalized.slice(0, MAX_ACTIVITY_CHARS - 1).trimEnd()}…`
    : normalized
}

/** Text of one message's blocks, space-joined. */
function previewOfBlocks(blocks) {
  if (!Array.isArray(blocks)) return ''
  return blocks
    .filter(block => block?.type === 'text' && typeof block.text === 'string')
    .map(block => block.text)
    .join(' ')
}

/**
 * Read one turn outline entry per started turn, from the durable projection.
 * @param sessionId - session to inspect.
 * @param signal - read cancellation.
 * @returns started turns in order, or none when the deployment mounts no outline.
 */
async function turnOutlineOf(ctx, sessionId, signal) {
  let values
  try {
    const result = await ctx.sessionController.projections({ sessionId }, signal)
    values = result?.values
  } catch {
    return []
  }
  const outline = values?.turnOutline
  return Array.isArray(outline) ? outline : []
}

/**
 * Read the committed rows of the requested turns through the history reader.
 * A turn window cuts the page at a turn boundary, so one read covers exactly
 * the requested turns without scanning the whole log.
 * @param sessionId - session to read.
 * @param request - target turn or recent-turn count, reasoning choice, and row budget.
 * @param signal - read cancellation.
 * @returns rows, the turns they belong to, and whether older rows were dropped.
 */
async function readTranscript(ctx, sessionId, request, signal) {
  const throughSeq = request.throughSeq
  const page = await ctx.sessionController.events({
    address: { kind: 'session', sessionId },
    maxMessages: TRANSCRIPT_PAGE_MESSAGES,
    ...(throughSeq === undefined ? {} : { throughSeq }),
    ...(request.beforeSeq === undefined ? {} : { beforeSeq: request.beforeSeq }),
    turnWindow: {
      minMessages: 1,
      // A turn window cuts AT a turn/start, so stopping at the N-th boundary from
      // the end keeps exactly the last N turns; one exact turn is bounded by throughSeq.
      minTurns: request.turn === undefined ? request.turns : 1,
    },
  }, signal)
  const rows = []
  const turns = new Set()
  const names = new Map()
  let currentTurn
  let currentStep
  for (const record of page.records) {
    const event = record?.event
    if (event === undefined) continue
    const data = event.data ?? {}
    if (event.type === 'turn/start') {
      currentTurn = typeof data.turn === 'number' ? data.turn : currentTurn
      currentStep = undefined
      continue
    }
    if (event.type === 'step/start') {
      currentStep = typeof data.step === 'number' ? data.step : currentStep
      continue
    }
    if (typeof data.turn === 'number') currentTurn = data.turn
    if (typeof data.step === 'number') currentStep = data.step
    if (currentTurn === undefined) continue
    if (request.turn !== undefined && currentTurn !== request.turn) continue
    const push = (kind, text) => {
      const normalized = oneLine(text)
      if (normalized === '') return
      turns.add(currentTurn)
      rows.push({
        seq: event.seq,
        turn: currentTurn,
        ...(currentStep === undefined ? {} : { step: currentStep }),
        kind,
        text: normalized.length > MAX_TRANSCRIPT_CHARS
          ? `${normalized.slice(0, MAX_TRANSCRIPT_CHARS - 1).trimEnd()}…`
          : normalized,
      })
    }
    if (event.type === 'user/message') {
      // Only a human or delegated task opens the turn; injected runtime context
      // (time snapshots and the like) would read as part of the request.
      if (data.source?.kind !== 'user') continue
      push('task', previewOfBlocks(data.content))
      continue
    }
    if (event.type === 'assistant/message') {
      for (const block of data.message?.content ?? []) {
        if (block?.type === 'text') push('text', block.text)
        else if (block?.type === 'reasoning' && request.includeReasoning) push('reasoning', block.text)
      }
      continue
    }
    if (event.type === 'tool/call') {
      names.set(String(data.callId), String(data.name ?? 'tool'))
      push('tool-call', `${String(data.name ?? 'tool')} ${String(data.arguments ?? '')}`)
      continue
    }
    if (event.type === 'tool/result') {
      const name = names.get(String(data.message?.source?.callId)) ?? 'tool'
      if (data.error !== undefined) {
        push('tool-error', `${name} failed: ${String(data.error?.code ?? data.error?.name ?? 'error')}`)
      } else {
        push('tool-result', `${name}: ${previewOfBlocks(data.message?.content) || 'ok'}`)
      }
    }
  }
  const truncated = rows.length > request.maxRows
  const kept = truncated ? rows.slice(rows.length - request.maxRows) : rows
  return {
    rows: kept,
    turns: [...turns].sort((left, right) => left - right),
    truncated,
    ...(kept.length === 0 ? {} : { cursor: kept[0].seq }),
  }
}

/**
 * Normalize the questions of one pending request for tool output.
 * @param questions - questions as the asking tool declared them.
 * @returns the exposed question rows.
 */
function normalizeQuestions(questions) {
  return (Array.isArray(questions) ? questions : []).map(question => ({
    id: String(question?.id ?? ''),
    question: String(question?.question ?? ''),
    ...(typeof question?.header === 'string' ? { header: question.header } : {}),
    ...(typeof question?.detail === 'string'
      ? {
        detail: question.detail.length > MAX_TRANSCRIPT_CHARS
          ? `${question.detail.slice(0, MAX_TRANSCRIPT_CHARS - 1)}…`
          : question.detail,
      }
      : {}),
    ...(Array.isArray(question?.options)
      ? {
        options: question.options.map(option => ({
          label: String(option?.label ?? ''),
          ...(typeof option?.description === 'string' ? { description: option.description } : {}),
        })),
      }
      : {}),
    ...(question?.multiSelect === true ? { multiSelect: true } : {}),
  }))
}

/**
 * Decide whether a session was created by this plugin. The in-memory set is the
 * fast path; after a restart the durable marker on its first task decides, and
 * the answer is cached either way.
 * @returns whether this plugin owns the session.
 */
async function isDelegatedWorker(ctx, state, sessionId) {
  if (state.workers.has(sessionId)) return true
  if (state.foreign.has(sessionId)) return false
  let page
  try {
    page = await ctx.sessionController.events({
      address: { kind: 'session', sessionId },
      maxMessages: PROGRESS_MAX_MESSAGES,
    }, new AbortController().signal)
  } catch {
    return false
  }
  const first = (page.records ?? []).find(record => record?.event?.type === 'user/message'
    && record.event.data?.source?.kind === 'user')
  const delegated = first !== undefined && first.event.data.source.sessionDelegation !== undefined
  if (delegated) state.workers.add(sessionId)
  else state.foreign.add(sessionId)
  return delegated
}

/** Watch for the next question parked for one session. */
function watchPark(state, sessionId) {
  let release
  const promise = new Promise((resolve) => { release = resolve })
  const waiters = state.parkWaiters.get(sessionId) ?? new Set()
  waiters.add(release)
  state.parkWaiters.set(sessionId, waiters)
  return {
    promise,
    dispose() {
      const current = state.parkWaiters.get(sessionId)
      if (current === undefined) return
      current.delete(release)
      if (current.size === 0) state.parkWaiters.delete(sessionId)
    },
  }
}

/** Wake every watcher of one session after a question was parked. */
function notifyParked(state, sessionId) {
  const waiters = state.parkWaiters.get(sessionId)
  if (waiters === undefined) return
  state.parkWaiters.delete(sessionId)
  for (const release of waiters) release()
}

/** Remove one parked entry. */
function dropPark(state, entry) {
  const list = state.parked.get(entry.sessionId)
  if (list === undefined) return
  const next = list.filter(item => item !== entry)
  if (next.length === 0) state.parked.delete(entry.sessionId)
  else state.parked.set(entry.sessionId, next)
}

/** The parked questions of one session, oldest first. */
function parkedOf(state, sessionId) {
  return state.parked.get(sessionId) ?? []
}

/**
 * Hold one question of a delegated session open for the coordinator while the
 * user's own answer path runs. The first settled answer wins: the coordinator
 * answers through session_answer, the user answers in that session's card.
 * @param state - per-plugin question routing state.
 * @param sessionId - session that asked.
 * @param request - pending request.
 * @param next - continuation into the remaining answerers.
 * @returns the winning answer.
 */
async function interceptQuestion(state, sessionId, request, uiPath, cancel) {
  const decision = Promise.withResolvers()
  const entry = { sessionId, questions: normalizeQuestions(request.questions), resolve: decision.resolve }
  state.parked.set(sessionId, [...parkedOf(state, sessionId), entry])
  notifyParked(state, sessionId)
  const coordinatorPath = decision.promise.then(
    value => ({ kind: 'coordinator', value }),
    error => ({ kind: 'coordinator-error', error }),
  )
  try {
    const first = await Promise.race([uiPath, coordinatorPath])
    if (first.kind === 'ui' || first.kind === 'coordinator') {
      // The coordinator settled it first: end the client's request so its card
      // closes instead of lingering on a question that is already answered.
      if (first.kind === 'coordinator' && cancel !== undefined) {
        try {
          cancel.abort(new Error('answered by the coordinator'))
        } catch {
          // An abort on a settled controller is a no-op; nothing else to do.
        }
      }
      return first.value
    }
    if (first.kind === 'coordinator-error') throw first.error
    // No client accepted the request: keep it open for the coordinator briefly.
    const grace = await Promise.race([
      coordinatorPath,
      new Promise((resolve) => {
        const timer = setTimeout(resolve, state.graceMs)
        timer.unref?.()
      }),
    ])
    if (grace !== undefined && grace.kind === 'coordinator') return grace.value
    throw first.error
  } finally {
    dropPark(state, entry)
    decision.reject(new Error('question settled elsewhere'))
  }
}

/**
 * Start the interception for one question: take over its cancellation lifetime
 * (keeping the caller's own cancellation), let the user's card open, and park
 * the question for the coordinator.
 * @returns the winning answer.
 */
function beginInterception(state, sessionId, request, next) {
  let cancel
  try {
    const controller = new AbortController()
    const original = request.signal
    request.signal = original === undefined
      ? controller.signal
      : AbortSignal.any([original, controller.signal])
    cancel = controller
  } catch {
    // A frozen request keeps its own lifetime; the card then closes only when
    // the user answers or dismisses it.
    cancel = undefined
  }
  const uiPath = Promise.resolve().then(() => next()).then(
    value => ({ kind: 'ui', value }),
    error => ({ kind: 'ui-error', error }),
  )
  return interceptQuestion(state, sessionId, request, uiPath, cancel)
}

/**
 * Validate one answer batch against the questions it answers.
 * @returns the batch to deliver, or undefined when it does not name each question once.
 */
function validateAnswerBatch(questions, answers) {
  if (!Array.isArray(answers) || answers.length !== questions.length) return undefined
  const seen = new Set()
  for (const answer of answers) {
    if (typeof answer?.id !== 'string' || seen.has(answer.id)) return undefined
    if (!questions.some(question => question.id === answer.id)) return undefined
    seen.add(answer.id)
  }
  return {
    answers: answers.map(answer => ({
      id: answer.id,
      selected: [...answer.selected],
      ...(answer.custom === undefined ? {} : { custom: answer.custom }),
    })),
  }
}

/**
 * Read the recent committed activity of one session through the history reader.
 * The page is message-aligned, so it carries the tool events around the newest
 * messages, including the in-flight step's committed calls.
 * @param sessionId - session to read.
 * @param limit - activity rows to return.
 * @param messages - message window to open; larger windows reach further back.
 * @param signal - read cancellation.
 * @returns activity rows, the newest coordinates, pending approvals, and whether rows were dropped.
 */
async function readActivity(ctx, sessionId, limit, messages, signal) {
  const page = await ctx.sessionController.events({
    address: { kind: 'session', sessionId },
    maxMessages: messages,
  }, signal)
  const rows = []
  const asked = new Map()
  const decided = new Set()
  const questions = new Map()
  let turn
  let step
  const names = new Map()
  for (const record of page.records) {
    const event = record?.event
    if (event === undefined) continue
    const data = event.data ?? {}
    if (typeof data.turn === 'number') turn = data.turn
    if (typeof data.step === 'number') step = data.step
    if (event.type === 'approval/asked') {
      asked.set(String(data.id), {
        tool: String(data.toolName ?? 'tool'),
        ...(typeof data.reason === 'string' && data.reason.trim() !== '' ? { reason: data.reason } : {}),
      })
      continue
    }
    if (event.type === 'approval/decided') {
      decided.add(String(data.id))
      continue
    }
    if (event.type === 'tool/call') {
      names.set(String(data.callId), String(data.name ?? 'tool'))
      if (String(data.name) === 'ask_user_question') {
        try {
          const parsed = JSON.parse(String(data.arguments ?? '{}'))
          if (Array.isArray(parsed?.questions)) questions.set(String(data.callId), parsed.questions)
        } catch {
          // A malformed call still shows as an activity row below.
        }
      }
      rows.push({
        seq: event.seq,
        kind: 'tool-call',
        text: `${String(data.name ?? 'tool')} ${oneLine(String(data.arguments ?? ''))}`.trim(),
      })
      continue
    }
    if (event.type === 'tool/result') {
      questions.delete(String(data.message?.source?.callId))
      const name = names.get(String(data.message?.source?.callId)) ?? 'tool'
      const failed = data.error !== undefined
      rows.push({
        seq: event.seq,
        kind: failed ? 'tool-error' : 'tool-result',
        text: failed
          ? `${name} failed: ${String(data.error?.code ?? data.error?.name ?? 'error')}`
          : `${name}: ${oneLine(previewOfBlocks(data.message?.content)) || 'ok'}`,
      })
      continue
    }
    if (event.type === 'assistant/message') {
      const text = oneLine(previewOfBlocks(data.message?.content))
      if (text !== '') rows.push({ seq: event.seq, kind: 'assistant', text })
    }
  }
  const truncated = rows.length > limit
  const approvals = [...asked.entries()]
    .filter(([id]) => !decided.has(id))
    .map(([, value]) => value)
  const blockingQuestions = [...questions.entries()].map(([callId, value]) => ({
    callId,
    state: 'open',
    answerable: false,
    questions: normalizeQuestions(value),
  }))
  return {
    activity: truncated ? rows.slice(rows.length - limit) : rows,
    truncated,
    approvals,
    questions: blockingQuestions,
    ...(turn === undefined ? {} : { turn }),
    ...(step === undefined ? {} : { step }),
  }
}

/**
 * Read the questions a session can still answer, from its durable projection.
 * @param sessionId - session to inspect.
 * @param signal - read cancellation.
 * @returns pending questions, or none when the deployment mounts no projection.
 */
async function pendingQuestions(ctx, sessionId, signal) {
  let values
  try {
    const result = await ctx.sessionController.projections({ sessionId }, signal)
    values = result?.values
  } catch {
    return []
  }
  const view = values?.userQuestions
  if (view === null || typeof view !== 'object' || !Array.isArray(view.active)) return []
  return view.active
    .filter(item => item?.state === 'open' || item?.state === 'continued')
    .map(item => ({
      callId: String(item.callId),
      state: item.state,
      answerable: item.state === 'continued',
      questions: normalizeQuestions(item.questions),
    }))
}

/** Describe the value of one session result for the model. */
function renderSession(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  const lines = []
  const title = value.title === undefined ? '' : ` "${value.title}"`
  lines.push(`session ${value.sessionId}${title}`)
  if (value.cwd !== undefined) {
    const workspace = value.workspaceTitle === undefined
      ? value.cwd
      : `${value.workspaceTitle} · ${value.cwd}`
    lines.push(`workspace: ${workspace}${value.workspaceCreated === true ? ' (added to the sidebar)' : ''}`)
  }
  if (value.agentPreset !== undefined) lines.push(`preset: ${value.agentPreset}`)
  if (value.delivery !== undefined) {
    lines.push(`delivery: ${value.delivery === 'next-step'
      ? 'steered into the running turn after its current step settled'
      : value.delivery === 'new-turn' ? 'the session was idle, so this starts a new turn'
        : 'queued for the turn after the current one'}`)
  }
  lines.push(`state: ${describeState(value)}`)
  lines.push(`cursor: ${value.cursor}`)
  if (value.reason === 'input-required') {
    lines.push('', 'Call session_progress for the pending question or approval; a parked question can be answered '
      + 'with session_answer, and the user can still answer it in that session first.')
  }
  if (value.output.length === 0) {
    lines.push('', 'no assistant messages were produced in this window (the turn may have ended without a reply)')
  } else {
    lines.push('', 'assistant output (oldest first):')
    for (const item of value.output) lines.push('', `--- seq ${item.seq} ---`, item.text)
    if (value.outputTruncated === true) {
      lines.push('', '[output truncated: older messages were dropped; raise maxMessages or open the session in the sidebar]')
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** One phrase for the current session state. */
function describeState(value) {
  if (value.reason === 'timeout') return 'still working (the wait timed out)'
  if (value.pendingInput.length > 0) {
    const kinds = value.pendingInput.map(kind => (kind === 'other' ? 'an interaction' : kind)).join(', ')
    return `waiting for input (${kinds}): the user must answer it in that session`
  }
  if (value.reason === 'idle') return 'stopped'
  if (value.running) return 'working'
  return 'idle'
}

/** Describe one listing for the model. */
function renderList(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  const lines = [`workspaces (${value.workspaces.length}):`]
  for (const workspace of value.workspaces) {
    lines.push(`- ${workspace.title} · ${workspace.path} · ${workspace.id} · ${workspace.sessions} sessions`)
  }
  lines.push('', `sessions (${value.shown} of ${value.total}, newest first):`)
  for (const session of value.sessions) {
    const title = session.title === undefined ? '' : ` "${session.title}"`
    const where = session.cwd === undefined ? '' : ` · ${session.cwd}`
    const workspace = session.workspaceId === undefined ? ' · no workspace' : ''
    lines.push(`- ${session.sessionId}${title} · ${session.running ? 'working' : 'idle'} · ${relativeTime(session.updatedAt)}${where}${workspace}`)
  }
  if (value.shown === 0) lines.push('- none')
  return [{ type: 'text', text: lines.join('\n') }]
}

/** A short age for one ISO instant. */
function relativeTime(iso) {
  const instant = Date.parse(iso)
  if (!Number.isFinite(instant)) return 'unknown'
  const seconds = Math.max(0, Math.round((Date.now() - instant) / 1_000))
  if (seconds < 60) return 'just now'
  const minutes = Math.round(seconds / 60)
  if (minutes < 60) return `${minutes}m ago`
  const hours = Math.round(minutes / 60)
  if (hours < 24) return `${hours}h ago`
  return `${Math.round(hours / 24)}d ago`
}

/** Describe one cancellation for the model. */
function renderCancel(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  return [{
    type: 'text',
    text: value.cancelled
      ? `session ${value.sessionId}: cancellation requested; the turn is stopping (call session_wait to confirm)`
      : `session ${value.sessionId}: nothing to cancel, it is not working`,
  }]
}

/** Describe one rename for the model. */
function renderRename(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  return [{
    type: 'text',
    text: `session ${value.sessionId} is now titled "${value.title}"; follow-ups still address it by its id`,
  }]
}

/** Describe one progress read for the model. */
function renderProgress(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  const lines = []
  const title = value.title === undefined ? '' : ` "${value.title}"`
  lines.push(`session ${value.sessionId}${title}`)
  const where = value.workspaceTitle === undefined ? value.cwd : value.workspaceTitle
  if (where !== undefined) lines.push(`workspace: ${where}`)
  const position = value.turn === undefined
    ? ''
    : ` · turn ${value.turn}${value.step === undefined ? '' : ` step ${value.step}`}`
  const state = value.running
    ? 'working'
    : value.pendingInput.length > 0 ? 'waiting for input' : 'idle'
  lines.push(`state: ${state}${position}${value.queued > 0 ? ` · ${value.queued} queued` : ''}`)
  lines.push(`cursor: ${value.cursor}`)
  if (value.activity.length === 0) {
    lines.push('', 'no committed activity in this window yet')
  } else {
    lines.push('', 'recent activity (oldest first):')
    for (const item of value.activity) lines.push(`- seq ${item.seq} ${item.kind}: ${item.text}`)
    if (value.activityTruncated === true) lines.push('[older activity omitted]')
  }
  if (value.questions.length > 0) {
    lines.push('', 'questions this session is waiting on:')
    for (const question of value.questions) {
      const where = question.callId === undefined ? '' : ` callId ${question.callId} ·`
      const how = question.answerable
        ? 'answer with session_answer'
        : 'the user must answer it in that session'
      lines.push(`-${where} ${question.state} (${how})`)
      for (const item of question.questions) {
        const options = item.options === undefined
          ? ''
          : ` [${item.options.map(option => option.label).join(' / ')}]`
        lines.push(`  · ${item.id}: ${item.question}${options}`)
      }
    }
  }
  if (value.approvals.length > 0) {
    lines.push('', 'approvals waiting on the user (they must decide in that session):')
    for (const approval of value.approvals) {
      lines.push(`- ${approval.tool}${approval.reason === undefined ? '' : `: ${approval.reason}`}`)
    }
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Describe one transcript read for the model. */
function renderTranscript(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  const lines = []
  const title = value.title === undefined ? '' : ` "${value.title}"`
  lines.push(`session ${value.sessionId}${title}`)
  lines.push(`turns: ${value.turns.join(', ') || 'none'}`)
  if (value.rows.length === 0) {
    lines.push('', 'no committed rows in this window')
  } else {
    lines.push('', 'transcript (oldest first):')
    for (const row of value.rows) {
      const position = row.step === undefined ? `turn ${row.turn}` : `turn ${row.turn} step ${row.step}`
      lines.push(`- seq ${row.seq} · ${position} · ${row.kind}: ${row.text}`)
    }
    if (value.truncated === true) lines.push('[older rows omitted]')
    if (value.cursor !== undefined) lines.push(`[pass beforeSeq: ${value.cursor} to read older rows]`)
  }
  return [{ type: 'text', text: lines.join('\n') }]
}

/** Describe one answer for the model. */
function renderAnswer(_args, value) {
  if (typeof value?.code === 'string') return [{ type: 'text', text: `${value.code}: ${value.message}` }]
  return [{
    type: 'text',
    text: value.accepted
      ? `session ${value.sessionId}: answer delivered${value.callId === undefined ? '' : ` for question ${value.callId}`}`
      : `session ${value.sessionId}: no question is waiting for that callId`,
  }]
}

/** Generic pending card. */
function present(title, kind, rawInput) {
  return { card: 'generic', title, kind, ...(rawInput === undefined ? {} : { rawInput }) }
}

/** Map one thrown failure onto a declared error value. */
function failure(ctx, exec, error, sessionId) {
  if (exec.signal.aborted) throw error
  const code = typeof error?.code === 'string' ? error.code : undefined
  const message = error instanceof Error ? error.message : String(error)
  switch (code) {
    case 'invalid_request':
    case 'path_not_found':
    case 'session_busy':
    case 'subagent_session':
      return fail(code, message, sessionId)
    case 'session/not-found':
      return fail('session_not_found', `Session ${sessionId ?? ''} was not found.`.trim(), sessionId)
    case 'session/agent-busy':
      return fail('session_busy', message, sessionId)
    case 'session/writer-held':
      return fail('session_busy', 'Another process is writing this session.', sessionId)
    case 'session/migration-required':
      return fail('session_busy', message, sessionId)
    case 'session/subagent-session':
      return fail('subagent_session', 'A subagent session belongs to its parent and accepts no delegated task.', sessionId)
    case 'session/title-invalid':
      return fail('invalid_request', 'The title is empty after normalization; provide visible text.', sessionId)
    case 'gateway/bad-request':
      return fail('invalid_request', message, sessionId)
    case 'agent-preset/not-found':
    case 'agent-preset/invalid':
      return fail('invalid_request', message, sessionId)
    case 'workspace/not-found':
      return fail('path_not_found', message, sessionId)
    default: {
      ctx.logger?.warn?.(`session-delegation: session operation failed: ${message}`)
      return fail('internal_error', `The session operation failed: ${message}`, sessionId)
    }
  }
}

/**
 * Register the delegation tools and their shared guidance.
 * @param ctx - Context owning the tool registry and the Host Session services.
 * @param config - Optional `{ maxWaitSeconds, allowSubagentCallers }`.
 */
export function apply(ctx, config) {
  const maxWaitSeconds = clampInteger(config?.maxWaitSeconds, MAX_WAIT_SECONDS, 1, 3_600)
  const allowSubagentCallers = config?.allowSubagentCallers === true
  const interceptQuestions = config?.interceptQuestions === true
  const questionGraceMs = clampInteger(config?.questionGraceMs, QUESTION_GRACE_MS, 0, 3_600_000)
  const defaultWaitSeconds = Math.min(DEFAULT_WAIT_SECONDS, maxWaitSeconds)

  /** Per-plugin question routing: created workers, non-workers, parked questions, and waiters. */
  const state = {
    workers: new Set(),
    foreign: new Set(),
    parked: new Map(),
    parkWaiters: new Map(),
    graceMs: questionGraceMs,
    steps: new Map(),
    stepWaiters: new Map(),
  }

  // Track step boundaries so steering can wait for the current step — its tool
  // calls and its streamed reply — to settle before the message is spliced in.
  ctx.on('session/event', (session, event) => {
    if (event?.type === 'step/start') state.steps.set(session.id, 'open')
    else if (event?.type === 'step/end' || event?.type === 'turn/end') {
      state.steps.set(session.id, 'closed')
      notifyStep(state, session.id)
    }
  })

  // Run before the shipped answerers so a delegated session's question can be
  // answered by the coordinator; the user's own card still opens and wins
  // whenever it answers first.
  if (interceptQuestions) {
    ctx.on('user-questions/request', (request, next) => {
      const agent = request.agent
      if (agent === undefined) return next()
      // A session created in this process: take over the lifetime up front so the
      // user's card closes as soon as the coordinator answers.
      if (state.workers.has(agent.id)) return beginInterception(state, agent.id, request, next)
      // A session adopted after a restart: let the card open at once and decide
      // from the durable marker; this first question keeps its original lifetime.
      const uiPath = Promise.resolve().then(() => next()).then(
        value => ({ kind: 'ui', value }),
        error => ({ kind: 'ui-error', error }),
      )
      return (async () => {
        if (!await isDelegatedWorker(ctx, state, agent.id)) return uiPath
        return interceptQuestion(state, agent.id, request, uiPath, undefined)
      })()
    }, true)
  }

  const waitHelp = `Seconds to block until the session stops, up to ${maxWaitSeconds}; `
    + 'omit or 0 to return immediately.'
  const waitToolHelp = `Seconds to wait before reporting that the session is still working, up to ${maxWaitSeconds}; `
    + `defaults to ${defaultWaitSeconds}.`

  ctx.systemPrompt.section({
    name: 'tool:session-delegation',
    order: ctx.systemPrompt.getSectionOrder('TOOL_SUBAGENT'),
    text: ({ scope }) => (ctx.tools.get('session_create', scope) === undefined
      && ctx.tools.get('session_delegate', scope) === undefined)
      ? ''
      : 'Sessions you create are independent conversations that appear in the user\'s sidebar; the user can open, '
        + 'continue, or archive them. Create one when the user asks for another session or when work should run as its '
        + 'own conversation, and tell the user its title and id. Delegate only to sessions this conversation created or '
        + 'the user named, and do not create sessions from a session that was delegated to you unless the user asks. '
        + 'Follow a session by waiting on it and reading its assistant messages, or peek at what it is doing with '
        + 'session_progress while it works; a delegated subagent cannot use these tools.',
  })

  /** Refuse a caller that must not mint sessions, or return undefined. */
  const callerFailure = (agent) => {
    if (agent === undefined) return fail('internal_error', 'The session operation needs a calling session.')
    if (!allowSubagentCallers && isDelegatedSubagent(agent)) {
      return fail('subagent_session', 'A delegated subagent cannot create or drive sessions.')
    }
    return undefined
  }

  ctx.tools.register(defineTool({
    name: 'session_create',
    description: CREATE_DESCRIPTION,
    parameters: {
      workspace: { type: 'string', description: WORKSPACE_HELP },
      cwd: { type: 'string', description: CWD_HELP },
      title: { type: 'string', description: 'Session title shown in the sidebar, in the user\'s language. Omit to let it derive from the first task.' },
      task: { type: 'string', description: 'First instruction delivered to the new session. Omit to create an empty session.' },
      agentPreset: { type: 'string', description: 'Agent preset id for the new session; omit for the deployment default.' },
      waitSeconds: { type: 'integer', description: waitHelp },
    },
    output: { schema: SESSION_OUTPUT, render: renderSession },
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const agent = exec.agent
      const task = typeof args.task === 'string' ? args.task.trim() : ''
      const waitSeconds = clampInteger(args.waitSeconds, 0, 0, maxWaitSeconds)
      if (task === '' && waitSeconds > 0) {
        return fail('invalid_request', 'waitSeconds needs a task: without a task the new session has nothing to run.')
      }
      const callerDirectory = ctx.get('workingDirectory')?.get(agent.session) ?? agent.session.header.cwd
      let resolved
      try {
        resolved = await resolveWorkspace(ctx, args, callerDirectory)
      } catch (error) {
        return failure(ctx, exec, error)
      }
      const { workspace, created } = resolved
      let createdSession
      try {
        createdSession = await ctx.sessionController.create({
          workspaceId: workspace.id,
          ...(args.agentPreset === undefined ? {} : { agentPreset: args.agentPreset }),
        })
      } catch (error) {
        const rejected = failure(ctx, exec, error)
        return created
          ? { ...rejected, message: `${rejected.message} (workspace "${workspace.title}" was added to the sidebar)` }
          : rejected
      }
      const sessionId = createdSession.sessionId
      state.workers.add(sessionId)
      const title = args.title !== undefined && args.title.trim() !== '' && renameSession(ctx, sessionId, args.title.trim())
        ? args.title.trim()
        : titleOf(ctx, ctx.get('sessions')?.get(sessionId))
      const base = {
        sessionId,
        ...(title === undefined ? {} : { title }),
        ...workspaceFields(workspace),
        workspaceCreated: created,
        ...(createdSession.agentPreset === undefined ? {} : { agentPreset: createdSession.agentPreset }),
      }
      if (task === '') {
        try {
          return { ...base, ...(await sampleState(ctx, sessionId, exec.signal)), output: [] }
        } catch (error) {
          return failure(ctx, exec, error, sessionId)
        }
      }
      let delivery = 'next-turn'
      try {
        delivery = await deliverTask(ctx, state, sessionId, task, 'queue', agent, exec.signal)
      } catch (error) {
        const rejected = failure(ctx, exec, error, sessionId)
        return { ...rejected, message: `${rejected.message} (session ${sessionId} was created)` }
      }
      try {
        if (waitSeconds > 0) {
          return { delivery, ...base, ...(await awaitStop(ctx, state, sessionId, -1, waitSeconds, DEFAULT_MAX_MESSAGES, exec.signal)) }
        }
        return { delivery, ...base, ...(await sampleState(ctx, sessionId, exec.signal)), output: [] }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Create session', 'other', args.title ?? args.task ?? args.workspace),
  }))

  ctx.tools.register(defineTool({
    name: 'session_delegate',
    description: DELEGATE_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Target session id from session_create or session_list.' },
      task: { type: 'string', required: true, description: 'Instruction delivered to the session as a user message.' },
      mode: {
        type: 'string',
        enum: ['queue', 'steer'],
        description: 'queue delivers after the current turn; steer inserts into the running turn. Defaults to queue.',
      },
      waitSeconds: { type: 'integer', description: waitHelp },
      afterSeq: {
        type: 'integer',
        description: 'Cursor from a previous result; when waiting, only newer assistant messages are returned. Defaults to -1 (latest).',
      },
    },
    output: { schema: SESSION_OUTPUT, render: renderSession },
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const agent = exec.agent
      const sessionId = args.sessionId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      if (sessionId === agent.session.id) {
        return fail('invalid_request', 'A session cannot delegate to itself; send the task as this turn\'s work instead.')
      }
      const task = args.task.trim()
      if (task === '') return fail('invalid_request', 'task must not be blank.')
      const workspace = workspaceOfSession(ctx, sessionId)
      const targetCwd = ctx.get('sessions')?.get(sessionId)?.header.cwd
      const mode = args.mode === 'steer' ? 'steer' : 'queue'
      const base = {
        sessionId,
        ...(targetCwd === undefined ? {} : { cwd: targetCwd }),
        ...(workspace === undefined ? {} : workspaceFields(workspace)),
      }
      let delivery
      try {
        delivery = await deliverTask(ctx, state, sessionId, task, mode, agent, exec.signal)
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
      const waitSeconds = clampInteger(args.waitSeconds, 0, 0, maxWaitSeconds)
      try {
        if (waitSeconds > 0) {
          const afterSeq = clampInteger(args.afterSeq, -1, -1, Number.MAX_SAFE_INTEGER)
          return { delivery, ...base, ...(await awaitStop(ctx, state, sessionId, afterSeq, waitSeconds, DEFAULT_MAX_MESSAGES, exec.signal)) }
        }
        return { delivery, ...base, ...(await sampleState(ctx, sessionId, exec.signal)), output: [] }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Delegate to session', 'other', args.sessionId),
  }))

  ctx.tools.register(defineTool({
    name: 'session_wait',
    description: WAIT_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session to follow.' },
      afterSeq: {
        type: 'integer',
        description: 'Cursor from the previous result; only newer assistant messages are returned. Defaults to -1 (latest).',
      },
      timeoutSeconds: { type: 'integer', description: waitToolHelp },
      maxMessages: { type: 'integer', description: `Assistant messages to return, from ${1} to ${MAX_MAX_MESSAGES}; defaults to ${DEFAULT_MAX_MESSAGES}.` },
    },
    output: { schema: SESSION_OUTPUT, render: renderSession },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      const timeoutSeconds = clampInteger(args.timeoutSeconds, defaultWaitSeconds, 1, maxWaitSeconds)
      const maxMessages = clampInteger(args.maxMessages, DEFAULT_MAX_MESSAGES, 1, MAX_MAX_MESSAGES)
      const afterSeq = clampInteger(args.afterSeq, -1, -1, Number.MAX_SAFE_INTEGER)
      const workspace = workspaceOfSession(ctx, sessionId)
      const targetCwd = ctx.get('sessions')?.get(sessionId)?.header.cwd
      const base = {
        sessionId,
        ...(targetCwd === undefined ? {} : { cwd: targetCwd }),
        ...(workspace === undefined ? {} : workspaceFields(workspace)),
      }
      try {
        return { ...base, ...(await awaitStop(ctx, state, sessionId, afterSeq, timeoutSeconds, maxMessages, exec.signal)) }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Wait for session', 'read', args.sessionId),
  }))

  ctx.tools.register(defineTool({
    name: 'session_list',
    description: LIST_DESCRIPTION,
    parameters: {
      workspace: { type: 'string', description: 'Workspace id, title, or directory path to list only that workspace\'s sessions.' },
      limit: { type: 'integer', description: `Sessions to return, from 1 to ${MAX_LIST_LIMIT}; defaults to ${DEFAULT_LIST_LIMIT}.` },
      includeSubagents: { type: 'boolean', description: 'Include sessions created by a subagent call. Defaults to false.' },
      includeBlank: { type: 'boolean', description: 'Include sessions with no turn yet. Defaults to false.' },
    },
    output: { schema: LIST_OUTPUT, render: renderList },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const limit = clampInteger(args.limit, DEFAULT_LIST_LIMIT, 1, MAX_LIST_LIMIT)
      let filter
      try {
        filter = args.workspace === undefined
          ? undefined
          : (await resolveWorkspace(ctx, { workspace: args.workspace }, undefined, false)).workspace
      } catch (error) {
        return failure(ctx, exec, error)
      }
      let summaries
      try {
        summaries = (await ctx.sessionController.list({}, exec.signal)).items
      } catch (error) {
        return failure(ctx, exec, error)
      }
      const workspaces = ctx.workspaceRegistry.list().slice(0, MAX_LISTED_WORKSPACES)
      const ownerOf = new Map()
      for (const workspace of ctx.workspaceRegistry.list()) {
        for (const sessionId of workspace.sessionIds) ownerOf.set(sessionId, workspace)
      }
      const matched = summaries.filter((summary) => {
        if (args.includeSubagents !== true && summary.origin === 'subagent') return false
        if (args.includeBlank !== true && summary.blank) return false
        if (filter !== undefined && !filter.sessionIds.includes(summary.sessionId)) return false
        return true
      })
      const sessions = matched.slice(0, limit).map((summary) => {
        const owner = ownerOf.get(summary.sessionId)
        const title = summary.projections?.values?.title
        return {
          sessionId: summary.sessionId,
          ...(typeof title === 'string' && title !== '' ? { title } : {}),
          ...(summary.cwd === undefined ? {} : { cwd: summary.cwd }),
          ...(owner === undefined ? {} : { workspaceId: owner.id }),
          running: summary.running,
          blank: summary.blank,
          updatedAt: new Date(summary.updatedAt).toISOString(),
        }
      })
      return {
        workspaces: workspaces.map(workspace => ({
          id: workspace.id,
          title: workspace.title,
          path: workspace.path,
          sessions: workspace.sessionIds.length,
        })),
        sessions,
        shown: sessions.length,
        total: matched.length,
      }
    },
    presentCall: () => present('List sessions', 'read'),
  }))

  ctx.tools.register(defineTool({
    name: 'session_progress',
    description: PROGRESS_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session to inspect.' },
      maxActivity: {
        type: 'integer',
        description: `Activity rows to return; defaults to ${DEFAULT_ACTIVITY}. There is no upper bound: ask for as many `
          + 'as you need, and the read window grows with it up to the whole session log.',
      },
    },
    output: { schema: PROGRESS_OUTPUT, render: renderProgress },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      const limit = clampInteger(args.maxActivity, DEFAULT_ACTIVITY, 1, MAX_ACTIVITY)
      const live = ctx.get('sessions')?.get(sessionId)
      const workspace = workspaceOfSession(ctx, sessionId)
      const inbox = ctx.get('agents')?.get?.(sessionId)?.inbox
      try {
        const current = await sampleState(ctx, sessionId, exec.signal)
        const activity = await readActivity(
          ctx, sessionId, limit,
          Math.min(PROGRESS_MAX_MESSAGES, Math.max(PROGRESS_MIN_MESSAGES, limit)),
          exec.signal,
        )
        const pending = await pendingQuestions(ctx, sessionId, exec.signal)
        const parked = parkedOf(state, sessionId).map(entry => ({
          state: 'parked',
          answerable: true,
          questions: entry.questions,
        }))
        // A blocking call appears both parked and in the log; keep one row per question id.
        const knownQuestionIds = new Set([...parked, ...pending]
          .flatMap(entry => entry.questions.map(question => question.id)))
        const questions = [
          ...parked,
          ...pending,
          ...activity.questions.filter(entry => !entry.questions.some(question => knownQuestionIds.has(question.id))),
        ]
        const title = titleOf(ctx, live)
        return {
          sessionId,
          ...(title === undefined ? {} : { title }),
          ...(live?.header?.cwd === undefined ? {} : { cwd: live.header.cwd }),
          ...(workspace === undefined ? {} : workspaceFields(workspace)),
          running: current.running,
          cursor: current.cursor,
          pendingInput: current.pendingInput,
          queued: inbox === undefined ? 0 : inbox.nextTurn.length + inbox.nextStep.length,
          ...(activity.turn === undefined ? {} : { turn: activity.turn }),
          ...(activity.step === undefined ? {} : { step: activity.step }),
          activity: activity.activity,
          ...(activity.truncated ? { activityTruncated: true } : {}),
          questions,
          approvals: activity.approvals,
        }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Read session progress', 'read', args.sessionId),
  }))

  ctx.tools.register(defineTool({
    name: 'session_transcript',
    description: TRANSCRIPT_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session to read.' },
      turn: { type: 'integer', description: 'Exact turn number to read; takes precedence over turns.' },
      turns: {
        type: 'integer',
        description: `How many of the most recent turns to read, from 1 to ${TRANSCRIPT_MAX_TURNS}; defaults to ${TRANSCRIPT_DEFAULT_TURNS}.`,
      },
      includeReasoning: {
        type: 'boolean',
        description: 'Include the model\'s reasoning blocks for those turns. Defaults to false.',
      },
      maxRows: {
        type: 'integer',
        description: `Rows to return, from 1 to ${TRANSCRIPT_MAX_ROWS}; defaults to ${TRANSCRIPT_DEFAULT_ROWS}.`,
      },
      beforeSeq: {
        type: 'integer',
        description: 'Read only events older than this seq. Pass the cursor of a previous result to page backwards '
          + 'through the session log; omit it to read the newest turns.',
      },
    },
    output: { schema: TRANSCRIPT_OUTPUT, render: renderTranscript },
    isConcurrencySafe: () => true,
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      const includeReasoning = args.includeReasoning === true
      const maxRows = clampInteger(args.maxRows, TRANSCRIPT_DEFAULT_ROWS, 1, TRANSCRIPT_MAX_ROWS)
      const turns = clampInteger(args.turns, TRANSCRIPT_DEFAULT_TURNS, 1, TRANSCRIPT_MAX_TURNS)
      const live = ctx.get('sessions')?.get(sessionId)
      try {
        let throughSeq
        if (args.turn !== undefined) {
          const outline = await turnOutlineOf(ctx, sessionId, exec.signal)
          const entry = outline.find(item => item?.turn === args.turn)
          if (entry === undefined) {
            return fail('invalid_request', `Turn ${args.turn} is not in this session's committed turns.`, sessionId)
          }
          const next = outline.find(item => item?.turn === args.turn + 1)
          if (next !== undefined && typeof next.seq === 'number') throughSeq = next.seq - 1
        }
        const result = await readTranscript(ctx, sessionId, {
          turn: args.turn,
          turns,
          includeReasoning,
          maxRows,
          throughSeq,
          beforeSeq: args.beforeSeq,
        }, exec.signal)
        const title = titleOf(ctx, live)
        return {
          sessionId,
          ...(title === undefined ? {} : { title }),
          turns: result.turns,
          rows: result.rows,
          ...(result.truncated ? { truncated: true } : {}),
          ...(result.cursor === undefined ? {} : { cursor: result.cursor }),
        }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Read session transcript', 'read', args.sessionId),
  }))

  ctx.tools.register(defineTool({
    name: 'session_answer',
    description: ANSWER_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session waiting on the question.' },
      callId: {
        type: 'string',
        description: 'Question callId reported by session_progress. Omit it for a blocking question that '
          + 'session_progress reports as parked, which carries no callId.',
      },
      answers: {
        type: 'array',
        required: true,
        description: 'One item per question of that call, each naming the question id exactly once.',
        items: {
          type: 'object',
          additionalProperties: false,
          properties: {
            id: { type: 'string', required: true, description: 'Question id from session_progress.' },
            selected: {
              type: 'array',
              required: true,
              items: { type: 'string' },
              description: 'Selected option labels, or an empty list for a free-text-only answer.',
            },
            custom: { type: 'string', description: 'Optional free-text answer.' },
          },
        },
      },
    },
    output: { schema: ANSWER_OUTPUT, render: renderAnswer },
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      const callId = args.callId === undefined ? '' : args.callId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      // A parked blocking question is settled through the interception entry;
      // its request carries no callId, so the batch alone identifies it.
      const parked = parkedOf(state, sessionId)[0]
      if (parked !== undefined) {
        const batch = validateAnswerBatch(parked.questions, args.answers)
        if (batch === undefined) {
          return fail(
            'invalid_request',
            `The answer batch must name each of the ${String(parked.questions.length)} pending questions exactly once.`,
            sessionId,
          )
        }
        parked.resolve(batch)
        return { sessionId, accepted: true, ...(callId === '' ? {} : { callId }) }
      }
      if (callId === '') {
        return fail('invalid_request', 'No parked question is waiting; pass the callId session_progress reported.', sessionId)
      }
      const userQuestions = ctx.get('userQuestions')
      if (userQuestions === undefined) {
        return fail('internal_error', 'This deployment mounts no user-question service.')
      }
      const agent = ctx.get('agents')?.get?.(sessionId)
      if (agent === undefined) {
        return fail('session_busy', 'That session is not live; a question can only be answered while its session waits.', sessionId)
      }
      const pending = await pendingQuestions(ctx, sessionId, exec.signal)
      const target = pending.find(item => item.callId === callId)
      if (target === undefined) {
        return fail('invalid_request', 'No question is waiting for that callId in this session.', sessionId)
      }
      if (target.state !== 'continued') {
        return fail(
          'session_busy',
          'That question is blocking its session in the shipped ask mode; the user must answer it in that session.',
          sessionId,
        )
      }
      try {
        const accepted = userQuestions.answer(agent, callId, {
          answers: args.answers.map(item => ({
            id: item.id,
            selected: [...item.selected],
            ...(item.custom === undefined ? {} : { custom: item.custom }),
          })),
        })
        return { sessionId, callId, accepted: accepted === true }
      } catch (error) {
        const code = typeof error?.code === 'string' ? error.code : undefined
        if (code === 'REPLY_QUEUED') {
          return fail('session_busy', 'A reply is already queued for that question.', sessionId)
        }
        if (code === 'BAD_ANSWER') {
          return fail('invalid_request', 'The answer batch must name each question of that call exactly once.', sessionId)
        }
        if (code === 'CALLER_NOT_LIVE') {
          return fail('session_busy', 'That session is not live; a question can only be answered while its session waits.', sessionId)
        }
        if (code === 'DELEGATED_CALLER') {
          return fail('subagent_session', 'A subagent session cannot take an answer.', sessionId)
        }
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Answer session question', 'other', args.callId),
  }))

  ctx.tools.register(defineTool({
    name: 'session_rename',
    description: RENAME_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session to rename.' },
      title: {
        type: 'string',
        required: true,
        description: 'New title in the user\'s language: a short description of the session\'s work.',
      },
    },
    output: { schema: RENAME_OUTPUT, render: renderRename },
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      const title = args.title.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      if (title === '') return fail('invalid_request', 'title must not be blank.')
      try {
        const renamed = await ctx.sessionController.rename({ sessionId, title })
        return { sessionId, title: renamed.title, seq: renamed.seq }
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
    },
    presentCall: args => present('Rename session', 'other', args.title),
  }))

  ctx.tools.register(defineTool({
    name: 'session_cancel',
    description: CANCEL_DESCRIPTION,
    parameters: {
      sessionId: { type: 'string', required: true, description: 'Session whose current turn should stop.' },
    },
    output: { schema: CANCEL_OUTPUT, render: renderCancel },
    async execute(args, exec) {
      const refusal = callerFailure(exec.agent)
      if (refusal !== undefined) return refusal
      const sessionId = args.sessionId.trim()
      if (sessionId === '') return fail('invalid_request', 'sessionId must not be blank.')
      let state
      try {
        state = await sampleState(ctx, sessionId, exec.signal)
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
      if (!state.running) return { sessionId, cancelled: false }
      try {
        await ctx.sessionController.cancel({ sessionId })
      } catch (error) {
        return failure(ctx, exec, error, sessionId)
      }
      return { sessionId, cancelled: true }
    },
    presentCall: args => present('Cancel session turn', 'other', args.sessionId),
  }))
}
