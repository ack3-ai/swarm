/// <reference types="node" />
import { chmod, mkdir, writeFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { collectAuditInput, finalReportMarkdown, findingsCsv, findingsJson, parseExportArgs, partialWarning, ExportUsageError } from './audit-export-lib.js'

// Read-only: GET requests with the operator's control token, then two local files. No agent logs are read.
const endpoint = (process.env.ACK3_ENGINE_URL ?? '').replace(/\/$/, '')
const token = process.env.CONTROL_API_TOKEN ?? ''
// A wrong command line or missing settings print a plain message and exit 1; any other error keeps its trace.
let args: ReturnType<typeof parseExportArgs>
try {
  if (endpoint === '' || token === '') throw new ExportUsageError('ACK3_ENGINE_URL and CONTROL_API_TOKEN are required')
  args = parseExportArgs(process.argv.slice(2), 'findings')
} catch (error) {
  if (!(error instanceof ExportUsageError)) throw error
  process.stderr.write(`${error.message}\n`)
  process.exit(1)
}
const collected = await collectAuditInput({ endpoint, token, auditId: args.auditId, readLogs: false })
const warning = partialWarning(args.auditId, collected.state)
if (warning !== null) process.stderr.write(`${warning}\n`)
const input = { ...collected, auditId: args.auditId, flagDomains: null, generatedAt: new Date().toISOString() }

// Audit results are private: owner-only folder and files.
const out = resolve(args.out)
await mkdir(out, { recursive: true, mode: 0o700 })
const write = async (name: string, content: string) => {
  const path = join(out, name)
  await writeFile(path, content, { mode: 0o600 })
  await chmod(path, 0o600)
  return path
}
const csv = await write(`findings-${args.auditId}.csv`, findingsCsv(input))
const json = await write(`findings-${args.auditId}.json`, `${JSON.stringify(findingsJson(input), null, 2)}\n`)
const report = await write(`final-report-${args.auditId}.md`, finalReportMarkdown(input))
console.log(JSON.stringify({ csv, json, report }))
