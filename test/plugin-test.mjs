/**
 * Offline harness for the session-delegation plugin: builds a fake Host
 * context, runs every tool, validates each canonical value against the
 * declared output schema, and renders it.
 */
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const installRoot = process.env.DSH_INSTALL_DIR
const toolsEntry = pathToFileURL(join(installRoot, '..', 'dsh-tools', 'lib', 'index.js')).href

const pluginEntry = pathToFileURL(join(here, '..', 'index.js')).href
const { assertSupportedJsonSchema, validateJsonSchemaValue } = await import(toolsEntry)
if (typeof assertSupportedJsonSchema !== 'function' || typeof validateJsonSchemaValue !== 'function') {
  throw new Error('dsh-tools exports missing')
}
const plugin = await import(pluginEntry)

let failures = 0
const check = (label, condition, detail) => {
  if (condition) {
    console.log(`  ok   ${label}`)
    return
  }
  failures += 1
  console.log(`  FAIL ${label}${detail === undefined ? '' : ` :: ${detail}`}`)
}

const WORKSPACE = { id: 'ws-1', title: 'proj', path: 'C:\\proj', sessionIds: ['session-worker'] }

function makeContext(options = {}) {
  const registered = new Map()
  const sessions = new Map()
  const delivered = []
  const calls = []
  let created = 0
  let workspaces = options.workspaces ?? [{ ...WORKSPACE, sessionIds: [] }]

  const addLiveSession = (sessionId, cwd) => {
    sessions.set(sessionId, { id: sessionId, header: { id: sessionId, cwd }, seq: 12 })
  }

  const agentFor = (sessionId) => {
    const session = sessions.get(sessionId)
    if (session === undefined) return undefined
    return {
      id: sessionId,
      session,
      followup(message) { delivered.push({ sessionId, mode: 'queue', message }) },
      steer(message) { delivered.push({ sessionId, mode: 'steer', message }) },
    }
  }

  const listeners = new Map()
  const ctx = {
    logger: { warn: message => calls.push(['warn', message]) },
    on: (name, listener, options) => {
      calls.push(['on', name, options === true])
      listeners.set(name, listener)
      return () => listeners.delete(name)
    },
    tools: {
      register: (definition) => {
        registered.set(definition.name, definition)
        return () => registered.delete(definition.name)
      },
      get: (name) => registered.get(name),
    },
    systemPrompt: {
      section: (section) => { calls.push(['section', section.name]); return () => {} },
      getSectionOrder: () => 2800,
    },
    get(name) {
      if (name === 'sessions') {
        return {
          get: id => sessions.get(id),
          flush: async (session) => { calls.push(['flush', session.id]); return true },
        }
      }
      if (name === 'workingDirectory') return { get: () => options.callerCwd ?? 'C:\\proj' }
      if (name === 'userQuestions') {
        return {
          answer: (agent, callId, answer) => {
            calls.push(['answer', { sessionId: agent?.id, callId, answer }])
            if (options.answerError !== undefined) throw options.answerError
            return options.answerAccepted !== false
          },
        }
      }
      if (name === 'agents') {
        return {
          get: (sessionId) => (sessions.has(sessionId)
            ? { id: sessionId, session: sessions.get(sessionId), inbox: options.inbox ?? { nextTurn: [], nextStep: [] } }
            : undefined),
        }
      }
      if (name === 'sessionTitle') {
        return options.titles === false ? undefined : {
          get: session => (session === undefined ? undefined : { title: options.titleOf ?? 'Coordinator' }),
          rename: (session, title) => {
            if (title.trim() === '') throw new Error('empty title')
            calls.push(['rename', session.id, title])
            return { title }
          },
        }
      }
      return undefined
    },
    sessionController: {
      async create(request) {
        calls.push(['create', request])
        if (options.createError !== undefined) throw options.createError
        const sessionId = `session-worker-${++created}`
        addLiveSession(sessionId, workspaces.find(w => w.id === request.workspaceId)?.path ?? 'C:\\proj')
        return { sessionId, ...(request.agentPreset === undefined ? {} : { agentPreset: request.agentPreset }) }
      },
      async resolveAgent(sessionId) {
        calls.push(['resolveAgent', sessionId])
        if (options.resolveError !== undefined) throw options.resolveError
        if (options.unknownSessions?.includes(sessionId)) {
          return { error: Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' }) }
        }
        const agent = agentFor(sessionId)
        if (agent === undefined) {
          return { error: Object.assign(new Error(`session "${sessionId}" not found`), { code: 'session/not-found' }) }
        }
        return { agent }
      },
      async rename(request) {
        calls.push(['renameSession', request])
        if (options.renameError !== undefined) throw options.renameError
        return { title: request.title, seq: 42 }
      },
      async wait(request, signal) {
        calls.push(['wait', request])
        if (signal?.aborted) throw signal.reason
        if (options.waitDelayMs !== undefined) {
          await new Promise((resolve) => {
            const timer = setTimeout(resolve, options.waitDelayMs)
            signal?.addEventListener('abort', () => { clearTimeout(timer); resolve() }, { once: true })
          })
        }
        if (signal?.aborted) throw signal.reason
        if (options.waitError !== undefined) throw options.waitError
        const records = (options.outputRecords ?? [
          { event: { seq: 11, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'second answer' }] } } } },
          { event: { seq: 9, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'first answer' }] } } } },
        ])
        return {
          reason: options.waitReason ?? 'idle',
          state: { cursor: 12, active: true, running: false, queue: [], pendingInput: options.pendingInput ?? [] },
          output: { records, truncated: options.outputTruncated ?? false },
        }
      },
      async state(request, signal) {
        calls.push(['state', request])
        if (signal?.aborted) throw signal.reason
        if (options.stateError !== undefined) throw options.stateError
        return {
          cursor: 12,
          active: true,
          running: options.running ?? false,
          queue: null,
          pendingInput: options.pendingInput ?? [],
        }
      },
      async projections(request, signal) {
        calls.push(['projections', request])
        if (signal?.aborted) throw signal.reason
        if (options.projectionsError !== undefined) throw options.projectionsError
        return { kind: 'sequenced', asOfSeq: 12, values: options.projectionValues ?? {} }
      },
      async events(request, signal) {
        calls.push(['events', request])
        if (signal?.aborted) throw signal.reason
        if (options.eventsError !== undefined) throw options.eventsError
        return {
          cursor: 12,
          hasMore: false,
          records: options.eventRecords ?? [
            { type: 'event', event: { type: 'turn/start', seq: 8, time: 1, data: { turn: 3 } } },
            { type: 'event', event: { type: 'step/start', seq: 9, time: 2, data: { turn: 3, step: 2 } } },
            { type: 'event', event: { type: 'tool/call', seq: 10, time: 3, data: { turn: 3, step: 2, callId: 'c1', name: 'pwsh', arguments: '{"command":"Start-Sleep -Seconds 20"}' } } },
            { type: 'event', event: { type: 'tool/result', seq: 11, time: 4, data: { turn: 3, step: 2, message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'PROGRESS-DONE' }] } } } },
            { type: 'event', event: { type: 'assistant/message', seq: 12, time: 5, data: { turn: 3, step: 2, message: { content: [{ type: 'text', text: '命令执行完成' }] } } } },
          ],
        }
      },
      async cancel(request) {
        calls.push(['cancel', request])
        if (options.cancelError !== undefined) throw options.cancelError
        return { accepted: true }
      },
      async list(_request, signal) {
        calls.push(['list'])
        if (signal?.aborted) throw signal.reason
        if (options.listError !== undefined) throw options.listError
        return {
          items: options.summaries ?? [
            { sessionId: 'session-worker-1', updatedAt: Date.parse('2026-11-27T04:00:00Z'), running: false, blank: false, cwd: 'C:\\proj', agentAvailable: true, projections: { kind: 'sequenced', asOfSeq: 3, values: { title: 'Worker one' } } },
            { sessionId: 'session-other', updatedAt: Date.parse('2026-11-27T03:00:00Z'), running: true, blank: false, cwd: 'C:\\proj', agentAvailable: true },
            { sessionId: 'session-sub', updatedAt: Date.parse('2026-11-27T02:00:00Z'), running: false, blank: false, cwd: 'C:\\proj', origin: 'subagent', agentAvailable: true },
            { sessionId: 'session-blank', updatedAt: Date.parse('2026-11-27T01:00:00Z'), running: false, blank: true, cwd: 'C:\\proj', agentAvailable: true },
          ],
        }
      },
    },
    workspaceRegistry: {
      list: () => workspaces,
      async resolveByPath(path) {
        calls.push(['resolveByPath', path])
        if (options.resolvePathError !== undefined) throw options.resolvePathError
        const known = workspaces.find(workspace => workspace.path.toLowerCase() === path.toLowerCase())
        if (known !== undefined) return known
        const exists = (options.existingDirs ?? ['C:\\proj', 'C:\\proj\\sub', 'C:\\brand-new'])
          .some(dir => dir.toLowerCase() === path.toLowerCase())
        if (!exists) throw Object.assign(new Error(`ENOENT: no such file or directory, realpath '${path}'`), { code: 'ENOENT' })
        return undefined
      },
      async create(path) {
        calls.push(['createWorkspace', path])
        if (options.workspaceCreateError !== undefined) throw options.workspaceCreateError
        const workspace = { id: `ws-${workspaces.length + 1}`, title: 'newdir', path, sessionIds: [] }
        workspaces = [...workspaces, workspace]
        return workspace
      },
    },
  }
  return { ctx, registered, sessions, delivered, calls, addLiveSession, listeners }
}

