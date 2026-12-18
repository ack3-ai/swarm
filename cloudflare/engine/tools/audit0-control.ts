/// <reference types="node" />
import { readFile } from 'node:fs/promises'
import { audit0Request, summarizeStatus, withOperationLatency } from './audit0-control-lib.js'
import { forkCheck, parseForkBoundary, refork, type ControlCall } from './audit0-fork-tools.js'

/** A refused request: printed plainly, with the server's own message, instead of a stack trace. */
class ControlApiError extends Error {
  constructor(readonly status: number, readonly statusText: string, readonly body: unknown) {
    super(`control API refused the request (HTTP ${status}${statusText === '' ? '' : ` ${statusText}`})`)
  }
}

const [command, ...args] = process.argv.slice(2)

async function main(): Promise<unknown> {
  if (command === 'fork-check') {
    if (args.length !== 3) throw new Error('usage: audit0 fork-check SOURCE_CONFIG_OR_RELEASE NEW_CONFIG_OR_RELEASE STAGE_ID')
    const result = await forkCheck(args[0]!, args[1]!, args[2]!)
    if (!result.ok) process.exitCode = 1
    return result
  }
  const endpoint = (process.env.ACK3_ENGINE_URL ?? '').replace(/\/$/, '')
  const token = process.env.CONTROL_API_TOKEN ?? ''
  const experimentId = process.env.ACK3_EXPERIMENT_ID ?? ''
  if (endpoint === '' || token === '' || experimentId === '') {
    throw new Error('ACK3_ENGINE_URL, CONTROL_API_TOKEN and ACK3_EXPERIMENT_ID are required')
  }
  const call: ControlCall = async (method, path, body) => {
    const response = await fetch(`${endpoint}${path}`, {
      method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    })
    const text = await response.text()
    let result: unknown
    try { result = JSON.parse(text) } catch { result = text.slice(0, 2_000) }
    if (!response.ok) throw new ControlApiError(response.status, response.statusText, result)
    if (result === null || typeof result !== 'object' || Array.isArray(result)) {
      throw new ControlApiError(response.status, 'non-JSON response', result)
    }
    return result as Record<string, unknown>
  }
  if (command === 'refork') {
    if (args.length < 3 || args.length > 4) {
      throw new Error('usage: audit0 refork AUDIT_ID RELEASE_DIGEST stage:STAGE_ID|checkpoint:DIGEST|frontier [RUNTIME_RELEASE_JSON]')
    }
    const runtimeRelease = args[3] === undefined ? undefined : JSON.parse(await readFile(args[3], 'utf8'))
    return refork({ call, experimentId, auditId: args[0]!, releaseDigest: args[1]!, boundary: parseForkBoundary(args[2]),
      runtimeRelease, log: line => console.error(`audit0: ${line}`) })
  }
  const operation = audit0Request(command, args, experimentId)
  const started = performance.now()
  let result = await call(operation.method, operation.path, operation.body)
  if (operation.timingField !== undefined) {
    result = withOperationLatency(operation.timingField, result, performance.now() - started)
  }
  return command === 'status' ? summarizeStatus(result) : result
}

try {
  console.log(JSON.stringify(await main()))
} catch (error) {
  process.exitCode = 1
  if (error instanceof ControlApiError) {
    const body = error.body as Record<string, unknown> | string
    console.error(`audit0: ${error.message}`)
    if (typeof body === 'object' && body !== null && typeof body.error === 'string') {
      console.error(`audit0: ${body.error}${typeof body.code === 'string' ? ` (code ${body.code})` : ''}`)
    }
    console.error(`audit0: response body: ${typeof body === 'string' ? body : JSON.stringify(body)}`)
  } else {
    console.error(`audit0: ${error instanceof Error ? error.message : String(error)}`)
  }
}
