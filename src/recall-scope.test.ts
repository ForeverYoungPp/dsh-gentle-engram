import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'

import type { Agent } from '@deepseek-ai/dsh-agent'
import type { ToolDefinition } from '@deepseek-ai/dsh-tools'

import { resolveConfig } from './config.ts'
import type { FetchOptions } from './engram/client.ts'
import { EngramHttpError } from './engram/errors.ts'
import { resolveProject } from './engram/project.ts'
import { createSessionRegistry, type SessionState } from './session.ts'
import * as tools from './tools.ts'

/**
 * Every recall request must be attributable to exactly one project. An omitted
 * project is not "no filter": the Engram server resolves it against the serving
 * process's own working directory, which no session owns. These cases drive the
 * real tool definitions with only the HTTP boundary stubbed, and assert on the
 * request path that a call actually produces.
 */

interface Harness {
  readonly definitions: Map<string, ToolDefinition>
  readonly requests: string[]
  readonly methods: string[]
  readonly bodies: Array<Record<string, unknown> | undefined>
  readonly client: tools.ToolDeps['client']
  readonly state: SessionState
}

/**
 * Build a harness. `headerCwd` defaults to `/repo`; pass `null` for a session
 * whose header reports no working directory at all. `onRequest` replaces the
 * default successful stub, for tests that script the HTTP boundary.
 */
function harness(
  headerCwd: string | null = '/repo',
  onRequest?: (path: string) => Promise<unknown>,
  registrationGate = false,
  ensureContract: () => Promise<void> = async () => {},
): Harness {
  const requests: string[] = []
  const methods: string[] = []
  const bodies: Array<Record<string, unknown> | undefined> = []
  const sessions = createSessionRegistry({ info() {}, warn() {} })
  const client: tools.ToolDeps['client'] = {
    baseUrl: 'http://127.0.0.1:7437',
    request: async <T>(path: string, options?: FetchOptions): Promise<T | null> => {
      requests.push(path)
      methods.push(options?.method ?? 'GET')
      bodies.push(options?.body as Record<string, unknown> | undefined)
      if (onRequest !== undefined) return await onRequest(path) as T | null
      return null
    },
    requestResult: async () => ({ data: null }),
    bestEffort: async () => null,
    probeHealth: async () => 'ready' as const,
    setRecovery: () => {},
  }
  const deps: tools.ToolDeps = {
    client,
    sessions,
    logger: { info() {}, warn() {} },
    config: resolveConfig(undefined),
    summarize: async () => null,
    startSession: async () => {},
    ensureContract,
    // `registrationGate` mirrors the production wiring: the session row can only be
    // registered once the workspace has a resolved project (index.ts -> registration.ts).
    ensureRegistered: async (state: SessionState) => (registrationGate ? state.project?.kind === 'resolved' : true),
  }
  const definitions = new Map<string, ToolDefinition>()
  tools.registerTools(definition => {
    definitions.set(definition.name, definition)
    return () => {}
  }, deps)
  const agent = { id: 'session-a', session: { header: headerCwd === null ? {} : { cwd: headerCwd } } }
  // The registry reads only `id` and the live `session`; the fake supplies those
  // two fields, so the cast records that this file exercises the registry rather
  // than the harness's full `Agent`.
  return { definitions, requests, methods, bodies, client, state: sessions.ensure(agent as unknown as Agent) }
}

/** Invoke one registered definition the way the registry would. */
async function call(h: Harness, name: string, args: Record<string, unknown>): Promise<unknown> {
  const definition = h.definitions.get(name)
  assert.ok(definition !== undefined, `${name} was not registered`)
  const exec = { agent: { id: 'session-a', session: { header: { cwd: '/repo' } } } }
  return definition.execute(args, exec as never)
}

/** The query parameters of one recorded request path. */
function queryOf(path: string): URLSearchParams {
  const index = path.indexOf('?')
  return new URLSearchParams(index === -1 ? '' : path.slice(index + 1))
}

function resolveTo(state: SessionState, project: string): void {
  state.project = { kind: 'resolved', project, source: 'config' }
}

function failResolution(state: SessionState): void {
  state.project = { kind: 'failed', reason: 'ambiguous project', available: ['a', 'b'] }
}

