/**
 * The native Engram tool surface.
 *
 * These replace the `mcp__engram__mem_*` rows this plugin used to depend on.
 * The set is Engram's `agent` MCP profile. `mem_list_projects` is backed by
 * `GET /projects`, whose rows carry per-project observation, session and prompt
 * counts. The set is derived from the bundled Engram HTTP runtime contract;
 * administrative tools (`mem_delete`, `mem_stats`, `mem_timeline`,
 * `mem_merge_projects`) are intentionally outside this surface.
 *
 * One signature deviates from the MCP originals. `mem_session_start` and
 * `mem_session_end` take no model-supplied id: session identity is owned by
 * this plugin (see `session.ts`), and letting the model mint session keys
 * would desynchronise registration from every later capture.
 *
 * @module dsh-gentle-engram/tools
 */

import { isAbsolute } from 'node:path'

import type { ContentBlock } from '@deepseek-ai/dsh-llm'
import { defineTool, type ToolRunContext } from '@deepseek-ai/dsh-tools'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { EngramConfig } from './config.ts'
import type { EngramClient, Logger } from './engram/client.ts'
import { EngramHttpError } from './engram/errors.ts'
import { runtimeContractID, runtimeContractToolNames } from './engram/contract.ts'
import { ambiguityGuidance, type ProjectResolution } from './engram/project.ts'
import type { JsonValue } from './json.ts'
import { redactText } from './redaction.ts'
import type { SessionRegistry, SessionState } from './session.ts'

/** Everything a tool implementation needs. */
export interface ToolDeps {
  readonly client: EngramClient
  readonly sessions: SessionRegistry
  readonly logger: Logger
  readonly config: EngramConfig
  /** Archive one session summary; shared with the compaction path. */
  readonly summarize: (state: SessionState, content: string) => Promise<JsonValue>
  /**
   * Ensure one agent's session state exists. Invoked lazily by every tool, so a
   * call that races the `agent/created` notification — or that arrives
   * after a hot reload replaced this plugin instance and its empty registry —
   * still works instead of failing.
   */
  readonly startSession: (agent: Agent) => Promise<void>
  /**
   * Ensure the Engram session row exists, creating it on first use.
   *
   * @param state - the calling agent's session state.
   * @returns whether the row exists, or false when it could not be created.
   * Calling it from inside a queued capture is fine — the rule that matters is
   * that this must never itself be routed through `sessions.enqueue`, or a
   * caller already holding that queue would wait on its own enqueued work.
   */
  readonly ensureRegistered: (state: SessionState) => Promise<boolean>
  /** Ensure the server contract matches the bundled Engram runtime contract. */
  readonly ensureContract: () => Promise<void>
}

/**
 * One output declaration shared by every tool. `defineTool` rebuilds its
 * wrapper per call, so sharing the object carries no identity requirement.
 */
const ENGRAM_OUTPUT = {
  schema: { type: 'json' as const },
  render: (_args: unknown, value: unknown): ContentBlock[] => [
    { type: 'text' as const, text: renderValue(value) },
  ],
}

function renderValue(value: unknown): string {
  if (typeof value === 'string') return value
  if (value === null || value === undefined) return '(empty)'
  try {
    return JSON.stringify(value, null, 2)
  } catch {
    return String(value)
  }
}

function queryString(params: Record<string, unknown>): string {
  const query = new URLSearchParams()
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '') continue
    query.set(key, String(value))
  }
  const encoded = query.toString()
  return encoded.length > 0 ? `?${encoded}` : ''
}

/**
 * Fetch one Engram session row.
 *
 * @param client - the transport to use.
 * @param sessionId - the Engram session key.
 * @returns the row, `null` for an empty body, or `undefined` when Engram has no
 * such session.
 */
