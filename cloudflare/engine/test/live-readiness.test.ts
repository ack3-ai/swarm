import { createControlledMachine } from './support/controlled-machine.js'
import { restoreSelected } from './support/selected-snapshots.js'
import { readFile } from 'node:fs/promises'
import { describe, expect, it } from 'vitest'
import type { AgentProvider, AgentResult, TaskDefinition } from '../src/contracts.js'
import {
  RunMachine, acceptedMountMode, agentWorkingDirectory, createAudit0RunPolicy, discoveryResearchPromptPath, SUBMISSION_PATH, submissionTemplate, sealReleasePackage, validateExperiment,
} from '../src/index.js'
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { audit0Definition } from './support/audit0-config.js'
import { compileExperimentConfig } from './support/compile-config.js'
import { DeterministicAuditProvider } from './support/deterministic-audit-provider.js'
import { MemoryArtifactStore, runExperiment } from './support/memory-runner.js'

const startedAt = '2026-09-18T20:00:00.000Z'

function task(promptKind: TaskDefinition['promptKind']): Pick<TaskDefinition, 'promptKind'> {
  return { promptKind }
}

function challenge(id: string): TaskDefinition {
  const task = audit0Definition.stages
    .flatMap(stage => stage.waves)
    .flatMap(wave => wave.tasks)
    .find(candidate => candidate.id === id)
  if (task === undefined) throw new Error(`missing challenge fixture: ${id}`)
  return task
}