const FAIL_CLOSED = /cannot resolve this workspace's project/
const NO_SESSION_CWD = /did not report a working directory/
const NO_CWD_ARGUMENT = /reported no working directory/

test("mem_search sends the session's resolved project by default", async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_search', { query: 'anything' })
  assert.equal(h.requests.length, 1)
  assert.equal(queryOf(h.requests[0]!).get('project'), 'demo')
})

test("mem_search ignores an explicit project argument and recalls from the session's project", async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_search', { query: 'anything', project: 'other' })
  assert.equal(h.requests.length, 1)
  assert.equal(queryOf(h.requests[0]!).get('project'), 'demo')
})

test('mem_search sends all_projects=true with no project when asked explicitly', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_search', { query: 'anything', all_projects: true })
  assert.equal(h.requests.length, 1)
  const params = queryOf(h.requests[0]!)
  assert.equal(params.get('all_projects'), 'true')
  assert.equal(params.get('project'), null)
})

test('mem_search fails closed when the project is unresolved and issues no request', async () => {
  const h = harness()
  failResolution(h.state)
  await assert.rejects(() => call(h, 'mem_search', { query: 'anything' }), FAIL_CLOSED)
  assert.equal(h.requests.length, 0)
})

test("mem_context ignores an explicit project argument and reads the session's project", async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_context', { project: 'other' })
  assert.equal(h.requests.length, 1)
  assert.equal(queryOf(h.requests[0]!).get('project'), 'demo')
})

test('mem_context fails closed when the project is unresolved and issues no request', async () => {
  const h = harness()
  failResolution(h.state)
  await assert.rejects(() => call(h, 'mem_context', {}), FAIL_CLOSED)
  assert.equal(h.requests.length, 0)
})

test('mem_context forwards compact and max_bytes only when asked', async () => {
  const plain = harness()
  resolveTo(plain.state, 'demo')
  await call(plain, 'mem_context', {})
  const bare = queryOf(plain.requests[0]!)
  assert.equal(bare.get('project'), 'demo')
  assert.equal(bare.get('compact'), null)
  assert.equal(bare.get('max_bytes'), null)

  const shaped = harness()
  resolveTo(shaped.state, 'demo')
  await call(shaped, 'mem_context', { compact: true, max_bytes: 40 })
  const params = queryOf(shaped.requests[0]!)
  assert.equal(params.get('project'), 'demo')
  assert.equal(params.get('compact'), 'true')
  assert.equal(params.get('max_bytes'), '40')
})

test('a write in an ambiguous workspace reports the ambiguity, not a registration failure', async () => {
  const h = harness('/repo', undefined, true)
  failResolution(h.state)
  // The real cause is the unresolved project; the registration gate must not
  // pre-empt it with "run mem_doctor", which sends the user to a healthy server.
  await assert.rejects(() => call(h, 'mem_save', { title: 't', content: 'c' }), FAIL_CLOSED)
  assert.equal(h.requests.length, 0)
})

test('mem_list_projects lists every project without a project filter', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_list_projects', {})
  assert.equal(h.requests.length, 1)
  assert.equal(h.methods[0], 'GET')
  assert.equal(h.requests[0], '/projects')
})

test('mem_doctor fails closed when the project is unresolved and issues no request', async () => {
  const h = harness()
  failResolution(h.state)
  await assert.rejects(() => call(h, 'mem_doctor', {}), FAIL_CLOSED)
  assert.equal(h.requests.length, 0)
})

test('mem_review list fails closed when the project is unresolved and issues no request', async () => {
  const h = harness()
  failResolution(h.state)
  await assert.rejects(() => call(h, 'mem_review', { action: 'list' }), FAIL_CLOSED)
  assert.equal(h.requests.length, 0)
})

test("mem_review list still sends the session's project without the widening flag", async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_review', { action: 'list', limit: 5 })
  assert.equal(h.requests.length, 1)
  const params = queryOf(h.requests[0]!)
  assert.equal(params.get('project'), 'demo')
  assert.equal(params.get('limit'), '5')
  assert.equal(params.get('all_projects'), null)
})

