/**
 * Per-session runtime state.
 *
 * This is a `Map` rather than a `sessionProjections` unit on purpose. A
 * projection is a **pure fold over the session log** — its `apply` must derive
 * state from committed events. What we hold here is HTTP-derived runtime
 * cache (a resolved project key, an archive outcome, an in-flight
 * registration). None of it can be recomputed by replaying
 * events, and none of it should be persisted into the log. The multi-session
 * correctness property that matters — never sharing one session's project or
 * buffer with another — is provided equally by keying on the agent id.
 *
 * @module dsh-gentle-engram/session
 */

import { setTimeout as sleep } from 'node:timers/promises'
import type { Agent } from '@deepseek-ai/dsh-agent'
import type { Logger } from './engram/client.ts'
import type { ProjectResolution } from './engram/project.ts'

/** Mutable runtime state for one agent session. */
export interface SessionState {
  /** DSH agent id, which is also the session id. */
  readonly id: string
  /**
   * The session's absolute working directory, captured at session start.
   *
   * Empty when the session header reported none. That is not a missing value to
   * repair: DSH declares the header's `cwd` optional, and every substitute would
   * be this plugin host's directory rather than the session's. `resolveProject`
   * refuses an empty directory, so the session fails closed instead.
   */
  readonly cwd: string
  /** Engram session key. Starts as the agent id and is only replaced when that session has already ended. */
  engramSessionId: string
  /** Latest project resolution. */
  project: ProjectResolution | undefined
  /**
   * When that resolution finished.
   *
   * Only used to expire a *failed* resolution: a workspace that gains an
   * `.engram/config.json` mid-session must recover without a restart.
   */
  projectCheckedAt: number
  /** Pending compaction-recovery guidance, consumed once by the prompt provider. */
  pendingNotice: string | undefined
  /** Whether the Engram session row exists. */
  registered: boolean
  /**
   * When Engram last confirmed that row.
   *
   * The answer is re-verified periodically: a row can be deleted or ended from
   * outside this plugin, and a registration cached for the life of the process
   * would then 404 every write — or file memories under a closed session.
   */
  registeredAt: number
  /**
   * Whether this incarnation was released by `agent/disposed`.
   *
   * A released state must never register: its agent is gone, and a resume is a
   * different state object for the same id, so refusing here cannot block the
   * incarnation that took over. Keyed on the state rather than on the agent id
   * so a resume cannot re-arm the dead incarnation's queued work.
   */
  released: boolean
  /** In-flight registration, so concurrent callers share one request. */
  registration: Promise<void> | undefined
  /**
   * In-flight project/context warm-up, so concurrent callers share one pass.
   *
   * Warm-up is deliberately separate from registration: resolving the project
   * is read-only, while registering creates a row. Only a session that
   * actually produces memory should leave a row behind.
   */
  startup: Promise<void> | undefined
  /** Serialized write tail; always settles. */
  tail: Promise<void>
  /** Outstanding queued operations; `drain` waits for this to reach zero. */
  pending: number
  /** Compaction ids already archived, guarding against re-entrancy. */
  readonly archivedCompactions: Set<string>
}

/** Session state access and write serialization. */
export interface SessionRegistry {
  get(id: string | undefined): SessionState | undefined
  /**
   * Create-on-demand state for one agent.
   *
   * Deliberately the harness's own `Agent` narrowed to the fields the registry
   * reads (`id` and the live `session`), not a re-declared interface: a real
   * `Agent` satisfies it, the `session/event` recovery path rebuilds it from the
   * `Session` the harness hands over, and drift in `Agent.session` or its
   * `header.cwd` still fails the build.
   */
  ensure(agent: Pick<Agent, 'id' | 'session'>): SessionState
  forget(id: string): void
  /** Run one operation after every previously queued operation for the session. */
  enqueue<T>(state: SessionState, operation: () => Promise<T>): Promise<T>
  /**
   * Queue a background operation only while fewer than `limit` operations are
   * pending; returns undefined when the queue is full so a slow server cannot
   * grow memory without bound.
   */
  enqueueIfRoom<T>(state: SessionState, operation: () => Promise<T>, limit: number): Promise<T> | undefined
  /** Wait for the session's queued work, bounded. */
  drain(state: SessionState, timeoutMs: number): Promise<void>
}

/** Default bound for draining a session's writes at a turn boundary. */
export const DRAIN_TIMEOUT_MS = 5000

/** Per-session bound for background prompt/tool-result captures. */
export const MAX_PENDING_BACKGROUND = 32

/**
 * Create the registry.
 *
 * @param logger - diagnostic sink for dropped state.
 */
export function createSessionRegistry(logger: Logger): SessionRegistry {
  const states = new Map<string, SessionState>()

  function enqueue<T>(state: SessionState, operation: () => Promise<T>): Promise<T> {
    state.pending += 1
    const run = state.tail.then(operation)
    // The stored tail always settles, and is the exact object the cleanup
    // compares against — the previous version of this plugin stored a
    // derived promise while comparing the original, so the delete branch was
    // unreachable and every session leaked an entry.
    const settled = run.then(
      () => { state.pending -= 1 },
      () => { state.pending -= 1 },
    )
    state.tail = settled
    return run
  }

  return {
    get(id: string | undefined): SessionState | undefined {
      return id === undefined ? undefined : states.get(id)
    },
    ensure(agent: Pick<Agent, 'id' | 'session'>): SessionState {
      const existing = states.get(agent.id)
      if (existing !== undefined) return existing
      const cwd = agent.session.header.cwd
      const state: SessionState = {
        id: agent.id,
        // Deliberately NOT `?? process.cwd()`. DSH declares the header's `cwd`
        // optional, so substituting this host's directory would attribute the
        // session's memory to a project the session never named — the same
        // guess this plugin refuses to make when a workspace is ambiguous.
        // An empty directory is unresolvable, and `resolveProject` says so.
        cwd: cwd ?? '',
        engramSessionId: agent.id,
        project: undefined,
        projectCheckedAt: 0,
        pendingNotice: undefined,
        registered: false,
        registeredAt: 0,
        released: false,
        registration: undefined,
        startup: undefined,
        tail: Promise.resolve(),
        pending: 0,
        archivedCompactions: new Set<string>(),
      }
      states.set(agent.id, state)
      return state
    },
    forget(id: string): void {
      if (states.delete(id)) logger.info(`engram: released session state for ${id}`)
    },
    enqueue,
    enqueueIfRoom<T>(state: SessionState, operation: () => Promise<T>, limit: number): Promise<T> | undefined {
      if (state.pending >= limit) return undefined
      return enqueue(state, operation)
    },
    async drain(state: SessionState, timeoutMs: number): Promise<void> {
      // Loop rather than racing one snapshot of the tail: a capture can enqueue
      // while the turn is already ending, and the contract is that the turn
      // waits for this session's writes — not that one particular promise
      // settled. The deadline keeps a dead server from stalling the turn.
      const deadline = Date.now() + timeoutMs
      while (state.pending > 0) {
        const remaining = deadline - Date.now()
        if (remaining <= 0) return
        // This sleep is unref'd on purpose, unlike the client's retry backoff:
        // it is a deadline racing a branch that can settle on its own, it runs
        // at a turn boundary during teardown, and a plugin timer must not delay
        // the host's exit.
        await Promise.race([state.tail, sleep(remaining, undefined, { ref: false })])
      }
    },
  }
}