const caller = { session: { id: 'session-lead', header: { cwd: 'C:\\proj', origin: undefined, delegationDepth: 0 } } }
const subagentCaller = { session: { id: 'session-sub', header: { cwd: 'C:\\proj', origin: 'subagent', delegationDepth: 1 } } }

function makeExec(agent, options = {}) {
  const controller = new AbortController()
  if (options.aborted === true) controller.abort(new Error('aborted by test'))
  return {
    agent,
    signal: controller.signal,
    deferContext: () => {},
    concludeTurn: () => {},
  }
}

function validate(toolName, definition, value) {
  assertSupportedJsonSchema(definition.output.schema)
  const violations = validateJsonSchemaValue(definition.output.schema, value, 'value')
  check(`${toolName}: value matches its output schema`, violations.length === 0, violations.join('; '))
  let blocks
  try {
    blocks = definition.output.render({}, value)
  } catch (error) {
    check(`${toolName}: render does not throw`, false, String(error))
    return
  }
  check(`${toolName}: render returns text blocks`, Array.isArray(blocks) && blocks.length > 0
    && blocks.every(block => block.type === 'text' && typeof block.text === 'string'), JSON.stringify(blocks)?.slice(0, 200))
}

function tool(name, registered) {
  const definition = registered.get(name)
  if (definition === undefined) throw new Error(`tool ${name} was not registered`)
  return definition
}

console.log('plugin exports:', Object.keys(plugin).join(', '))
check('plugin declares its Loader name', plugin.name === 'session-delegation')
check('plugin declares injected services', Array.isArray(plugin.inject) && plugin.inject.includes('sessionController'))

// ---- registration -------------------------------------------------------
{
  const { ctx, registered, calls } = makeContext()
  plugin.apply(ctx, {})
  check('registers nine tools', registered.size === 9, [...registered.keys()].join(','))
  for (const name of ['session_create', 'session_delegate', 'session_wait', 'session_progress', 'session_transcript', 'session_answer', 'session_list', 'session_cancel', 'session_rename']) {
    check(`registers ${name}`, registered.has(name))
    const definition = registered.get(name)
    let supported = true
    try {
      assertSupportedJsonSchema(definition.parameters)
      assertSupportedJsonSchema(definition.output.schema)
    } catch (error) {
      supported = false
      console.log(String(error))
    }
    check(`${name}: schemas stay inside the enforced subset`, supported)
    check(`${name}: parameter root is an object`, definition.parameters.type === 'object')
    check(`${name}: execute is callable`, typeof definition.execute === 'function')
  }
  check('adds one system prompt section', calls.some(call => call[0] === 'section' && call[1] === 'tool:session-delegation'))
}