test('mem_review list widens to all_projects with no project when asked explicitly', async () => {
  const h = harness()
  failResolution(h.state)
  await call(h, 'mem_review', { action: 'list', all_projects: true })
  assert.equal(h.requests.length, 1)
  const params = queryOf(h.requests[0]!)
  assert.equal(params.get('all_projects'), 'true')
  assert.equal(params.get('project'), null)
})

test('mem_review mark_reviewed stays project-required even with all_projects set', async () => {
  const h = harness()
  failResolution(h.state)
  await assert.rejects(
    () => call(h, 'mem_review', { action: 'mark_reviewed', observation_id: 1, all_projects: true }),
    FAIL_CLOSED,
  )
  assert.equal(h.requests.length, 0)
})

test('resolveProject refuses an empty cwd and issues no request', async () => {
  const h = harness()
  const resolution = await resolveProject(h.client, '')
  assert.equal(resolution.kind, 'failed')
  assert.match(resolution.kind === 'failed' ? resolution.reason : '', NO_SESSION_CWD)
  assert.equal(h.requests.length, 0)
})

test('resolveProject refuses a whitespace-only cwd and issues no request', async () => {
  const h = harness()
  const resolution = await resolveProject(h.client, '   ')
  assert.equal(resolution.kind, 'failed')
  assert.equal(h.requests.length, 0)
})

test('resolveProject still queries /project/current for a real cwd', async () => {
  const h = harness()
  await resolveProject(h.client, '/repo with spaces')
  assert.deepEqual(h.requests, ['/project/current?cwd=%2Frepo%20with%20spaces'])
})

test('resolveProject retries a transient failure and resolves once the server answers', async () => {
  let calls = 0
  const h = harness('/repo', async () => {
    calls += 1
    if (calls < 3) throw new Error('server still starting')
    return { project: 'demo', project_source: 'config' }
  })
  const resolution = await resolveProject(h.client, '/repo')
  assert.equal(resolution.kind, 'resolved')
  assert.equal(resolution.kind === 'resolved' ? resolution.project : '', 'demo')
  assert.equal(calls, 3)
})

test('resolveProject gives up after five attempts and still fails closed', async () => {
  let calls = 0
  const h = harness('/repo', async () => {
    calls += 1
    throw new Error('server down')
  })
  const resolution = await resolveProject(h.client, '/repo')
  assert.equal(resolution.kind, 'failed')
  assert.equal(resolution.kind === 'failed' ? resolution.reason : '', 'server down')
  assert.equal(calls, 5)
})

test('resolveProject treats a 404 as unsupported and falls back after one call', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'engram-project-'))
  try {
    mkdirSync(join(dir, '.engram'))
    writeFileSync(join(dir, '.engram', 'config.json'), JSON.stringify({ project_name: 'from-config' }))
    let calls = 0
    const h = harness('/repo', async () => {
      calls += 1
      throw new EngramHttpError('not found', 404, null)
    })
    const resolution = await resolveProject(h.client, dir)
    assert.equal(calls, 1)
    assert.equal(resolution.kind, 'resolved')
    assert.equal(resolution.kind === 'resolved' ? resolution.project : '', 'from-config')
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('a session with no reported cwd fails closed on the read path and issues no request', async () => {
  const h = harness(null)
  // The warm-up stores exactly what resolveProject returns for the session's cwd.
  h.state.project = await resolveProject(h.client, h.state.cwd)
  await assert.rejects(() => call(h, 'mem_context', {}), NO_SESSION_CWD)
  assert.equal(h.requests.length, 0)
})

test('a cwd-less session reports the missing directory instead of config-file guidance', async () => {
  const h = harness(null)
  // The shape the warm-up stores for a session whose resolution failed because
  // the session named no directory at all.
  h.state.project = { kind: 'failed', reason: 'this session did not report a working directory', available: [] }
  await assert.rejects(() => call(h, 'mem_context', {}), (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error)
    assert.match(message, /working directory/)
    assert.ok(!message.includes('.engram/config.json'), `config guidance leaked into: ${message}`)
    return true
  })
  assert.equal(h.requests.length, 0)
})

test('mem_current_project throws for a session with no reported cwd and issues no request', async () => {
  const h = harness(null)
  await assert.rejects(() => call(h, 'mem_current_project', {}), NO_CWD_ARGUMENT)
  assert.equal(h.requests.length, 0)
})

