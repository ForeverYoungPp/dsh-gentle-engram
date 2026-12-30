import assert from 'node:assert/strict'
import { test } from 'node:test'

import type { Agent } from '@deepseek-ai/dsh-agent'

import { createSessionRegistry, MAX_PENDING_BACKGROUND } from './session.ts'

const AGENT = { id: 'session-a', session: { header: { cwd: '/repo' } } }

test('enqueueIfRoom drops background work once the session queue is full', async () => {
  const sessions = createSessionRegistry({ info() {}, warn() {} })
  const state = sessions.ensure(AGENT as unknown as Agent)
  let release: () => void = () => {}
  const blocker = new Promise<void>(resolve => { release = resolve })
  const first = sessions.enqueueIfRoom(state, () => blocker, MAX_PENDING_BACKGROUND)
  assert.ok(first !== undefined)
  for (let index = 1; index < MAX_PENDING_BACKGROUND; index += 1) {
    assert.ok(sessions.enqueueIfRoom(state, async () => undefined, MAX_PENDING_BACKGROUND) !== undefined)
  }
  assert.equal(state.pending, MAX_PENDING_BACKGROUND)
  assert.equal(sessions.enqueueIfRoom(state, async () => undefined, MAX_PENDING_BACKGROUND), undefined)
  release()
  await first
  await sessions.drain(state, 1000)
  assert.equal(state.pending, 0)
  assert.ok(sessions.enqueueIfRoom(state, async () => undefined, MAX_PENDING_BACKGROUND) !== undefined)
})