// ---- session_create -----------------------------------------------------
{
  const { ctx, registered, calls, delivered } = makeContext({ running: true })
  plugin.apply(ctx, {})
  const create = tool('session_create', registered)

  let argsRejected = false
  try {
    await create.execute({ waitSeconds: 'soon' }, makeExec(caller))
  } catch (error) {
    argsRejected = String(error).includes('invalid arguments')
  }
  check('create: rejects a wrongly typed argument', argsRejected)

  const value = await create.execute({ title: 'Build worker', task: 'Implement the parser.' }, makeExec(caller))
  validate('session_create', create, value)
  check('create: returns a session id', typeof value.sessionId === 'string' && value.sessionId.startsWith('session-worker-'))
  check('create: reports the workspace', value.workspaceId === 'ws-1' && value.cwd === 'C:\\proj')
  check('create: reports it did not add a workspace', value.workspaceCreated === false)
  check('create: pins the requested title', value.title === 'Build worker')
  check('create: created the session in the workspace', calls.some(call => call[0] === 'create' && call[1].workspaceId === 'ws-1'))
  check('create: renamed the live session', calls.some(call => call[0] === 'rename' && call[2] === 'Build worker'))
  check('create: flushed the target session', calls.some(call => call[0] === 'flush' && call[1] === value.sessionId))
  const first = delivered[0]
  check('create: delivered the task as a queued user message', first !== undefined && first.mode === 'queue' && first.sessionId === value.sessionId)
  check('create: the prompt carries no delegation text', first.message.content.length === 1
    && first.message.content[0].text === 'Implement the parser.', JSON.stringify(first.message.content))
  check('create: the source marks the sending session', first.message.source.kind === 'user'
    && first.message.source.sessionDelegation?.fromSessionId === 'session-lead'
    && first.message.source.sessionDelegation?.fromTitle === 'Coordinator', JSON.stringify(first.message.source))
  check('create: the message is frozen', Object.isFrozen(first.message) && Object.isFrozen(first.message.source.sessionDelegation))
  check('create: reports the session as working', value.running === true)

  // waiting variant
  const waited = await create.execute({ task: 'Say ready', waitSeconds: 5 }, makeExec(caller))
  validate('session_create+wait', create, waited)
  check('create+wait: returns idle with chronological output',
    waited.reason === 'idle' && waited.output.map(item => item.text).join('|') === 'first answer|second answer',
    JSON.stringify(waited.output))
  check('create+wait: cursor comes from the wait state', waited.cursor === 12)

  // empty session
  const empty = await create.execute({}, makeExec(caller))
  validate('session_create(empty)', create, empty)
  check('create(empty): no prompt is delivered', delivered.length === 2)

  // relative cwd resolves against the caller directory
  const relative = await create.execute({ cwd: 'sub' }, makeExec(caller))
  validate('session_create(relative cwd)', create, relative)
  check('create(relative): resolves against the caller directory',
    calls.some(call => call[0] === 'resolveByPath' && call[1] === 'C:\\proj\\sub'),
    JSON.stringify(calls.filter(call => call[0] === 'resolveByPath')))

  // unknown directory is registered as a workspace
  const registeredDir = await create.execute({ cwd: 'C:\\brand-new' }, makeExec(caller))
  validate('session_create(new workspace)', create, registeredDir)
  check('create(new dir): registers the directory', calls.some(call => call[0] === 'createWorkspace' && call[1] === 'C:\\brand-new'))
  check('create(new dir): reports the sidebar addition', registeredDir.workspaceCreated === true)

  // errors
  const both = await create.execute({ workspace: 'proj', cwd: 'C:\\proj' }, makeExec(caller))
  validate('session_create(both)', create, both)
  check('create(both): invalid_request', both.code === 'invalid_request')

  const missing = await create.execute({ workspace: 'C:\\nope' }, makeExec(caller))
  validate('session_create(missing)', create, missing)
  check('create(missing): path_not_found', missing.code === 'path_not_found', JSON.stringify(missing))

  const waitWithoutTask = await create.execute({ waitSeconds: 30 }, makeExec(caller))
  validate('session_create(wait without task)', create, waitWithoutTask)
  check('create(wait without task): invalid_request', waitWithoutTask.code === 'invalid_request', JSON.stringify(waitWithoutTask))

  const blank = await create.execute({ workspace: '   ' }, makeExec(caller))
  validate('session_create(blank)', create, blank)
  check('create(blank): invalid_request', blank.code === 'invalid_request')

  const refusal = await create.execute({ task: 'x' }, makeExec(subagentCaller))
  validate('session_create(subagent)', create, refusal)
  check('create(subagent): refused', refusal.code === 'subagent_session')

  const noAgent = await create.execute({}, makeExec(undefined))
  validate('session_create(no agent)', create, noAgent)
  check('create(no agent): internal_error', noAgent.code === 'internal_error')
}

// ---- prompt rejection keeps the created id ------------------------------
{
  const rejection = Object.assign(new Error('prompt rejected'), { code: 'session/agent-busy' })
  const { ctx, registered } = makeContext({ resolveError: rejection })
  plugin.apply(ctx, {})
  const create = tool('session_create', registered)
  const value = await create.execute({ task: 'work' }, makeExec(caller))
  validate('session_create(prompt rejected)', create, value)
  check('create(prompt rejected): session_busy with the created id',
    value.code === 'session_busy' && typeof value.sessionId === 'string' && value.message.includes('was created'),
    JSON.stringify(value))
}

// ---- session_delegate ---------------------------------------------------
{
  const { ctx, registered, calls, delivered, addLiveSession } = makeContext({ running: true })
  plugin.apply(ctx, {})
  addLiveSession('session-worker', 'C:\\proj')
  const delegate = tool('session_delegate', registered)

  const value = await delegate.execute({ sessionId: 'session-worker', task: 'Next step.' }, makeExec(caller))
  validate('session_delegate', delegate, value)
  check('delegate: queues the task', value.sessionId === 'session-worker' && value.running === true)
  check('delegate: defaults to queue mode', delivered[0].mode === 'queue')
  check('delegate: delivers the task verbatim', delivered[0].message.content[0].text === 'Next step.')
  check('delegate: marks the sending session', delivered[0].message.source.sessionDelegation?.fromSessionId === 'session-lead')
  check('delegate: resolves the target agent', calls.some(call => call[0] === 'resolveAgent' && call[1] === 'session-worker'))

  const steered = await delegate.execute({ sessionId: 'session-worker', task: 'Hurry.', mode: 'steer' }, makeExec(caller))
  validate('session_delegate(steer)', delegate, steered)
  check('delegate(steer): steers the running turn', delivered[1].mode === 'steer')

  const waited = await delegate.execute({ sessionId: 'session-worker', task: 'Report.', waitSeconds: 3, afterSeq: 4 }, makeExec(caller))
  validate('session_delegate(wait)', delegate, waited)
  check('delegate(wait): passes afterSeq through', calls.filter(call => call[0] === 'wait').at(-1)[1].afterSeq === 4)

  const self = await delegate.execute({ sessionId: 'session-lead', task: 'x' }, makeExec(caller))
  validate('session_delegate(self)', delegate, self)
  check('delegate(self): invalid_request', self.code === 'invalid_request')

  const blankTask = await delegate.execute({ sessionId: 'session-worker', task: '  ' }, makeExec(caller))
  validate('session_delegate(blank task)', delegate, blankTask)
  check('delegate(blank task): invalid_request', blankTask.code === 'invalid_request')
}