test('mem_current_project inspects an explicit cwd without a session directory', async () => {
  const h = harness(null)
  await call(h, 'mem_current_project', { cwd: '/elsewhere' })
  assert.deepEqual(h.requests, ['/project/current?cwd=%2Felsewhere'])
})

test('mem_current_project refuses a relative cwd and issues no request', async () => {
  const h = harness()
  await assert.rejects(() => call(h, 'mem_current_project', { cwd: 'sibling/repo' }), /absolute path/)
  assert.equal(h.requests.length, 0)
})

test('mem_update forwards expected_project as the ownership guard the server requires', async () => {
  const h = harness()
  await call(h, 'mem_update', { id: 3, expected_project: 'demo', content: 'updated' })
  assert.equal(h.requests.length, 1)
  assert.equal(h.methods[0], 'PATCH')
  assert.equal(queryOf(h.requests[0]!).get('expected_project'), 'demo')
})

test('no registered tool declares a project parameter', () => {
  const h = harness()
  for (const [name, definition] of h.definitions) {
    const schema = definition.parameters as { properties?: Record<string, unknown> }
    assert.ok(!Object.hasOwn(schema.properties ?? {}, 'project'), `${name} must not declare a project parameter`)
  }
})

test('mem_search forwards org, response_format and match_mode', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_search', { query: 'auth token', org: ' acme ', match_mode: 'all', response_format: 'compact' })
  const query = queryOf(h.requests[0]!)
  assert.equal(query.get('org'), 'acme')
  assert.equal(query.get('match_mode'), 'all')
  assert.equal(query.get('response_format'), 'compact')
})

test('mem_context forwards older_history and section caps', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_context', { older_history: true, observations: 2, prompts: 1, sessions: -1, pinned: 0 })
  const query = queryOf(h.requests[0]!)
  assert.equal(query.get('older_history'), 'true')
  assert.equal(query.get('observations'), '2')
  assert.equal(query.get('prompts'), '1')
  assert.equal(query.get('sessions'), '-1')
  assert.equal(query.get('pinned'), '0')
})

test('mem_update forwards find and replace as a targeted edit', async () => {
  const h = harness()
  await call(h, 'mem_update', { id: 3, expected_project: 'demo', find: 'old', replace: 'new' })
  assert.deepEqual(h.bodies[0], { title: undefined, content: undefined, find: 'old', replace: 'new', type: undefined, scope: undefined, topic_key: undefined })
})

test('mem_get_observation forwards history pagination', async () => {
  const h = harness()
  await call(h, 'mem_get_observation', { id: 7, include_history: true, history_cursor: 12 })
  assert.equal(h.requests[0], '/observations/7?include_history=true&history_cursor=12')
})

test('mem_list_projects forwards the org filter', async () => {
  const h = harness()
  await call(h, 'mem_list_projects', { org: 'acme' })
  assert.equal(h.requests[0], '/projects?org=acme')
})

test('mem_save uses an explicit org, otherwise the org detected with the project', async () => {
  const explicit = harness()
  explicit.state.project = { kind: 'resolved', project: 'demo', source: 'config', org: 'detected' }
  await call(explicit, 'mem_save', { title: 't', content: 'c', org: 'chosen' })
  assert.equal(explicit.bodies[0]?.org, 'chosen')

  const inherited = harness()
  inherited.state.project = { kind: 'resolved', project: 'demo', source: 'config', org: 'detected' }
  await call(inherited, 'mem_save', { title: 't', content: 'c' })
  assert.equal(inherited.bodies[0]?.org, 'detected')
})

test('mem_save_prompt keeps a prompt longer than 2000 characters intact', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  const content = 'p'.repeat(3000)
  await call(h, 'mem_save_prompt', { content })
  assert.equal(h.bodies[0]?.content, content)
})

test('mem_search_prompts is scoped by default and widens only when asked', async () => {
  const scoped = harness()
  resolveTo(scoped.state, 'demo')
  await call(scoped, 'mem_search_prompts', { query: 'engram' })
  assert.equal(queryOf(scoped.requests[0]!).get('project'), 'demo')
  assert.equal(queryOf(scoped.requests[0]!).get('all_projects'), null)

  const all = harness()
  await call(all, 'mem_search_prompts', { query: 'engram', all_projects: true })
  assert.equal(queryOf(all.requests[0]!).get('project'), null)
  assert.equal(queryOf(all.requests[0]!).get('all_projects'), 'true')
})

