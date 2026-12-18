/// <reference types="node" />
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import {
  benchmarkMarkdown, benchmarkSummary, collectAuditInput, parseExportArgs, partialWarning, ExportUsageError,
} from './audit-export-lib.js'

// Read-only: GET requests with the operator's control token, then two local files; the scoreboard is also printed.
const endpoint = (process.env.ACK3_ENGINE_URL ?? '').replace(/\/$/, '')
const token = process.env.CONTROL_API_TOKEN ?? ''
// A wrong command line or missing settings print a plain message and exit 1; any other error keeps its trace.
let args: ReturnType<typeof parseExportArgs>
try {
  if (endpoint === '' || token === '') throw new ExportUsageError('ACK3_ENGINE_URL and CONTROL_API_TOKEN are required')
  args = parseExportArgs(process.argv.slice(2), 'benchmark')
} catch (error) {
  if (!(error instanceof ExportUsageError)) throw error
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
const collected = await collectAuditInput({ endpoint, token, auditId: args.auditId, readLogs: true,
  onProgress: line => process.stderr.write(`${line}\n`) })
const warning = partialWarning(args.auditId, collected.state)
if (warning !== null) process.stderr.write(`${warning}\n`)
const input = { ...collected, auditId: args.auditId, flagDomains: args.flagDomains ?? null,
  generatedAt: new Date().toISOString() }

// Audit results are private: owner-only folder and files.
const out = resolve(args.out)
await mkdir(out, { recursive: true, mode: 0o700 })
const write = async (name: string, content: string) => {
  const path = join(out, name)
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, 0o600)
  return path
}
const summary = benchmarkSummary(input)
const markdown = benchmarkMarkdown(summary)
const json = await write(`benchmark-${args.auditId}.json`, `${JSON.stringify(summary, null, 2)}\n`)
const scoreboard = await write(`benchmark-${args.auditId}.md`, markdown)
console.log(`${markdown}\n${scoreboard}\n${json}`)