{
  const { ctx, registered } = makeContext()
  plugin.apply(ctx, {})
  const delegate = tool('session_delegate', registered)
  const value = await delegate.execute({ sessionId: 'session-gone', task: 'x' }, makeExec(caller))
  validate('session_delegate(missing)', delegate, value)
  check('delegate(missing): session_not_found', value.code === 'session_not_found' && value.sessionId === 'session-gone')
}

// ---- session_wait -------------------------------------------------------
{
  const { ctx, registered } = makeContext({ waitReason: 'input-required', pendingInput: ['question'] })
  plugin.apply(ctx, {})
  const wait = tool('session_wait', registered)
  const value = await wait.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_wait(input)', wait, value)
  check('wait: reports input-required', value.reason === 'input-required' && value.pendingInput.includes('question'))
}

{
  const { ctx, registered, calls } = makeContext()
  plugin.apply(ctx, {})
  const wait = tool('session_wait', registered)
  const value = await wait.execute({ sessionId: 'session-worker', timeoutSeconds: 9999, maxMessages: 99, afterSeq: 3 }, makeExec(caller))
  validate('session_wait(clamped)', wait, value)
  const request = calls.find(call => call[0] === 'wait')[1]
  check('wait: caps the timeout at 600s', request.timeoutMs === 600_000, String(request.timeoutMs))
  check('wait: caps messages at 20', request.maxMessages === 20, String(request.maxMessages))
  check('wait: passes afterSeq', request.afterSeq === 3)
}

{
  const truncated = Array.from({ length: 3 }, (_, index) => ({
    event: { seq: 20 + index, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: 'x'.repeat(5000) }] } } },
  }))
  const { ctx, registered } = makeContext({ outputRecords: truncated })
  plugin.apply(ctx, {})
  const wait = tool('session_wait', registered)
  const value = await wait.execute({ sessionId: 'session-worker', maxMessages: 3 }, makeExec(caller))
  validate('session_wait(long output)', wait, value)
  check('wait: truncates long messages', value.outputTruncated === true
    && value.output.every(item => item.text.length <= 4001), JSON.stringify(value.output.map(item => item.text.length)))
}

{
  // Newest-first records with distinct bodies: the budget must drop the oldest, not the conclusion.
  const records = [
    { event: { seq: 22, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `NEWEST ${'c'.repeat(5000)}` }] } } } },
    { event: { seq: 21, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `MIDDLE ${'b'.repeat(5000)}` }] } } } },
    { event: { seq: 20, type: 'assistant/message', data: { message: { content: [{ type: 'text', text: `OLDEST ${'a'.repeat(5000)}` }] } } } },
  ]
  const { ctx, registered } = makeContext({ outputRecords: records })
  plugin.apply(ctx, {})
  const wait = tool('session_wait', registered)
  const value = await wait.execute({ sessionId: 'session-worker', maxMessages: 3 }, makeExec(caller))
  validate('session_wait(truncation direction)', wait, value)
  check('wait: keeps the newest messages when the budget is exhausted',
    value.output.length === 2 && value.output[1].seq === 22 && value.output[0].seq === 21,
    JSON.stringify(value.output.map(item => item.seq)))
  check('wait: keeps the tail of one long message',
    value.output.every(item => item.text.startsWith('…')) && value.output[1].text.endsWith('c'.repeat(50)),
    JSON.stringify(value.output.map(item => item.text.slice(0, 12))))
}

// ---- session_progress ---------------------------------------------------
{
  const inbox = { nextTurn: [{ id: 'm1' }], nextStep: [] }
  const { ctx, registered, calls, addLiveSession } = makeContext({ running: true, inbox })
  plugin.apply(ctx, {})
  addLiveSession('session-worker', 'C:\\proj')
  const progress = tool('session_progress', registered)
  const value = await progress.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_progress', progress, value)
  check('progress: reports the running state', value.running === true)
  check('progress: reports the current coordinates', value.turn === 3 && value.step === 2)
  check('progress: counts queued tasks', value.queued === 1)
  check('progress: opens a page window that scales with the requested rows', calls.some(call => call[0] === 'events'
    && call[1].address.sessionId === 'session-worker' && call[1].maxMessages === 8),
  JSON.stringify(calls.filter(call => call[0] === 'events')))
  check('progress: returns committed activity in order',
    value.activity.map(item => item.kind).join(',') === 'tool-call,tool-result,assistant',
    JSON.stringify(value.activity))
  check('progress: names the tool call', value.activity[0].text.startsWith('pwsh {"command":"Start-Sleep'))
  check('progress: names the tool result', value.activity[1].text === 'pwsh: PROGRESS-DONE')
  check('progress: keeps the assistant text', value.activity[2].text === '命令执行完成')
  check('progress: never reports truncation for a small window', value.activityTruncated === undefined)
}

{
  const records = [
    { type: 'event', event: { type: 'tool/call', seq: 20, time: 1, data: { turn: 4, step: 1, callId: 'a', name: 'read', arguments: '{"file_path":"x"}' } } },
    { type: 'event', event: { type: 'tool/result', seq: 21, time: 2, data: { turn: 4, step: 1, message: { source: { kind: 'tool', callId: 'a' }, content: [] }, error: { name: 'Error', code: 'ENOENT' } } } },
    { type: 'event', event: { type: 'tool/call', seq: 22, time: 3, data: { turn: 4, step: 1, callId: 'b', name: 'bash', arguments: '{"command":"ls"}' } } },
  ]
  const { ctx, registered } = makeContext({ eventRecords: records })
  plugin.apply(ctx, {})
  const progress = tool('session_progress', registered)
  const value = await progress.execute({ sessionId: 'session-worker', maxActivity: 2 }, makeExec(caller))
  validate('session_progress(window)', progress, value)
  check('progress: keeps the newest rows only', value.activity.length === 2
    && value.activity[0].kind === 'tool-error' && value.activity[1].kind === 'tool-call', JSON.stringify(value.activity))
  check('progress: marks a failed tool call', value.activity[0].text === 'read failed: ENOENT')
  check('progress: reports truncation', value.activityTruncated === true)
}

