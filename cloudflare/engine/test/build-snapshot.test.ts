import { afterEach, expect, it, vi } from 'vitest'
import example from '../../../docs/examples/audit.json' with { type: 'json' }
import { compileExperimentConfig } from './support/compile-config.js'
import { validateExperiment } from '../src/validation.js'
import { canonicalJson } from '../src/canonical.js'
import { memoryR2 } from './support/memory-r2.js'
import { BUILD_SNAPSHOT_MARKER_PATH } from '../src/contracts.js'
import { buildSnapshotKey, buildSnapshotNote, SandboxAgentProvider } from '../src/sandbox-provider.js'

afterEach(() => vi.restoreAllMocks())

const withSnapshot = (buildSnapshot: unknown) => ({ ...example, environment: { ...example.environment, buildSnapshot } })
const commands = ['cargo test --no-run -j 1']

it('seals environment.buildSnapshot with its default time only when it is set', () => {
  const plain = compileExperimentConfig(example).definition
  expect(plain.target.runtime).not.toHaveProperty('buildSnapshot')
  const sealed = compileExperimentConfig(withSnapshot({ commands })).definition
  expect(sealed.target.runtime.buildSnapshot).toEqual({ commands, timeoutMinutes: 45 })
  expect(compileExperimentConfig(withSnapshot({ commands, timeoutMinutes: 20 })).definition.target.runtime.buildSnapshot)
    .toEqual({ commands, timeoutMinutes: 20 })
  for (const bad of [{ commands: [] }, { commands: [''] }, { commands, timeoutMinutes: 61 }, { commands, timeoutMinutes: 4 },
    { commands: ['a', 'b', 'c', 'd', 'e'] }]) {
    expect(() => compileExperimentConfig(withSnapshot(bad))).toThrow('environment.buildSnapshot')
  }
  expect(() => compileExperimentConfig(withSnapshot({ commands, cache: true }))).toThrow('unknown keys: cache')
  const tampered = structuredClone(sealed) as any
  tampered.target.runtime.buildSnapshot.timeoutMinutes = 600
  expect(() => validateExperiment(tampered)).toThrow('buildSnapshot.timeoutMinutes')
  tampered.target.runtime.buildSnapshot = { commands, timeoutMinutes: 30, extra: 1 }
  expect(() => validateExperiment(tampered)).toThrow('buildSnapshot is invalid')
})

function fakeSandbox(options: { build?: { success: boolean, exitCode?: number, stderr?: string }, snapshotFails?: boolean } = {}) {
  const files = new Map<string, string>()
  const execs: { command: string, options: any }[] = []
  const sandbox = {
    exec: vi.fn(async (command: string, execOptions: any = {}) => {
      execs.push({ command, options: execOptions })
      if (command.includes('setpriv')) return { success: options.build?.success ?? true, exitCode: options.build?.exitCode ?? 0,
        stdout: '', stderr: options.build?.stderr ?? '', command }
      if (command.includes('workspace-environment.md')) {
        const current = files.get('/control/workspace-environment.md') ?? ''
        if (!current.includes('Build snapshot:')) files.set('/control/workspace-environment.md', `${current}note\n`)
      }
      return { success: true, exitCode: 0, stdout: '', stderr: '', command }
    }),
    writeFile: vi.fn(async (path: string, content: string) => { files.set(path, content); return { success: true, path } }),
    readFile: vi.fn(async (path: string) => ({ success: true, path, content: files.get(path) ?? '' })),
    exists: vi.fn(async (path: string) => ({ success: true, exists: files.has(path) })),
    snapshot: vi.fn(async (name: string) => {
      if (options.snapshotFails) throw new Error('snapshots are unavailable')
      return { id: `snap-${name}`, size: 3_000_000_000 }
    }),
  }
  return { sandbox, files, execs }
}

function provider(definitionOverrides: Record<string, unknown> = { commands }, buildRequired?: false) {
  const r2 = memoryR2()
  const config = withSnapshot(definitionOverrides) as any
  if (buildRequired === false) config.environment.buildRequired = false
  const release = { body: compileExperimentConfig(config) }
  const target = new SandboxAgentProvider({ ARTIFACTS: r2.bucket, PACKAGES: r2.bucket, INDEX: {} } as any) as any
  target.runs = { getRelease: async () => release }
  return { target, r2 }
}