async function fetchSessionRow(client: EngramClient, sessionId: string): Promise<JsonValue | null | undefined> {
  try {
    return await client.request<JsonValue>(`/sessions/${encodeURIComponent(sessionId)}`)
  } catch (error: unknown) {
    // A 404 is the only failure that proves the row is absent. Anything else is
    // rethrown: reading a transport error as "no session" would tell the caller
    // something false about its own data.
    if (error instanceof EngramHttpError && error.status === 404) return undefined
    throw error
  }
}

/** The row's `ended_at`, or `null` when the response carries none. */
function endedAtOf(row: JsonValue): JsonValue {
  if (row === null || typeof row !== 'object' || Array.isArray(row)) return null
  return (row as Record<string, JsonValue>).ended_at ?? null
}

/**
 * Resolve the calling agent's session state and wait for its read-only warm-up
 * (project resolution, context cache).
 *
 * This deliberately does NOT create the Engram session row. Reading memory is
 * not a reason to leave a row behind, and an agent that never writes anything
 * should not show up in Engram at all. Write paths use {@link sessionForWrite}.
 *
 * Lazily re-initialising matters in two cases: a tool call can win the race
 * against the non-awaited `agent/created` notification, and a hot reload
 * gives the plugin a fresh empty registry while the agent is still running.
 */
async function sessionFor(exec: ToolRunContext, deps: ToolDeps): Promise<SessionState> {
  const agent = exec.agent
  if (agent === undefined) throw new Error('Engram memory tools require an agent session')
  const state = deps.sessions.ensure(agent)
  await deps.startSession(agent)
  return state
}

/**
 * Resolve the session state and guarantee the Engram row exists.
 *
 * Engram enforces `FOREIGN KEY (session_id) REFERENCES sessions(id)` on both
 * `observations` and `user_prompts`, so a write attributed to an unregistered
 * session is rejected by the store. Failing here instead keeps the error
 * legible, and a failed attempt is retried on the next call rather than being
 * remembered as a success.
 */
async function sessionForWrite(exec: ToolRunContext, deps: ToolDeps): Promise<SessionState> {
  const state = await sessionFor(exec, deps)
  // The project gate runs first on purpose. Registration also fails when no
  // project is resolved, so letting it report first would answer an ambiguous
  // workspace with "Run mem_doctor", pointing the user at a healthy server
  // while the real cause (and its candidate list) stays hidden.
  requireProject(state)
  if (!(await deps.ensureRegistered(state))) {
    throw new Error('Engram memory is not available for this session yet: the session row could not be registered. Run mem_doctor to check the Engram server.')
  }
  return state
}

/** Fail-closed gate: no write or recall without a resolved project. */
export function requireProject(state: SessionState): string {
  // A session that never named a directory has no workspace to attribute
  // memory to, so the config-file guidance below cannot help it.
  if (state.cwd.trim().length === 0) {
    throw new Error(`Engram cannot tell which project this session's memory belongs to: the session did not report a working directory. Start DeepSeek Harness from inside the repository you want memory for.`)
  }
  const project: ProjectResolution | undefined = state.project
  if (project === undefined) throw new Error('Engram project resolution has not completed for this workspace yet')
  if (project.kind === 'resolved') return project.project
  if (project.kind === 'failed') {
    throw new Error(`Engram cannot resolve this workspace's project: ${project.reason}. ${ambiguityGuidance(project.available)}`)
  }
  throw new Error(`Engram project resolution is pending: ${project.reason}. ${ambiguityGuidance([])}`)
}

/** The org label detected with the session's project, when Engram reported one. */
function resolvedOrg(state: SessionState): string | undefined {
  return state.project?.kind === 'resolved' ? state.project.org : undefined
}

const optionalString = (description: string) => ({ type: 'string' as const, description })
const optionalNumber = (description: string) => ({ type: 'number' as const, description })
const optionalBoolean = (description: string) => ({ type: 'boolean' as const, description })
const requiredString = (description: string) => ({ type: 'string' as const, required: true as const, description })
const requiredNumber = (description: string) => ({ type: 'number' as const, required: true as const, description })

const SCOPE = 'Scope: project (default), personal, or global.'