describe('Cloudflare live-readiness boundaries', () => {
  it('mounts only the information each reasoning lane is allowed to see', () => {
    expect(acceptedMountMode(task('research'))).toBe('research-frontier')
    expect(acceptedMountMode(task('negative-review'))).toBe('negative-review-packet-only')
    expect(acceptedMountMode(task('synthesis'))).toBe('full-frontier')
    expect(acceptedMountMode(task('verification'))).toBe('full-frontier')
    expect(acceptedMountMode(task('reporting'))).toBe('full-frontier')
    expect(acceptedMountMode(task('coverage-challenge'))).toBe('none')
    expect(acceptedMountMode(task('coverage-union'))).toBe('none')
  })

  it('keeps every model pool in a separate synthesis input path', () => {
    const artifact = (taskId: string, provider: string) => ({
      stageId: 'discovery', taskId, provider,
    })
    expect(discoveryResearchPromptPath(artifact('core-wave-1-research-1', 'codex'), 'waves/wave-1/research-1.md'))
      .toBe('waves/wave-1/research-1.md')
    expect(discoveryResearchPromptPath(artifact('additive-wave-1-research-1', 'deepseek-official'), 'waves/wave-1/research-1.md'))
      .toBe('deepseek-waves/wave-1/research-1.md')
    expect(discoveryResearchPromptPath(artifact('additive-wave-1-research-1', 'provider-a'), 'waves/wave-1/research-1.md'))
      .toBe('deepseek-waves/wave-1/research-1.md')
    expect(discoveryResearchPromptPath(artifact('pool-terra-wave-1-research-1', 'codex'), 'waves/wave-1/research-1.md'))
      .toBe('terra-waves/wave-1/research-1.md')
  })

  it('runs relative artifact producers from the results workspace', () => {
    expect(agentWorkingDirectory('synthesis')).toBe('/workspace/results')
    expect(agentWorkingDirectory('verification')).toBe('/workspace/results')
    expect(agentWorkingDirectory('reporting')).toBe('/workspace/results')
    expect(agentWorkingDirectory('research')).toBe('/workspace/source')
    expect(agentWorkingDirectory('coverage-challenge')).toBe('/workspace/source')
  })

  it('seeds one role-specific structured template after stale output cleanup', async () => {
    const source = await readFile(new URL('../src/sandbox-provider.ts', import.meta.url), 'utf8')
    const cleanupAt = source.indexOf('await clearUntrustedTaskOutputs(')
    const templateAt = source.indexOf('const template = await submissionTemplate(request.task, request.visibleArtifacts)')
    expect(cleanupAt).toBeGreaterThan(-1)
    expect(templateAt).toBeGreaterThan(cleanupAt)
    expect(await submissionTemplate(challenge('challenge-open-adversarial'))).toContain('"complete": false')
    expect(challenge('challenge-open-adversarial').output.requiredFiles).toContain(SUBMISSION_PATH)
  })

  it('rejects unsafe output contracts before a sandbox is created', () => {
    const definition = structuredClone(audit0Definition)
    definition.stages[0]!.waves[0]!.tasks[0]!.output.requiredFiles = ['../escape']
    expect(() => validateExperiment(definition)).toThrow('unsafe output path')
  })

  it('makes created output directories writable before dropping agent privilege', async () => {
    const source = await readFile(new URL('../container/agent-runner.mjs', import.meta.url), 'utf8')
    // prepareOutputFolders creates them without following symlinks (test/output-files.test.mjs).
    const preparedAt = source.indexOf('await prepareOutputFolders(request.expectedFiles)')
    const privilegeDropAt = source.indexOf("execution = await execute('setpriv'")
    expect(preparedAt).toBeGreaterThan(-1)
    expect(privilegeDropAt).toBeGreaterThan(preparedAt)
    expect(source).not.toContain('await chown(')
  })

  it('reattaches an exact process and starts paid work only after guarded setup is ready', async () => {
    const source = await readFile(new URL('../src/sandbox-provider.ts', import.meta.url), 'utf8')
    const exactReceiptAt = source.indexOf('classifyAgentExecutionReceipt(file.content, requestDigest)')
    const lookupAt = source.indexOf('sandbox.getProcess(processId)')
    const holderAt = source.indexOf('sandbox.startProcess(guardedLaunch')
    // Setup after the holder starts lives in completeLaunchSetup; a later step can finish it.
    const setupAt = source.indexOf('await this.completeLaunchSetup(', holderAt)
    const resumeAt = source.indexOf('await this.completeLaunchSetup(', setupAt + 1)
    const monitorAt = source.indexOf('this.ensureAgentLogRequest(request, requestDigest, admittedAt)')
    const methodAt = source.indexOf('private async completeLaunchSetup(')
    const clearAt = source.indexOf('rm -f ${resultPath}', methodAt)
    const readyAt = source.indexOf("sandbox.writeFile(launchReadyPath, 'ready')", methodAt)
    expect(exactReceiptAt).toBeGreaterThan(-1)
    expect(lookupAt).toBeGreaterThan(exactReceiptAt)
    expect(holderAt).toBeGreaterThan(lookupAt)
    expect(setupAt).toBeGreaterThan(holderAt)
    expect(resumeAt).toBeGreaterThan(setupAt)
    expect(monitorAt).toBeGreaterThan(resumeAt)
    expect(clearAt).toBeGreaterThan(methodAt)
    expect(readyAt).toBeGreaterThan(clearAt)
    expect(source.indexOf("sandbox.writeFile(launchReadyPath, 'ready')")).toBe(readyAt)
    expect(source).toContain('processId = agentProcessId(requestDigest)')
    expect(source).toContain('process = await sandbox.startProcess(guardedLaunch, {\n          processId,')
    expect(source).toContain('waitForAgentProcess(process, agentProcessWaitSliceMs, 1_000, {')
    expect(source).toContain('sandbox.observeAgentLog(requestDigest, cursor.index.sourceBytes, agentLogReadMaxBytes)')
    expect(source).not.toContain('sandbox.readFile(logPath)')
    const durableReceiptAt = source.indexOf('this.executionReceipts.put(request.runId, requestDigest, result, request)')
    const finalDrainAt = source.indexOf('this.drainAgentLogs(sandbox, request, requestDigest)', durableReceiptAt)
    expect(finalDrainAt).toBeGreaterThan(durableReceiptAt)
  })

  it('does not attach a fixed lifetime deadline to admitted agent execution', async () => {
    const source = await readFile(new URL('../src/sandbox-provider.ts', import.meta.url), 'utf8')
    expect(source).toContain("if (exitCode === 'running')")
    expect(source).toContain("if (exitCode === 'unavailable') throw new AgentObservationExpired")
    expect(source).not.toContain('executionDeadlineAt')
    expect(source).not.toContain('phaseDeadlineAt')
  })

  it('uses measured admission rather than treating the configured topology as a discovery-round target', async () => {
    const base = new DeterministicAuditProvider()
    const provider: AgentProvider = {
      async run(request): Promise<AgentResult> {
        const result = await base.run(request)
        if (request.task.promptKind !== 'research' || result.protocol.research === undefined) return result
        const submission = JSON.parse(result.files[SUBMISSION_PATH]!) as Record<string, unknown>
        submission.materialHighCriticalDelta = true
        return {
          ...result,
          files: { ...result.files, [SUBMISSION_PATH]: JSON.stringify(submission) },
          protocol: { research: { ...result.protocol.research, materialHighCriticalDelta: true } },
        }
      },
    }
    // Budget must end discovery long before the wave ceiling, so keep the 64-wave maximum here.
    const body = compileExperimentConfig({ ...document, maxDiscoveryWaves: 64 })
    const release = await sealReleasePackage(body)
    const machine = await createControlledMachine(body.definition, release.digest, 'discovery-exhaustion', startedAt)
    const outcome = await runExperiment({
      definition: body.definition,
      machine,
      provider,
      artifactStore: new MemoryArtifactStore(),
      policy: createAudit0RunPolicy(),
    })

    const state = machine.snapshot()
    expect(outcome.state.status).toBe('completed')
    expect(state.stageEndReceipts.find(receipt => receipt.stageIndex === 1)?.reason).toBe('measured-budget-inability')
    expect(new Set(state.artifacts.filter(artifact => artifact.stageId === 'discovery').map(artifact => artifact.waveId)).size)
      .toBeLessThan(body.definition.discoverySafetyCeiling)
    await expect(restoreSelected(machine)).resolves.toBeDefined()
  })

  it('seals a deterministic receipt when the configured discovery safety ceiling is reached', async () => {
    const definition = structuredClone(audit0Definition)
    const discovery = definition.stages.find(stage => stage.kind === 'discovery')!
    discovery.waves = discovery.waves.slice(0, 4)
    definition.discoverySafetyCeiling = discovery.waves.length
    definition.limits.maxModelCalls = 512
    const base = new DeterministicAuditProvider()
    const provider: AgentProvider = {
      async run(request): Promise<AgentResult> {
        const result = await base.run(request)
        if (request.task.promptKind !== 'research' || result.protocol.research === undefined) return result
        const submission = JSON.parse(result.files[SUBMISSION_PATH]!) as Record<string, unknown>
        submission.materialHighCriticalDelta = true
        return {
          ...result,
          files: { ...result.files, [SUBMISSION_PATH]: JSON.stringify(submission) },
          protocol: { research: { ...result.protocol.research, materialHighCriticalDelta: true } },
        }
      },
    }
    const machine = await createControlledMachine(definition, 'd'.repeat(64), 'safety-ceiling-fixture')
    const outcome = await runExperiment({
      definition, machine, provider, artifactStore: new MemoryArtifactStore(), policy: createAudit0RunPolicy(),
    })

    expect(outcome.state.status).toBe('completed')
    expect(outcome.state.stageEndReceipts.find(receipt => receipt.stageIndex === 1)).toMatchObject({
      reason: 'safety-ceiling-reached',
      evidence: {
        configuredWaves: 4,
        pools: expect.arrayContaining([
          expect.objectContaining({ poolId: 'luna', completedWaves: 4 }),
          expect.objectContaining({ poolId: 'deepseek', completedWaves: 4 }),
        ]),
      },
    })
    await expect(restoreSelected(machine)).resolves.toBeDefined()
  })
})