const preflight = { runId: 'run-1', releaseDigest: 'r'.repeat(64), attempt: 1,
  task: { id: 'preflight', providerClass: 'deterministic', promptKind: 'preflight' } }
const research = { ...preflight, task: { id: 'pool-codex-wave-0-research-1', providerClass: 'core', promptKind: 'research' } }

it('builds once as the agent user after preflight, snapshots the container and gives later tasks the snapshot', async () => {
  const { target, r2 } = provider()
  const { sandbox, files, execs } = fakeSandbox()
  await target.createBuildSnapshot(sandbox, preflight, 'preflight-sandbox')
  const build = execs.find(item => item.command.includes('setpriv'))!
  expect(build.command).toContain('--reuid=10001')
  expect(build.command).toContain("'set -e\ncargo test --no-run -j 1'")
  expect(build.options).toMatchObject({ timeout: 45 * 60_000, env: { HOME: '/workspace/home' } })
  expect(execs.findIndex(item => item.command.startsWith('chown -R 10001:10001'))).toBeLessThan(execs.indexOf(build))
  expect(JSON.parse(files.get(BUILD_SNAPSHOT_MARKER_PATH)!)).toMatchObject({ runId: 'run-1', commands })
  expect(sandbox.snapshot).toHaveBeenCalledWith('build-run-1')
  expect(JSON.parse(r2.objects.get(buildSnapshotKey('run-1'))!.content)).toMatchObject({
    schemaVersion: 1, runId: 'run-1', snapshot: { id: 'snap-build-run-1', size: 3_000_000_000 } })
  await expect(target.buildSnapshotFor(research)).resolves.toEqual({ id: 'snap-build-run-1' })
  // Preflight itself and other runs never start from it.
  await expect(target.buildSnapshotFor(preflight)).resolves.toBeUndefined()
  await expect(target.buildSnapshotFor({ ...research, runId: 'run-2' })).resolves.toBeUndefined()
  // A retried preflight keeps the snapshot it made.
  await target.createBuildSnapshot(sandbox, preflight, 'preflight-sandbox')
  expect(sandbox.snapshot).toHaveBeenCalledOnce()
})

it('fails preflight on a failed build unless the build is optional, and only logs a failed snapshot', async () => {
  const failing = fakeSandbox({ build: { success: false, exitCode: 101, stderr: 'error: could not compile' } })
  await expect(provider().target.createBuildSnapshot(failing.sandbox, preflight, 's'))
    .rejects.toMatchObject({ category: 'preflight-failed', message: expect.stringContaining('could not compile') })
  expect(failing.sandbox.snapshot).not.toHaveBeenCalled()
  const optional = provider({ commands }, false)
  await optional.target.createBuildSnapshot(fakeSandbox({ build: { success: false, stderr: 'x' } }).sandbox, preflight, 's')
  expect(optional.r2.objects.size).toBe(0)
  const unsnapshotted = provider()
  await unsnapshotted.target.createBuildSnapshot(fakeSandbox({ snapshotFails: true }).sandbox, preflight, 's')
  expect(unsnapshotted.r2.objects.size).toBe(0)
  await expect(unsnapshotted.target.buildSnapshotFor(research)).resolves.toBeUndefined()
})

it('notes the ready build once in a restored workspace', async () => {
  const { target } = provider()
  const { sandbox, files } = fakeSandbox()
  await target.noteBuildSnapshot(sandbox, research)
  expect(files.has('/control/workspace-environment.md')).toBe(false)
  files.set(BUILD_SNAPSHOT_MARKER_PATH, canonicalJson({ commands }))
  await target.noteBuildSnapshot(sandbox, research)
  const note = sandbox.exec.mock.calls.at(-1)![0] as string
  expect(note).toContain(buildSnapshotNote(commands).replaceAll("'", "'\\''"))
  expect(buildSnapshotNote(commands)).toContain('`cargo test --no-run -j 1`')
})