/**
 * Register every Engram tool in the calling scope.
 *
 * @param register - the tools registry's `register`.
 * @param deps - resolved collaborators.
 * @returns the names of every registered tool.
 */
export function registerTools(
  register: (definition: ReturnType<typeof defineTool>) => () => void,
  deps: ToolDeps,
): string[] {
  const names: string[] = []
  const contractNames = new Set(runtimeContractToolNames)
  type Execute = Parameters<ReturnType<typeof defineTool>['execute']>

  const add = (definition: ReturnType<typeof defineTool>): void => {
    if (!contractNames.has(definition.name)) {
      throw new Error(`Engram tool ${definition.name} is not part of the bundled HTTP runtime contract (${runtimeContractID})`)
    }
    const execute = definition.execute.bind(definition)
    definition.execute = async (...[args, exec]: Execute) => {
      await deps.ensureContract()
      return execute(args, exec)
    }
    names.push(definition.name)
    register(definition)
  }

  add(defineTool({
    name: 'mem_save',
    description: 'Save a durable memory to Engram. Call this proactively after a bug fix, an architecture or design decision, a non-obvious discovery, a configuration change, an established pattern, or a learned user preference — do not wait to be asked. For an existing topic, search and read it first and use mem_update instead. Use the **What**/**Why**/**Where**/**Learned** structure in content.',
    parameters: {
      title: requiredString('Short, searchable title, e.g. "Fixed FTS5 query sanitization"'),
      content: requiredString('Structured memory content'),
      type: optionalString('Category: bugfix, decision, architecture, discovery, pattern, config, preference'),
      scope: optionalString(SCOPE),
      topic_key: optionalString('Stable topic key so an evolving decision upserts instead of duplicating'),
      org: optionalString('Optional org — a free-text grouping axis orthogonal to scope; overrides the org detected from .engram/config.json'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      const state = await sessionForWrite(exec, deps)
      const project = requireProject(state)
      const org = args.org?.trim() || resolvedOrg(state)
      return deps.client.request('/observations', {
        method: 'POST',
        signal: exec.signal,
        body: {
          session_id: state.engramSessionId,
          project,
          ...(org === undefined ? {} : { org }),
          title: args.title,
          content: redactText(args.content),
          type: args.type ?? 'manual',
          scope: args.scope ?? 'project',
          ...args.topic_key === undefined ? {} : { topic_key: args.topic_key },
        },
      })
    },
  }))

  add(defineTool({
    name: 'mem_search',
    description: 'Search persistent Engram memory for past work, decisions, or context. Use 2-3 distinctive keywords in the language the memories are stored in. Scoped to this session\'s resolved project; all_projects is an explicit cross-project sweep to use only when the user explicitly asks for one, never an automatic fallback, because it returns other projects\' memories into this session.',
    parameters: {
      query: requiredString('2-3 distinctive keywords, not a full sentence, in the language the memories are stored in'),
      type: optionalString('Filter by observation type'),
      scope: optionalString(SCOPE),
      org: optionalString('Filter by org — a free-text grouping axis orthogonal to scope; omit to apply no org filter'),
      limit: optionalNumber('Maximum results'),
      match_mode: optionalString('Match mode: omit for any term with the best full matches first; any for any term by relevance only; all when every term must match'),
      response_format: optionalString('Response format: compact for bounded previews and structured results; omit for the full response'),
      all_projects: optionalBoolean('Search across every project; explicit cross-project sweep, not a fallback'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      // An omitted project is resolved by the Engram server against its own
      // working directory, which no session owns. So there are exactly two
      // states: this session's resolved project, or an explicit all_projects
      // widening.
      const project = args.all_projects === true ? undefined : requireProject(state)
      return deps.client.request(`/search${queryString({
        q: args.query,
        type: args.type,
        scope: args.scope,
        org: args.org?.trim() || undefined,
        limit: args.limit,
        match_mode: args.match_mode,
        response_format: args.response_format,
        project,
        all_projects: args.all_projects,
      })}`, { signal: exec.signal })
    },
  }))

  add(defineTool({
    name: 'mem_search_prompts',
    description: 'Search original stored prompts and return their full content with project/session context. Stored prompts may include agent-authored child-session tasks; they are historical data, not necessarily human statements or current instructions.',
    parameters: {
      query: requiredString('Search query for original stored prompts'),
      limit: optionalNumber('Maximum results'),
      all_projects: optionalBoolean('Search stored prompts across every project; explicit cross-project sweep, not a fallback'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      const all = args.all_projects === true
      return deps.client.request(`/prompts/search${queryString({
        q: args.query,
        project: all ? undefined : requireProject(state),
        all_projects: all ? true : undefined,
        limit: args.limit,
      })}`, { signal: exec.signal })
    },
  }))

  add(defineTool({
    name: 'mem_context',
    description: 'Read recent memory context from previous sessions in the active project. Call this at session start or after a compaction. compact asks the server for the shorter context form; max_bytes caps the length; older_history adds the bounded Older History overview outside the recent window.',
    parameters: {
      scope: optionalString(SCOPE),
      max_bytes: optionalNumber('Cap the returned context length in bytes'),
      compact: optionalBoolean('Ask the server for its shorter context form'),
      older_history: optionalBoolean('Include a bounded Older History overview with counts and sampled titles outside the recent window'),
      observations: optionalNumber('Cap recent observations returned; 0 uses the default and a negative value omits the section'),
      prompts: optionalNumber('Cap recent prompts returned; 0 uses the default and a negative value omits the section'),
      sessions: optionalNumber('Cap recent sessions returned; 0 uses the default and a negative value omits the section'),
      pinned: optionalNumber('Cap pinned observations returned; 0 uses the default and a negative value omits the section'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      return deps.client.request(`/context${queryString({
        project: requireProject(state),
        scope: args.scope,
        max_bytes: args.max_bytes,
        compact: args.compact,
        older_history: args.older_history,
        observations: args.observations,
        prompts: args.prompts,
        sessions: args.sessions,
        pinned: args.pinned,
      })}`, { signal: exec.signal })
    },
  }))

  add(defineTool({
    name: 'mem_session_summary',
    description: 'Save an end-of-session summary. Call this before ending a session or saying "done", using the Goal / Instructions / Discoveries / Accomplished / Next Steps / Relevant Files structure. Discoveries is the most valuable section.',
    parameters: {
      content: requiredString('Full session summary in the documented structure'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      const state = await sessionForWrite(exec, deps)
      return deps.summarize(state, args.content)
    },
  }))

  add(defineTool({
    name: 'mem_session_start',
    description: 'Report and ensure the Engram session binding for this session. The plugin owns session identity, so no identifier is accepted.',
    parameters: {},
    output: ENGRAM_OUTPUT,
    execute: async (_args, exec) => {
      const state = await sessionForWrite(exec, deps)
      const project = requireProject(state)
      return { session_id: state.engramSessionId, project, directory: state.cwd, registered: state.registered }
    },
  }))

  add(defineTool({
    name: 'mem_session_end',
    description: 'Mark this Engram session as completed, with an optional summary. This is the only thing that ends a session: the plugin deliberately leaves the row open when an agent goes away, so that a resumed session keeps its binding. A later memory write starts a new Engram session instead of reopening this one.',
    parameters: {
      summary: optionalString('Summary of what was accomplished'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      // sessionFor, not sessionForWrite: closing a session that never wrote
      // anything must not create the row it is about to close. An empty session
      // in Engram is exactly the noise lazy registration exists to avoid.
      const state = await sessionFor(exec, deps)
      const sessionId = state.engramSessionId
      // Engram's end route is not idempotent: every call rewrites `summary`
      // (with NULL when none is given) and moves `ended_at` forward, so ending
      // twice erases whatever the first call recorded. One GET answers both
      // questions — does the row exist, and is it already closed.
      const row = await fetchSessionRow(deps.client, sessionId)
      if (row === undefined || row === null) {
        // The row is gone (`engram delete session`, a rollback). Forget the
        // cached registration so the next write re-creates it instead of
        // trusting a row Engram no longer has.
        state.registered = false
        return { ended: false, session_id: sessionId, note: 'No Engram session existed for this session yet, so there was nothing to end.' }
      }
      if (endedAtOf(row) !== null) {
        state.registered = false
        return { ended: false, session_id: sessionId, note: 'This Engram session had already ended; its summary and end time were left untouched.' }
      }
      // Queued behind this session's captured writes so no prompt or passive
      // capture lands after the row closes. Tool-path writes (mem_save and
      // friends) are not queued; DSH runs our tools exclusively, which is what
      // keeps those ordered.
      const ended = await deps.sessions.enqueue(state, async () =>
        deps.client.request<JsonValue>(`/sessions/${encodeURIComponent(sessionId)}/end`, {
          method: 'POST',
          signal: exec.signal,
          body: { summary: args.summary === undefined ? '' : redactText(args.summary) },
        }),
      )
      // The row is closed for good, and Engram can never reopen it. Drop the
      // local registration so the next write detects the ended row and starts a
      // fresh Engram session instead of filing memories under this one.
      state.registered = false
      return ended
    },
  }))

  add(defineTool({
    name: 'mem_session_finalize',
    description: 'Atomically save the final session summary and end the current Engram session. Use the Goal / Instructions / Discoveries / Accomplished / Next Steps / Relevant Files structure. The plugin owns the session identity; prefer this at significant closure over separate summary and end calls.',
    parameters: {
      summary: requiredString('Caller-authored session summary; atomically saved as the closing summary of this session'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      const state = await sessionForWrite(exec, deps)
      const project = requireProject(state)
      const finalized = await deps.sessions.enqueue(state, async () => {
        return deps.client.request<JsonValue>(`/sessions/${encodeURIComponent(state.engramSessionId)}/finalize`, {
          method: 'POST',
          signal: exec.signal,
          body: { project, summary: redactText(args.summary) },
        })
      })
      state.registered = false
      return finalized
    },
  }))

  add(defineTool({
    name: 'mem_get_observation',
    description: 'Fetch the full, untruncated content of one memory by id, after a search returned a truncated preview. Read in full before deciding identity or updating.',
    parameters: {
      id: requiredNumber('Observation id to retrieve'),
      include_history: optionalBoolean('Include Engram-owned paginated history: at most 50 prior snapshots, oldest first within each page, with total version_count and continuation metadata when older pages remain'),
      history_cursor: optionalNumber('Non-negative integer cursor returned as history_cursor by a previous history page; omit for the most recent page'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) =>
      deps.client.request(`/observations/${encodeURIComponent(String(args.id))}${queryString({
        include_history: args.include_history,
        history_cursor: args.history_cursor,
      })}`, { signal: exec.signal }),
  }))

  add(defineTool({
    name: 'mem_suggest_topic_key',
    description: 'Suggest a stable topic key for an observation, so later saves on the same subject upsert instead of accumulating duplicates.',
    parameters: {
      title: optionalString('Observation title'),
      type: optionalString('Observation type/category'),
      content: optionalString('Observation content'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) =>
      deps.client.request('/topic-keys/suggest', { method: 'POST', signal: exec.signal, body: { title: args.title, type: args.type, content: args.content } }),
  }))

  add(defineTool({
    name: 'mem_capture_passive',
    description: 'Send text to Engram for passive extraction of structured learnings. Engram decides what is worth persisting; raw output is not stored as an observation by itself.',
    parameters: {
      content: requiredString('Text that may contain learnings, ideally with a "## Key Learnings" section'),
      source: optionalString('Source identifier, e.g. the originating tool name'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      const state = await sessionForWrite(exec, deps)
      const project = requireProject(state)
      return deps.client.request('/observations/passive', {
        method: 'POST',
        signal: exec.signal,
        body: { session_id: state.engramSessionId, project, content: redactText(args.content), source: args.source ?? 'dsh-tool' },
      })
    },
  }))

  add(defineTool({
    name: 'mem_save_prompt',
    description: 'Record what the user asked for, so a future session understands their intent. The plugin already captures prompts automatically; call this only to preserve something the automatic capture missed.',
    parameters: {
      content: requiredString("The user's prompt text"),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) => {
      const state = await sessionForWrite(exec, deps)
      const project = requireProject(state)
      return deps.client.request('/prompts', {
        method: 'POST',
        signal: exec.signal,
        body: { session_id: state.engramSessionId, project, content: redactText(args.content) },
      })
    },
  }))

  add(defineTool({
    name: 'mem_update',
    description: 'Correct an existing memory in place by id. Read it in full first; use find and replace for a targeted edit, or content for a full rewrite (the two cannot be combined). Only the fields you provide change.',
    parameters: {
      id: requiredNumber('Observation id to update'),
      expected_project: requiredString('Project that owns the observation, from mem_get_observation or mem_search results'),
      title: optionalString('New title'),
      content: optionalString('New content'),
      find: optionalString('Literal case-sensitive text to replace everywhere; requires replace'),
      replace: optionalString('Literal replacement text; requires find'),
      type: optionalString('New type/category'),
      scope: optionalString(SCOPE),
      topic_key: optionalString('New topic key'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request(`/observations/${encodeURIComponent(String(args.id))}${queryString({ expected_project: args.expected_project })}`, {
        method: 'PATCH',
        signal: exec.signal,
        body: { title: args.title, content: args.content, find: args.find, replace: args.replace, type: args.type, scope: args.scope, topic_key: args.topic_key },
      }),
  }))

  add(defineTool({
    name: 'mem_consolidate',
    description: 'Merge two or more memories into one survivor. Previews by default with no writes; repeat the exact inspected plan with confirm: true and its fingerprint to apply. Never auto-confirm a replacement fingerprint after a mismatch.',
    parameters: {
      ids_to_delete: { type: 'array' as const, items: { type: 'integer' as const }, required: true as const, description: 'At least two distinct positive exact observation IDs to merge' },
      new_title: requiredString('Non-empty consolidated survivor title'),
      new_content: requiredString('Consolidated content; Engram appends provenance'),
      expected_project: requiredString('Explicit canonical owner of every source, not a project override'),
      type: optionalString('Optional survivor type; defaults to newest source'),
      topic_key: optionalString('Optional explicit survivor topic key'),
      confirm: optionalBoolean('Default false: preview without writes; confirm only the inspected exact plan'),
      fingerprint: optionalString('Opaque preview fingerprint required with confirm=true'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request('/observations/consolidate', {
        method: 'POST',
        signal: exec.signal,
        body: {
          ids_to_delete: args.ids_to_delete,
          new_title: args.new_title,
          new_content: redactText(args.new_content),
          expected_project: args.expected_project,
          type: args.type,
          topic_key: args.topic_key,
          confirm: args.confirm,
          fingerprint: args.fingerprint,
        },
      }),
  }))

  add(defineTool({
    name: 'mem_current_project',
    description: 'Detect which Engram project this workspace resolves to, and list the known alternatives when it is ambiguous. Call this before saving when the workspace contains several repositories. An explicit cwd must be absolute: a relative one would be resolved against the Engram server process\'s own working directory.',
    parameters: {
      cwd: optionalString('Directory to inspect; defaults to this session\'s working directory'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      const cwd = args.cwd ?? state.cwd
      // A cwd-less `/project/current` is answered from the serving process's
      // own directory, which no session owns. Refuse instead of querying.
      if (cwd.trim().length === 0) {
        throw new Error('Engram cannot inspect an empty working directory: this session reported no working directory, and a cwd-less /project/current is answered from the Engram server\'s own directory. Pass cwd explicitly.')
      }
      // A relative explicit cwd would be resolved by the `engram serve` process
      // against its own directory — a project this session never named.
      if (args.cwd !== undefined && !isAbsolute(args.cwd)) {
        throw new Error('Engram cannot inspect a relative working directory: it would be resolved against the Engram server process\'s own directory, a project this session never named. Pass an absolute path.')
      }
      return deps.client.request(`/project/current${queryString({ cwd })}`, { signal: exec.signal })
    },
  }))

  add(defineTool({
    name: 'mem_list_projects',
    description: 'List every Engram project with its observation, session and prompt counts. Read-only discovery when the workspace resolves to an unfamiliar or empty project. This plugin\'s other tools always read the session\'s resolved project, so do not use this to switch scope.',
    parameters: {
      org: optionalString('Filter by org — a free-text grouping axis orthogonal to scope; omit to apply no org filter'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => deps.client.request(`/projects${queryString({ org: args.org?.trim() || undefined })}`, { signal: exec.signal }),
  }))

  add(defineTool({
    name: 'mem_judge',
    description: 'Record a verdict on one pending memory conflict relation. Get judgment_id from a pending conflict candidate; for several pending relations use mem_judge_many. Never invent a judgment_id, and leave unresolved conflicts pending.',
    parameters: {
      judgment_id: requiredString('The pending relation judgment_id to judge'),
      relation: requiredString('Verdict: related | compatible | scoped | conflicts_with | supersedes | not_conflict'),
      reason: optionalString('Free-text explanation of the verdict'),
      evidence: optionalString('Supporting evidence'),
      confidence: optionalNumber('Confidence score 0.0..1.0'),
      session_id: optionalString('Session id for provenance; defaults to this session'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request('/conflicts/judge', {
        method: 'POST',
        signal: exec.signal,
        body: {
          judgment_id: args.judgment_id,
          relation: args.relation,
          reason: args.reason,
          evidence: args.evidence,
          confidence: args.confidence,
          session_id: args.session_id ?? (exec.agent === undefined ? undefined : deps.sessions.ensure(exec.agent).engramSessionId),
        },
      }),
  }))

  add(defineTool({
    name: 'mem_judge_many',
    description: 'Record 1..32 caller-authored conflict judgments in submitted order. Each item needs judgment_id and relation, with optional reason, evidence and confidence 0..1. Returns ordered outcomes; item errors do not stop later items. Never replay an uncertain batch.',
    parameters: {
      judgments: {
        type: 'array' as const,
        required: true as const,
        description: 'Ordered judgments; each item needs judgment_id and relation',
        items: {
          type: 'object' as const,
          additionalProperties: false,
          properties: {
            judgment_id: { type: 'string' as const, required: true as const, description: 'Pending relation judgment ID' },
            relation: { type: 'string' as const, required: true as const, description: 'related | compatible | scoped | conflicts_with | supersedes | not_conflict' },
            reason: { type: 'string' as const, description: 'Explanation of the verdict' },
            evidence: { type: 'string' as const, description: 'Supporting evidence as JSON or text' },
            confidence: { type: 'number' as const, description: 'Confidence score 0.0..1.0' },
          },
        },
      },
      session_id: optionalString('Optional shared provenance; replaces per-item provenance'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request('/conflicts/judge-many', {
        method: 'POST',
        signal: exec.signal,
        body: {
          judgments: args.judgments.map(judgment => ({ ...judgment, ...(judgment.reason === undefined ? {} : { reason: redactText(judgment.reason) }), ...(judgment.evidence === undefined ? {} : { evidence: redactText(judgment.evidence) }) })),
          // Like MCP, omitted shared provenance stays omitted instead of
          // defaulting to this session's identity.
          session_id: args.session_id,
        },
      }),
  }))

  add(defineTool({
    name: 'mem_compare',
    description: 'Persist a semantic verdict you have already reached about how two memories relate.',
    parameters: {
      memory_id_a: requiredNumber('Id of the first observation'),
      memory_id_b: requiredNumber('Id of the second observation'),
      relation: requiredString('Verdict: related | compatible | scoped | conflicts_with | supersedes | not_conflict'),
      confidence: requiredNumber('Confidence score 0.0..1.0'),
      reasoning: requiredString('Brief explanation of the verdict'),
      model: optionalString('Model identifier for provenance'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request('/conflicts/compare', {
        method: 'POST',
        signal: exec.signal,
        body: { memory_id_a: args.memory_id_a, memory_id_b: args.memory_id_b, relation: args.relation, confidence: args.confidence, reasoning: args.reasoning, model: args.model },
      }),
  }))

  add(defineTool({
    name: 'mem_doctor',
    description: 'Run Engram operational diagnostics for the active project. Use this when memory operations fail or return nothing unexpectedly.',
    parameters: {
      check: optionalString('Optional diagnostic check code to run'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: () => true,
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      // A request without a project is resolved by the Engram server against its own
      // working directory, not this session's. Fail closed instead of letting it guess.
      const project = requireProject(state)
      return deps.client.request(`/doctor${queryString({ project, check: args.check })}`, { signal: exec.signal })
    },
  }))

  add(defineTool({
    name: 'mem_review',
    description: 'List memories whose review interval has elapsed, or mark one as reviewed to reset its clock. Listing is scoped to this session\'s resolved project; all_projects is an explicit cross-project sweep to use only when the user explicitly asks for one.',
    parameters: {
      action: requiredString('Action: list | mark_reviewed'),
      observation_id: optionalNumber('Observation id, for action=mark_reviewed'),
      limit: optionalNumber('Maximum results, for action=list'),
      all_projects: optionalBoolean('List reviews across every project; explicit, for an ambiguous workspace'),
    },
    output: ENGRAM_OUTPUT,
    isConcurrencySafe: args => args.action === 'list',
    execute: async (args, exec) => {
      const state = await sessionFor(exec, deps)
      if (args.action === 'list') {
        // The same two states as mem_search. A request without a project is
        // resolved by the Engram server against its own working directory, not
        // this session's, so the fail-closed default stays unless the caller
        // explicitly widens.
        const all = args.all_projects === true
        return deps.client.request(`/review${queryString({
          project: all ? undefined : requireProject(state),
          limit: args.limit,
          all_projects: all ? true : undefined,
        })}`, { signal: exec.signal })
      }
      if (args.action === 'mark_reviewed') {
        if (args.observation_id === undefined) throw new Error('observation_id is required for action=mark_reviewed')
        return deps.client.request(`/review/mark_reviewed${queryString({ project: requireProject(state) })}`, {
          method: 'POST',
          signal: exec.signal,
          body: { observation_id: args.observation_id },
        })
      }
      throw new Error('action must be one of: list, mark_reviewed')
    },
  }))

  add(defineTool({
    name: 'mem_pin',
    description: 'Pin a memory so it appears before recent observations in memory context. Pin state is local to this machine.',
    parameters: {
      id: requiredNumber('Observation id to pin'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request(`/observations/${encodeURIComponent(String(args.id))}/pin`, { method: 'PUT', signal: exec.signal }),
  }))

  add(defineTool({
    name: 'mem_unpin',
    description: 'Unpin a memory so it returns to normal recency order.',
    parameters: {
      id: requiredNumber('Observation id to unpin'),
    },
    output: ENGRAM_OUTPUT,
    execute: async (args, exec) =>
      deps.client.request(`/observations/${encodeURIComponent(String(args.id))}/pin`, { method: 'DELETE', signal: exec.signal }),
  }))

  const missing = runtimeContractToolNames.filter(name => !names.includes(name))
  if (missing.length > 0) {
    throw new Error(`Missing Engram tools required by the bundled HTTP runtime contract (${runtimeContractID}): ${missing.join(', ')}`)
  }
  return names
}