{
  const missing = Object.assign(new Error('session "session-gone" not found'), { code: 'session/not-found' })
  const { ctx, registered } = makeContext({ eventsError: missing })
  plugin.apply(ctx, {})
  const progress = tool('session_progress', registered)
  const value = await progress.execute({ sessionId: 'session-gone' }, makeExec(caller))
  validate('session_progress(missing)', progress, value)
  check('progress(missing): session_not_found', value.code === 'session_not_found')
}

// ---- pending questions and approvals ------------------------------------
{
  const projectionValues = {
    userQuestions: {
      active: [
        { callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: 'Which database?', header: 'DB', options: [{ label: 'Postgres' }, { label: 'SQLite', description: 'local' }] }] },
      ],
      settled: [],
    },
    turnOutline: [],
  }
  const eventRecords = [
    { type: 'event', event: { type: 'tool/call', seq: 30, time: 1, data: { turn: 4, step: 1, callId: 'c9', name: 'pwsh', arguments: '{"command":"rm -rf build"}' } } },
    { type: 'event', event: { type: 'approval/asked', seq: 31, time: 2, data: { id: 'ap-1', toolName: 'pwsh', reason: 'remove build output' } } },
    { type: 'event', event: { type: 'approval/asked', seq: 32, time: 3, data: { id: 'ap-2', toolName: 'write' } } },
    { type: 'event', event: { type: 'approval/decided', seq: 33, time: 4, data: { id: 'ap-2', outcome: 'allowed-once' } } },
  ]
  const { ctx, registered } = makeContext({ projectionValues, eventRecords, running: true, pendingInput: ['approval', 'question'] })
  plugin.apply(ctx, {})
  const progress = tool('session_progress', registered)
  const value = await progress.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_progress(pending)', progress, value)
  check('progress: reports a continued question with its ids and options',
    value.questions.length === 1 && value.questions[0].callId === 'call-1'
    && value.questions[0].questions[0].id === 'q1'
    && value.questions[0].questions[0].options.map(option => option.label).join(',') === 'Postgres,SQLite',
    JSON.stringify(value.questions))
  check('progress: reports only undecided approvals',
    value.approvals.length === 1 && value.approvals[0].tool === 'pwsh' && value.approvals[0].reason === 'remove build output',
    JSON.stringify(value.approvals))
}

// ---- session_answer -----------------------------------------------------
{
  const projectionValues = {
    userQuestions: {
      active: [{ callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: 'Which database?' }] }],
      settled: [],
    },
  }
  const { ctx, registered, calls, addLiveSession } = makeContext({ projectionValues })
  plugin.apply(ctx, {})
  addLiveSession('session-worker', 'C:\\proj')
  const answer = tool('session_answer', registered)
  const value = await answer.execute({
    sessionId: 'session-worker',
    callId: 'call-1',
    answers: [{ id: 'q1', selected: ['Postgres'], custom: 'prefer managed' }],
  }, makeExec(caller))
  validate('session_answer', answer, value)
  check('answer: accepted', value.accepted === true && value.callId === 'call-1')
  const recorded = calls.find(call => call[0] === 'answer')[1]
  check('answer: forwards the batch', recorded.answer.answers[0].id === 'q1'
    && recorded.answer.answers[0].selected[0] === 'Postgres'
    && recorded.answer.answers[0].custom === 'prefer managed', JSON.stringify(recorded.answer))

  const queued = Object.assign(new Error('a reply is already queued'), { code: 'REPLY_QUEUED' })
  const blocked = makeContext({
    answerError: queued,
    projectionValues: {
      userQuestions: {
        active: [{ callId: 'call-1', state: 'continued', questions: [{ id: 'q1', question: 'Which database?' }] }],
        settled: [],
      },
    },
  })
  plugin.apply(blocked.ctx, {})
  blocked.addLiveSession('session-worker', 'C:\\proj')
  const blockedAnswer = tool('session_answer', blocked.registered)
  const busy = await blockedAnswer.execute({ sessionId: 'session-worker', callId: 'call-1', answers: [{ id: 'q1', selected: [] }] }, makeExec(caller))
  validate('session_answer(queued)', blockedAnswer, busy)
  check('answer(queued): session_busy', busy.code === 'session_busy', JSON.stringify(busy))

  const offline = await answer.execute({ sessionId: 'session-not-live', callId: 'call-1', answers: [{ id: 'q1', selected: [] }] }, makeExec(caller))
  validate('session_answer(offline)', answer, offline)
  check('answer(offline): session_busy', offline.code === 'session_busy', JSON.stringify(offline))

  const unknown = await answer.execute({ sessionId: 'session-worker', callId: 'call-9', answers: [{ id: 'q1', selected: [] }] }, makeExec(caller))
  validate('session_answer(unknown call)', answer, unknown)
  check('answer(unknown call): invalid_request', unknown.code === 'invalid_request', JSON.stringify(unknown))
}

{
  const projectionValues = {
    userQuestions: {
      active: [{ callId: 'call-open', state: 'open', questions: [{ id: 'q1', question: 'Blocking question' }] }],
      settled: [],
    },
  }
  const { ctx, registered, addLiveSession } = makeContext({ projectionValues })
  plugin.apply(ctx, {})
  addLiveSession('session-worker', 'C:\proj')
  const answer = tool('session_answer', registered)
  const value = await answer.execute({ sessionId: 'session-worker', callId: 'call-open', answers: [{ id: 'q1', selected: [] }] }, makeExec(caller))
  validate('session_answer(blocking)', answer, value)
  check('answer(blocking): explains the user must answer', value.code === 'session_busy'
    && value.message.includes('user must answer'), JSON.stringify(value))
}

