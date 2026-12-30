import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

import { RuntimeContractMismatchError, runtimeContractID, runtimeContractIdentity, runtimeContractToolNames } from './contract.ts'

const expected = JSON.parse(readFileSync(new URL('../../runtime-contract.json', import.meta.url), 'utf8')) as Record<string, unknown>
const INSTANCE_ID = '1'.repeat(32)

function response(): Record<string, unknown> {
  return { ...structuredClone(expected), instance_id: INSTANCE_ID }
}

test('the bundled contract is the 23-tool Engram HTTP projection', () => {
  assert.equal(runtimeContractID, 'engram.pi-http-runtime/v1')
  assert.equal(runtimeContractToolNames.length, 23)
  for (const admin of ['mem_delete', 'mem_stats', 'mem_timeline', 'mem_merge_projects']) {
    assert.equal(runtimeContractToolNames.includes(admin), false)
  }
})

test('a matching projection returns the server instance identity', () => {
  assert.equal(runtimeContractIdentity(response()), INSTANCE_ID)
})

test('extra operations, fields, and version metadata are accepted', () => {
  const contract = response()
  ;(contract.operations as Record<string, unknown>)['future-operation'] = { kind: 'http', bindings: [] }
  contract.digest = 'digest-from-another-release'
  contract.contract_id = 'engram.future-http-runtime/v2'
  contract['future-top-level'] = 'ignored'
  assert.equal(runtimeContractIdentity(contract), INSTANCE_ID)
})

test('a missing operation names only bundled capabilities and leaks no server fields', () => {
  const contract = response()
  const operations = contract.operations as Record<string, unknown>
  delete operations.mem_search_prompts
  operations.mem_search = { kind: 'http', bindings: [{ method: 'GET', path: '/search', secret: 'private-value\n<script>' }] }
  contract['private-top-level'] = 'private-value'
  assert.throws(() => runtimeContractIdentity(contract), (error: unknown) => {
    assert.ok(error instanceof RuntimeContractMismatchError)
    assert.match(error.message, /required Engram capabilities/)
    assert.match(error.message, /missing operation mem_search_prompts/)
    assert.doesNotMatch(error.message, /private-|<script>/)
    return true
  })
})

test('a changed HTTP binding is reported by bundled operation name', () => {
  const contract = response()
  const operations = contract.operations as Record<string, unknown>
  const search = operations.mem_search as { bindings: Array<{ method: string; path: string }> }
  search.bindings[0].path = '/private-binding'
  assert.throws(() => runtimeContractIdentity(contract), (error: unknown) => {
    assert.ok(error instanceof RuntimeContractMismatchError)
    assert.match(error.message, /changed operation mem_search/)
    assert.doesNotMatch(error.message, /private-binding/)
    return true
  })
})

test('malformed or unreadable contract responses are rejected', () => {
  for (const bad of [null, [], 'contract', 42]) {
    assert.throws(() => runtimeContractIdentity(bad), /malformed runtime contract/)
  }
  assert.throws(() => runtimeContractIdentity({ ...response(), instance_id: '' }), /missing or malformed server instance identity/)
  assert.throws(() => runtimeContractIdentity({ ...response(), operations: [] }), /malformed runtime contract/)
})
