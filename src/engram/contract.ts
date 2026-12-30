/**
 * Engram server HTTP runtime contract validation.
 *
 * The bundled JSON is the Go-generated projection for the tools this plugin
 * registers. The server's `/runtime-contract` projection must provide every
 * expected operation with its HTTP binding. Extra operations, fields, or
 * version metadata are accepted: this plugin is released independently of
 * Engram, so capability drift must not be stricter than the DSH host needs.
 *
 * @module dsh-gentle-engram/engram/contract
 */

import expectedJson from '../../runtime-contract.json' with { type: 'json' }

interface JsonObject {
  [key: string]: unknown
}

const expected = expectedJson as JsonObject
const expectedOperations = expected.operations as JsonObject

export const runtimeContractID = String(expected.contract_id)
export const runtimeContractToolNames: readonly string[] = Object.freeze(
  Object.keys(expectedOperations),
)

function isRecord(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function bindingSignatures(operation: unknown): string[] {
  if (!isRecord(operation) || operation.kind !== 'http' || !Array.isArray(operation.bindings)) return []
  return operation.bindings.flatMap(binding => (
    isRecord(binding) && typeof binding.method === 'string' && typeof binding.path === 'string'
      ? [`${binding.method} ${binding.path}`]
      : []
  ))
}

function capabilityDifferences(operations: JsonObject): string[] {
  const differences: string[] = []
  for (const [name, expectedOperation] of Object.entries(expectedOperations)) {
    if (!Object.hasOwn(operations, name)) {
      differences.push(`missing operation ${name}`)
      continue
    }
    const actualSignatures = new Set(bindingSignatures(operations[name]))
    for (const signature of new Set(bindingSignatures(expectedOperation))) {
      if (!actualSignatures.has(signature)) differences.push(`changed operation ${name}`)
    }
  }
  return differences
}

export class RuntimeContractMismatchError extends Error {
  constructor(operations: JsonObject) {
    // Report only names from the bundled projection, never server fields.
    const differences = capabilityDifferences(operations)
    const bounded = differences.slice(0, 8)
    super(`runtime contract does not provide the required Engram capabilities (${bounded.join('; ')}${differences.length > bounded.length ? ' (more omitted)' : ''})`)
    this.name = 'RuntimeContractMismatchError'
  }
}

/** Validate a server contract response and return its instance identity. */
export function runtimeContractIdentity(response: unknown): string {
  if (!isRecord(response)) throw new Error('malformed runtime contract')
  const instanceID = response.instance_id
  if (typeof instanceID !== 'string' || !instanceID.trim() || instanceID.length > 128) {
    throw new Error('missing or malformed server instance identity')
  }
  if (!isRecord(response.operations)) throw new Error('malformed runtime contract')
  if (capabilityDifferences(response.operations).length > 0) {
    throw new RuntimeContractMismatchError(response.operations)
  }
  return instanceID
}