// ---- session_transcript -------------------------------------------------
{
  const eventRecords = [
    { type: 'event', event: { type: 'turn/start', seq: 10, time: 1, data: { turn: 1 } } },
    { type: 'event', event: { type: 'step/start', seq: 11, time: 2, data: { turn: 1, step: 1 } } },
    { type: 'event', event: { type: 'user/message', seq: 12, time: 3, data: { id: 'm1', role: 'user', content: [{ type: 'text', text: 'First task' }], source: { kind: 'user' } } } },
    { type: 'event', event: { type: 'user/message', seq: 12.5, time: 3.5, data: { id: 'ctx', role: 'user', content: [{ type: 'text', text: 'Time sampled: injected context' }], source: { kind: 'time-context' } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 13, time: 4, data: { turn: 1, step: 1, message: { content: [{ type: 'reasoning', text: 'think about it' }, { type: 'text', text: 'Let me check.' }, { type: 'tool-call', id: 'c1', name: 'read', arguments: '{}' }] } } } },
    { type: 'event', event: { type: 'tool/call', seq: 14, time: 5, data: { turn: 1, step: 1, callId: 'c1', name: 'read', arguments: '{"file_path":"a.txt"}' } } },
    { type: 'event', event: { type: 'tool/result', seq: 15, time: 6, data: { turn: 1, step: 1, message: { source: { kind: 'tool', callId: 'c1' }, content: [{ type: 'text', text: 'file body' }] } } } },
    { type: 'event', event: { type: 'turn/start', seq: 20, time: 6, data: { turn: 2 } } },
    { type: 'event', event: { type: 'step/start', seq: 21, time: 7, data: { turn: 2, step: 1 } } },
    { type: 'event', event: { type: 'user/message', seq: 22, time: 8, data: { id: 'm2', role: 'user', content: [{ type: 'text', text: 'Second task' }], source: { kind: 'user' } } } },
    { type: 'event', event: { type: 'assistant/message', seq: 23, time: 9, data: { turn: 2, step: 1, message: { content: [{ type: 'reasoning', text: 'second thought' }, { type: 'text', text: 'Second answer' }] } } } },
  ]
  const projectionValues = { turnOutline: [{ turn: 1, seq: 10 }, { turn: 2, seq: 20 }], userQuestions: { active: [], settled: [] } }
  const { ctx, registered, calls } = makeContext({ eventRecords, projectionValues })
  plugin.apply(ctx, {})
  const transcript = tool('session_transcript', registered)

  const both = await transcript.execute({ sessionId: 'session-worker', turns: 2, includeReasoning: true }, makeExec(caller))
  validate('session_transcript', transcript, both)
  check('transcript: reports both turns', both.turns.join(',') === '1,2')
  check('transcript: keeps the interleaved text and tool rows',
    both.rows.map(row => row.kind).join(',') === 'task,reasoning,text,tool-call,tool-result,task,reasoning,text',
    JSON.stringify(both.rows.map(row => row.kind)))
  check('transcript: carries the reasoning text', both.rows[1].text === 'think about it')
  check('transcript: tags rows with turn and step', both.rows[1].turn === 1 && both.rows[1].step === 1)

  const noReasoning = await transcript.execute({ sessionId: 'session-worker', turns: 2 }, makeExec(caller))
  validate('session_transcript(no reasoning)', transcript, noReasoning)
  check('transcript: omits reasoning by default', !noReasoning.rows.some(row => row.kind === 'reasoning'))

  const one = await transcript.execute({ sessionId: 'session-worker', turn: 1, includeReasoning: true }, makeExec(caller))
  validate('session_transcript(turn)', transcript, one)
  check('transcript: selects one exact turn', one.turns.join(',') === '1' && one.rows.every(row => row.turn === 1))
  check('transcript: cuts the page at the next turn boundary',
    calls.some(call => call[0] === 'events' && call[1].throughSeq === 19), JSON.stringify(calls.filter(call => call[0] === 'events')))

  const missing = await transcript.execute({ sessionId: 'session-worker', turn: 9 }, makeExec(caller))
  validate('session_transcript(missing turn)', transcript, missing)
  check('transcript(missing turn): invalid_request', missing.code === 'invalid_request', JSON.stringify(missing))

  const limited = await transcript.execute({ sessionId: 'session-worker', turns: 2, maxRows: 3 }, makeExec(caller))
  validate('session_transcript(limit)', transcript, limited)
  check('transcript(limit): keeps the newest rows and marks truncation',
    limited.rows.length === 3 && limited.truncated === true, JSON.stringify(limited.rows.map(row => row.kind)))
}

// ---- question interception ----------------------------------------------
{
  const { ctx, registered, calls, listeners, addLiveSession } = makeContext()
  plugin.apply(ctx, { interceptQuestions: true })
  check('questions: registers a prepended answerer', listeners.has('user-questions/request')
    && calls.some(call => call[0] === 'on' && call[1] === 'user-questions/request' && call[2] === true))

  // The coordinator only sees questions of sessions it created.
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  const workerId = created.sessionId
  addLiveSession(workerId, 'C:\\proj')

  const listener = listeners.get('user-questions/request')
  const request = {
    agent: { id: workerId },
    questions: [{ id: 'q1', question: 'Which database?', options: [{ label: 'Postgres' }, { label: 'SQLite' }] }],
  }
  let uiAnswered = false
  const next = () => new Promise((resolve) => {
    setTimeout(() => { uiAnswered = true; resolve({ answers: [{ id: 'q1', selected: ['SQLite'] }] }) }, 30)
  })
  const pending = listener(request, next)
  await new Promise(resolve => setTimeout(resolve, 5))

  const progress = tool('session_progress', registered)
  const seen = await progress.execute({ sessionId: workerId }, makeExec(caller))
  validate('session_progress(parked)', progress, seen)
  check('questions: a parked question is visible and answerable',
    seen.questions.length === 1 && seen.questions[0].state === 'parked'
    && seen.questions[0].answerable === true
    && seen.questions[0].questions[0].options.map(option => option.label).join(',') === 'Postgres,SQLite',
    JSON.stringify(seen.questions))

  const answer = tool('session_answer', registered)
  const answered = await answer.execute({
    sessionId: workerId,
    answers: [{ id: 'q1', selected: ['Postgres'], custom: 'managed instance' }],
  }, makeExec(caller))
  validate('session_answer(parked)', answer, answered)
  check('questions: the coordinator answer settles the ask', answered.accepted === true)
  const deliveredAnswer = await pending
  check('questions: the worker receives the coordinator batch',
    deliveredAnswer.answers[0].selected[0] === 'Postgres' && deliveredAnswer.answers[0].custom === 'managed instance',
    JSON.stringify(deliveredAnswer))
  check('questions: the user path never answered', uiAnswered === false)
}

{
  // The user answers first: the card's answer wins and the coordinator finds nothing to answer.
  const { ctx, registered, listeners, addLiveSession } = makeContext()
  plugin.apply(ctx, { interceptQuestions: true })
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  addLiveSession(created.sessionId, 'C:\\proj')
  const listener = listeners.get('user-questions/request')
  const request = {
    agent: { id: created.sessionId },
    questions: [{ id: 'q1', question: 'Which database?' }],
  }
  const next = async () => ({ answers: [{ id: 'q1', selected: ['SQLite'] }] })
  const winner = await listener(request, next)
  check('questions: a user answer wins the race', winner.answers[0].selected[0] === 'SQLite')

  const answer = tool('session_answer', registered)
  const late = await answer.execute({ sessionId: created.sessionId, answers: [{ id: 'q1', selected: ['Postgres'] }] }, makeExec(caller))
  validate('session_answer(after user answer)', answer, late)
  check('questions: a late coordinator answer reports nothing waiting', late.code === 'invalid_request', JSON.stringify(late))
}

{
  // A session this plugin did not create keeps the shipped answerer untouched.
  const { ctx, listeners } = makeContext()
  plugin.apply(ctx, { interceptQuestions: true })
  const listener = listeners.get('user-questions/request')
  let passedThrough = false
  const next = async () => { passedThrough = true; return { answers: [] } }
  await listener({ agent: { id: 'session-user' }, questions: [] }, next)
  check('questions: an unrelated session falls through to the shipped answerers', passedThrough === true)
}

{
  // A blocking wait returns as soon as a question is parked.
  const { ctx, registered, listeners, addLiveSession } = makeContext({ waitDelayMs: 3_000 })
  plugin.apply(ctx, { interceptQuestions: true })
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  addLiveSession(created.sessionId, 'C:\\proj')
  const wait = tool('session_wait', registered)
  const started = Date.now()
  const waiting = wait.execute({ sessionId: created.sessionId, timeoutSeconds: 30 }, makeExec(caller))
  setTimeout(() => {
    listeners.get('user-questions/request')({
      agent: { id: created.sessionId },
      questions: [{ id: 'q1', question: 'Pick one' }],
    }, async () => ({ answers: [{ id: 'q1', selected: [] }] }))
  }, 10)
  const value = await waiting
  validate('session_wait(question parked)', wait, value)
  check('questions: a parked question interrupts the wait',
    value.reason === 'input-required' && value.pendingInput.includes('question') && Date.now() - started < 5_000,
    JSON.stringify({ reason: value.reason, pendingInput: value.pendingInput, elapsed: Date.now() - started }))
}

// ---- the grace window only covers a failed answerer ----------------------
{
  // The user's card is open (its answer path never settles): no deadline applies.
  const { ctx, registered, listeners } = makeContext()
  plugin.apply(ctx, { interceptQuestions: true, questionGraceMs: 40 })
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  const listener = listeners.get('user-questions/request')
  const pending = listener(
    { agent: { id: created.sessionId }, questions: [{ id: 'q1', question: 'Wait?' }] },
    () => new Promise(() => {}),
  )
  const outcome = await Promise.race([
    pending.then(() => 'settled', () => 'settled'),
    new Promise(resolve => setTimeout(() => resolve('still pending'), 300)),
  ])
  check('questions: an unanswered card is never timed out', outcome === 'still pending', outcome)
}

{
  // No answerer at all: the coordinator keeps a bounded window, then the ask fails as before.
  const { ctx, registered, listeners } = makeContext()
  plugin.apply(ctx, { interceptQuestions: true, questionGraceMs: 40 })
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  const listener = listeners.get('user-questions/request')
  const started = Date.now()
  let failure
  try {
    await listener(
      { agent: { id: created.sessionId }, questions: [{ id: 'q1', question: 'Anyone?' }] },
      async () => { throw new Error('no client accepted the question') },
    )
  } catch (error) {
    failure = error
  }
  check('questions: a failed answerer falls back after the grace window',
    failure instanceof Error && failure.message === 'no client accepted the question'
    && Date.now() - started >= 30,
    String(failure))
}

// ---- steering waits for the current step to settle ----------------------
{
  const { ctx, registered, listeners, delivered, addLiveSession } = makeContext({ running: true })
  plugin.apply(ctx, {})
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  addLiveSession(created.sessionId, 'C:\\proj')
  const emit = listeners.get('session/event')
  check('steer: tracks step boundaries', emit !== undefined)
  emit({ id: created.sessionId }, { type: 'step/start' })

  const delegate = tool('session_delegate', registered)
  const pending = delegate.execute({ sessionId: created.sessionId, task: 'Late.', mode: 'steer' }, makeExec(caller))
  await new Promise(resolve => setTimeout(resolve, 300))
  check('steer: waits while the step is still open', delivered.length === 0, String(delivered.length))

  emit({ id: created.sessionId }, { type: 'step/end' })
  const value = await pending
  validate('session_delegate(steer after step)', delegate, value)
  check('steer: delivers once the step settled', delivered.length === 1 && delivered[0].mode === 'steer')
  check('steer: reports the step delivery', value.delivery === 'next-step', JSON.stringify(value.delivery))
}

{
  // A session that stopped while waiting gets an ordinary new turn.
  const { ctx, registered, listeners, delivered, addLiveSession } = makeContext({ running: true })
  plugin.apply(ctx, {})
  const create = tool('session_create', registered)
  const created = await create.execute({}, makeExec(caller))
  addLiveSession(created.sessionId, 'C:\\proj')
  const emit = listeners.get('session/event')
  emit({ id: created.sessionId }, { type: 'step/start' })
  const delegate = tool('session_delegate', registered)
  const pending = delegate.execute({ sessionId: created.sessionId, task: 'Late.', mode: 'steer' }, makeExec(caller))
  await new Promise(resolve => setTimeout(resolve, 150))
  ctx.sessionController.state = async () => ({ cursor: 12, active: true, running: false, queue: null, pendingInput: [] })
  emit({ id: created.sessionId }, { type: 'step/end' })
  const value = await pending
  validate('session_delegate(steer idle)', delegate, value)
  check('steer: an idle session starts a new turn', delivered.length === 1 && delivered[0].mode === 'queue' && value.delivery === 'new-turn',
    JSON.stringify({ delivery: value.delivery }))
}

// ---- a blocking question without interception ---------------------------
{
  const eventRecords = [
    { type: 'event', event: { type: 'tool/call', seq: 40, time: 1, data: { turn: 2, step: 1, callId: 'q-call', name: 'ask_user_question', arguments: JSON.stringify({ questions: [{ id: 'color', header: '颜色', question: '用哪种颜色？', options: [{ label: '红色' }, { label: '蓝色' }] }] }) } } },
  ]
  const { ctx, registered, listeners } = makeContext({ eventRecords })
  plugin.apply(ctx, {})
  check('questions: interception is off by default', listeners.has('user-questions/request') === false)
  const progress = tool('session_progress', registered)
  const value = await progress.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_progress(blocking question)', progress, value)
  check('progress: reports a blocking question with its options',
    value.questions.length === 1 && value.questions[0].state === 'open'
    && value.questions[0].answerable === false
    && value.questions[0].questions[0].id === 'color'
    && value.questions[0].questions[0].options.map(option => option.label).join(',') === '红色,蓝色',
    JSON.stringify(value.questions))
}

// ---- session_list -------------------------------------------------------
{
  const { ctx, registered } = makeContext()
  plugin.apply(ctx, {})
  const list = tool('session_list', registered)
  const value = await list.execute({}, makeExec(caller))
  validate('session_list', list, value)
  check('list: hides subagent sessions', !value.sessions.some(session => session.sessionId === 'session-sub'))
  check('list: hides blank sessions', !value.sessions.some(session => session.sessionId === 'session-blank'))
  check('list: carries the title', value.sessions[0].title === 'Worker one')
  check('list: describes workspaces', value.workspaces.length === 1 && value.workspaces[0].id === 'ws-1')
  check('list: counts matches', value.shown === 2 && value.total === 2, `${value.shown}/${value.total}`)

  const all = await list.execute({ includeSubagents: true, includeBlank: true }, makeExec(caller))
  validate('session_list(all)', list, all)
  check('list(all): includes everything', all.shown === 4)

  const limited = await list.execute({ limit: 1 }, makeExec(caller))
  validate('session_list(limit)', list, limited)
  check('list(limit): caps rows but reports the total', limited.shown === 1 && limited.total === 2)

  const filtered = await list.execute({ workspace: 'ws-1' }, makeExec(caller))
  validate('session_list(workspace)', list, filtered)
  check('list(workspace): filters by membership', filtered.sessions.length === 0, JSON.stringify(filtered.sessions))
}

{
  const { ctx, registered, calls } = makeContext()
  plugin.apply(ctx, {})
  const list = tool('session_list', registered)
  const value = await list.execute({ workspace: 'C:\\unknown' }, makeExec(caller))
  validate('session_list(unknown)', list, value)
  check('list(unknown): path_not_found', value.code === 'path_not_found')
  check('list(unknown): never registers a workspace', !calls.some(call => call[0] === 'createWorkspace'))
}

// ---- session_cancel -----------------------------------------------------
{
  const running = makeContext({ running: true })
  plugin.apply(running.ctx, {})
  const cancel = tool('session_cancel', running.registered)
  const cancelled = await cancel.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_cancel(running)', cancel, cancelled)
  check('cancel(running): cancels', cancelled.cancelled === true)

  const idle = makeContext({ running: false })
  plugin.apply(idle.ctx, {})
  const idleCancel = tool('session_cancel', idle.registered)
  const skipped = await idleCancel.execute({ sessionId: 'session-worker' }, makeExec(caller))
  validate('session_cancel(idle)', idleCancel, skipped)
  check('cancel(idle): no-op', skipped.cancelled === false)
  check('cancel(idle): never calls the controller', !idle.calls.some(call => call[0] === 'cancel'))
}

// ---- session_rename -----------------------------------------------------
{
  const { ctx, registered, calls } = makeContext()
  plugin.apply(ctx, {})
  const rename = tool('session_rename', registered)
  const value = await rename.execute({ sessionId: 'session-worker', title: '  Parser worker  ' }, makeExec(caller))
  validate('session_rename', rename, value)
  check('rename: returns the accepted title', value.title === 'Parser worker' && value.sessionId === 'session-worker' && value.seq === 42)
  check('rename: trims the title', calls.find(call => call[0] === 'renameSession')[1].title === 'Parser worker')

  const blank = await rename.execute({ sessionId: 'session-worker', title: '   ' }, makeExec(caller))
  validate('session_rename(blank)', rename, blank)
  check('rename(blank): invalid_request', blank.code === 'invalid_request')

  const refusal = await rename.execute({ sessionId: 'session-worker', title: 'x' }, makeExec(subagentCaller))
  validate('session_rename(subagent)', rename, refusal)
  check('rename(subagent): refused', refusal.code === 'subagent_session')
}

{
  const invalid = Object.assign(new Error('title is empty after normalization'), { code: 'session/title-invalid' })
  const { ctx, registered } = makeContext({ renameError: invalid })
  plugin.apply(ctx, {})
  const rename = tool('session_rename', registered)
  const value = await rename.execute({ sessionId: 'session-worker', title: 'x' }, makeExec(caller))
  validate('session_rename(invalid)', rename, value)
  check('rename(invalid): invalid_request', value.code === 'invalid_request', JSON.stringify(value))
}

// ---- cancellation is not converted into an error value ------------------
{
  const { ctx, registered } = makeContext()
  plugin.apply(ctx, {})
  const wait = tool('session_wait', registered)
  const exec = makeExec(caller, { aborted: true })
  let threw = false
  try {
    await wait.execute({ sessionId: 'session-worker' }, exec)
  } catch {
    threw = true
  }
  check('wait: rethrows when the caller aborted', threw)
}

// ---- config -------------------------------------------------------------
{
  const { ctx, registered, calls } = makeContext()
  plugin.apply(ctx, { maxWaitSeconds: 5, allowSubagentCallers: true })
  const wait = tool('session_wait', registered)
  await wait.execute({ sessionId: 'session-worker', timeoutSeconds: 60 }, makeExec(caller))
  check('config: lowers the wait ceiling', calls.find(call => call[0] === 'wait')[1].timeoutMs === 5_000)

  const create = tool('session_create', registered)
  const value = await create.execute({}, makeExec(subagentCaller))
  check('config: allows subagent callers', value.code === undefined, JSON.stringify(value))
}

// ---- client half --------------------------------------------------------
{
  const clientSource = readFileSync(join(here, '..', 'client.js'), 'utf8')
  check('client: registers its factory under the package name',
    clientSource.includes("id: '@local/dsh-session-delegation'") && clientSource.includes('window.__ModuleLoader__.load'))
  check('client: selects only marked user rows',
    clientSource.includes("owner.kind !== 'user'") && clientSource.includes('sessionDelegation'))
  check('client: navigates by session id', clientSource.includes('openSession(fromSessionId)'))
  check('client: takes React from the module table', clientSource.includes("require('react')"))
  const manifest = JSON.parse(readFileSync(join(here, '..', 'package.json'), 'utf8'))
  check('manifest: declares the web client half', manifest.dsh?.client?.platform === 'web')
  check('manifest: exports the client module', manifest.exports?.['./client'] === './client.js')
  check('manifest: ships the client module', manifest.files.includes('client.js'))
}

console.log(failures === 0 ? '\nALL CHECKS PASSED' : `\n${failures} CHECK(S) FAILED`)
process.exitCode = failures === 0 ? 0 : 1
