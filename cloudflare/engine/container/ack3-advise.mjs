#!/usr/bin/env node
// ack3-advise: ask the task's advisor (a stronger model) one question.
//   ack3-advise "question" [--file path[:start-end]]...
//   ack3-advise - [--file ...]        (question on stdin)
// The question and the attached file text go to the root runner's broker (advisor.mjs).
import { readFileSync } from 'node:fs'
import { connect } from 'node:net'
import { pathToFileURL } from 'node:url'

export const ADVISE_SOCKET = '/run/ack3-advisor/advisor.sock'
const usage = 'Usage: ack3-advise "question" [--file path[:start-end]]...  (use - to read the question from stdin)'

/** Parse argv into { question, files: [{ path, start, end }] } or { error }. */
export function parseAdviseArguments(argv) {
  const files = []
  const words = []
  for (let index = 0; index < argv.length; index += 1) {
    const value = argv[index]
    if (value === '--file' || value === '-f') {
      const spec = argv[index + 1]
      if (spec === undefined) return { error: usage }
      index += 1
      const match = /^(.*?)(?::(\d+)(?:-(\d+))?)?$/.exec(spec)
      const start = match[2] === undefined ? undefined : Number(match[2])
      const end = match[3] === undefined ? start : Number(match[3])
      if (match[1] === '' || (start !== undefined && (start < 1 || end < start))) return { error: `Invalid --file ${spec}` }
      files.push({ path: match[1], ...(start === undefined ? {} : { start, end }) })
    } else if (value === '--help' || value === '-h') {
      return { help: true }
    } else {
      words.push(value)
    }
  }
  return { question: words.join(' '), files }
}

/** The attached text: the whole file or the given lines, each line with its number. */
export function attachedText(content, start, end) {
  if (start === undefined) return content
  return content.split('\n').slice(start - 1, end).map((line, index) => `${start + index}: ${line}`).join('\n')
}

function ask(payload, socketPath = ADVISE_SOCKET) {
  return new Promise(resolve => {
    let reply = ''
    const socket = connect(socketPath)
    socket.on('connect', () => socket.end(JSON.stringify(payload)))
    socket.on('data', chunk => { reply += chunk.toString('utf8') })
    socket.on('error', error => resolve({ status: 'missing', text: error.code === 'ENOENT' || error.code === 'ECONNREFUSED'
      ? 'No advisor is configured for this task. Continue on your own.' : `The advisor could not be reached (${error.code ?? error.message}). Continue on your own.` }))
    socket.on('close', () => {
      try { resolve(JSON.parse(reply)) } catch { resolve({ status: 'failed', text: 'The advisor sent no answer. Continue on your own.' }) }
    })
  })
}

if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const parsed = parseAdviseArguments(process.argv.slice(2))
  if (parsed.help) { console.log(usage); process.exit(0) }
  if (parsed.error !== undefined) { console.error(parsed.error); process.exit(2) }
  let question = parsed.question
  if (question === '-' || (question === '' && !process.stdin.isTTY)) question = readFileSync(0, 'utf8')
  if (question.trim() === '') { console.error(usage); process.exit(2) }
  const files = []
  for (const file of parsed.files) {
    let content
    try { content = readFileSync(file.path, 'utf8') } catch (error) {
      console.error(`Cannot read ${file.path}: ${error.code ?? error.message}`)
      process.exit(2)
    }
    files.push({ path: `${file.path}${file.start === undefined ? '' : `:${file.start}-${file.end}`}`,
      text: attachedText(content, file.start, file.end) })
  }
  const reply = await ask({ question, files })
  console.log(reply.text)
  process.exitCode = reply.status === 'answered' || reply.status === 'unavailable' || reply.status === 'missing' ? 0 : 1
}