test('mem_consolidate posts the plan fields and never auto-confirms', async () => {
  const h = harness()
  await call(h, 'mem_consolidate', {
    ids_to_delete: [2, 1],
    new_title: 'Combined',
    new_content: '<private>secret</private> body',
    expected_project: 'demo',
    confirm: false,
  })
  assert.deepEqual(h.methods, ['POST'])
  assert.equal(h.requests[0], '/observations/consolidate')
  assert.deepEqual(h.bodies[0]?.ids_to_delete, [2, 1])
  assert.equal(h.bodies[0]?.new_content, '[REDACTED] body')
  assert.equal(h.bodies[0]?.confirm, false)
})

test('mem_judge_many posts ordered judgments and leaves omitted provenance empty', async () => {
  const h = harness()
  await call(h, 'mem_judge_many', {
    judgments: [{ judgment_id: 'rel-1', relation: 'related', reason: '<private>x</private>' }],
  })
  assert.deepEqual(h.methods, ['POST'])
  assert.equal(h.requests[0], '/conflicts/judge-many')
  assert.equal(h.bodies[0]?.session_id, undefined)
  assert.deepEqual(h.bodies[0]?.judgments, [{ judgment_id: 'rel-1', relation: 'related', reason: '[REDACTED]' }])
})

test('mem_session_finalize posts the summary and project to the session finalize route', async () => {
  const h = harness()
  resolveTo(h.state, 'demo')
  await call(h, 'mem_session_finalize', { summary: 'Goal: done' })
  assert.equal(h.methods[0], 'POST')
  assert.equal(h.requests[0], '/sessions/session-a/finalize')
  assert.deepEqual(h.bodies[0], { project: 'demo', summary: 'Goal: done' })
  assert.equal(h.state.registered, false)
})

test('read-only tools are concurrency-safe; writers are not', () => {
  const h = harness()
  const readOnly: Array<[string, Record<string, unknown>]> = [
    ['mem_search', { query: 'x' }],
    ['mem_search_prompts', { query: 'x' }],
    ['mem_context', {}],
    ['mem_get_observation', { id: 1 }],
    ['mem_suggest_topic_key', {}],
    ['mem_current_project', {}],
    ['mem_list_projects', {}],
    ['mem_doctor', {}],
  ]
  for (const [name, args] of readOnly) {
    const definition = h.definitions.get(name)
    assert.ok(definition?.isConcurrencySafe !== undefined, `${name} should declare concurrency safety`)
    assert.equal(definition.isConcurrencySafe(args), true, `${name} should be concurrency-safe`)
  }
  assert.equal(h.definitions.get('mem_review')?.isConcurrencySafe?.({ action: 'list' }), true)
  assert.equal(h.definitions.get('mem_review')?.isConcurrencySafe?.({ action: 'mark_reviewed' }), false)
  assert.equal(h.definitions.get('mem_save')?.isConcurrencySafe, undefined)
})

test('registered tools exactly match the bundled Engram HTTP runtime contract', () => {
  const h = harness()
  const expected = Object.keys(
    (JSON.parse(readFileSync(new URL('../runtime-contract.json', import.meta.url), 'utf8')) as {
      operations: Record<string, unknown>
    }).operations,
  ).sort()
  assert.deepEqual([...h.definitions.keys()].sort(), expected)
  for (const admin of ['mem_delete', 'mem_stats', 'mem_timeline', 'mem_merge_projects']) {
    assert.equal(h.definitions.has(admin), false, `${admin} must remain outside the agent tool surface`)
  }
})

test('a contract failure blocks every tool before any memory request is made', async () => {
  const h = harness('/repo', undefined, false, async () => {
    throw new Error('runtime contract mismatch')
  })
  resolveTo(h.state, 'demo')
  await assert.rejects(() => call(h, 'mem_search', { query: 'x' }), /runtime contract mismatch/)
  assert.equal(h.requests.length, 0)
})
