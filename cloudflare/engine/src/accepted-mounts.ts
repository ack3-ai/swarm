import type { AgentRequest, ArtifactRecord, ExperimentDefinition, TaskDefinition } from './contracts.js'
import { canonicalJson } from './canonical.js'
import { assertResearchLeadCustody, createNegativeReviewInput, negativeReviewReadingView } from './protocol-transforms.js'
import { configuredResearchTaskPoolId, researchTaskPoolId } from './research-scheduler.js'
import { PermanentRunFailure } from './run-errors.js'
import { SUBMISSION_PATH } from './submission.js'
import {
  acceptedScratchBundle, isScratchBundlePath, pocBundleDirectory, pocManifestTask, sameScratchLane, scratchRetained, scratchRetainedPath,
} from './poc-handoff.js'
import { isReconArtifact, RECON_FILES } from './recon.js'
import { RECON_LEADS_FILE } from './steering-check.js'
import { SYNTHESIS_SUMMARY_DIRECTORY, SYNTHESIS_SUMMARY_FILES } from './methods/system-prompts.js'
import { COMPUTED_SEVERITY_PATH, computedSeverityMarkdown, verifiedOutcomes } from './computed-severity.js'

export type AcceptedMountMode =
  | 'none'
  | 'research-frontier'
  | 'negative-review-packet-only'
  | 'full-frontier'
  | 'synthesis-summary'

export function acceptedMountMode(task: Pick<TaskDefinition, 'promptKind'> & Partial<Pick<TaskDefinition, 'visibility'>>): AcceptedMountMode {
  switch (task.promptKind) {
    case 'coverage-challenge':
      // coverageMode "gap-hunter": the only coverage task that sees earlier work, and only synthesis's summary of it.
      return task.visibility === undefined || task.visibility === 'none' ? 'none' : 'synthesis-summary'
    case 'research':
      return 'research-frontier'
    case 'negative-review':
      return 'negative-review-packet-only'
    case 'synthesis':
    case 'verification':
    case 'reporting':
      return 'full-frontier'
    default:
      return 'none'
  }
}

export const researchIndexPath = '/workspace/accepted/research-index.md'
/** One line per accepted observation, by pool, next to the full index. */
export const researchIndexShortPath = '/workspace/accepted/research-index-short.md'
/** The searches accepted tasks recorded, with the lead each one served and what it concluded. */
export const SEARCH_LOG_PATH = '/workspace/accepted/search-log.md'

export function acceptedEvidencePath(artifact: Pick<ArtifactRecord, 'taskId'>, path: string): string {
  if (!/^[A-Za-z0-9._-]{1,120}$/.test(artifact.taskId)) {
    throw new PermanentRunFailure(`unsafe accepted task id: ${artifact.taskId}`, 'integrity-failed')
  }
  return `/workspace/accepted/by-task/${artifact.taskId.toLowerCase()}/${path}`
}

export function acceptedResearch(artifacts: readonly ArtifactRecord[]): readonly ArtifactRecord[] {
  return artifacts.filter(artifact => artifact.status === 'accepted' && artifact.protocol.research !== undefined)
}

export function researchEvidencePaths(artifact: ArtifactRecord): { documents: readonly string[], observations: string } {
  const documents = artifact.files.filter(path => path !== SUBMISSION_PATH && !isScratchBundlePath(path))
  if (documents.length === 0 || !artifact.files.includes(SUBMISSION_PATH)) {
    throw new PermanentRunFailure(`accepted research evidence is incomplete: ${artifact.taskId}`, 'integrity-failed')
  }
  return {
    documents: documents.map(path => acceptedEvidencePath(artifact, path)),
    observations: acceptedEvidencePath(artifact, SUBMISSION_PATH),
  }
}

/** Resolve the admission's selected lineage, never a newer or different-pool peer. */
export function researchPredecessor(
  definition: ExperimentDefinition,
  task: TaskDefinition,
  artifacts: readonly ArtifactRecord[],
): ArtifactRecord | undefined {
  const assignment = task.research
  if (assignment === undefined || assignment.buildsOn === 'none') return undefined
  const selected = assignment.buildsOn.match(/^wave-(\d+)\/research-(\d+)$/)
  const poolId = configuredResearchTaskPoolId(task)
  const discovery = definition.stages.find(stage => stage.kind === 'discovery')
  const peer = selected === null ? undefined : discovery?.waves.flatMap(wave => wave.tasks).find(candidate => (
    candidate.promptKind === 'research' && configuredResearchTaskPoolId(candidate) === poolId
    && candidate.research?.wave === Number(selected[1]) && candidate.research.researcher === Number(selected[2])
  ))
  const matches = acceptedResearch(artifacts).filter(artifact => (
    artifact.stageId === discovery?.id && artifact.taskId === peer?.id
  ))
  if (matches.length !== 1) {
    throw new PermanentRunFailure(
      `assigned research predecessor is missing or ambiguous: ${task.id} -> ${assignment.buildsOn} (${poolId})`,
      'integrity-failed',
    )
  }
  return matches[0]!
}

const oneLine = (text: string, max: number) => {
  const flat = text.replace(/\s+/g, ' ').trim()
  return flat.length <= max ? flat : `${flat.slice(0, max - 1)}…`
}

/** One line per accepted research observation, grouped by pool, with its lead check when there is one. */
export function researchIndexShort(artifacts: readonly ArtifactRecord[]): string {
  const byPool = new Map<string, string[]>()
  for (const artifact of acceptedResearch(artifacts)) {
    const pool = artifact.taskId.match(/^pool-(.+)-wave-\d+-research-\d+$/)?.[1] ?? artifact.provider
    const checks = new Map((artifact.protocol.research!.leadChecks ?? []).map(check => [check.observationId, check.conclusion]))
    const lines = byPool.get(pool) ?? []
    for (const observation of artifact.protocol.research!.observations) {
      const check = checks.get(observation.id)
      lines.push(`- ${observation.id} | ${artifact.waveId} | ${check === undefined ? 'reported' : `lead ${check}`} | ${oneLine(observation.statement, 160)}`)
    }
    byPool.set(pool, lines)
  }
  const sections = [...byPool.entries()].toSorted(([left], [right]) => left.localeCompare(right))
    .map(([pool, lines]) => `## ${pool} (${lines.length})\n${lines.join('\n')}`)
  return `# Accepted research, one line per observation\n\nEvery pool and area is listed, not only yours. `
    + `Open a task's write-up through research-index.md when a line touches your code.\n\n${sections.join('\n\n')}\n`
}

/** The queries accepted tasks recorded, so later agents read them before searching again. Null when there are none. */
export function searchLog(artifacts: readonly ArtifactRecord[]): string | null {
  const lines: string[] = []
  for (const artifact of artifacts.filter(record => record.status === 'accepted')) {
    for (const query of artifact.protocol.recon?.researchQueries ?? []) {
      lines.push(`- "${oneLine(query, 200)}" | ${artifact.taskId} | recon`)
    }
    for (const check of artifact.protocol.research?.leadChecks ?? []) {
      for (const query of check.researchQueries ?? []) {
        lines.push(`- "${oneLine(query, 200)}" | ${artifact.taskId} | ${check.observationId} ${check.conclusion}: ${oneLine(check.evidence, 160)}`)
      }
    }
  }
  if (lines.length === 0) return null
  return `# Searches already made\n\nQueries that accepted tasks recorded, with the lead each one served and what it concluded. `
    + `Read this before searching, and do not repeat a query or a near-repeat of one.\n\n${[...new Set(lines)].join('\n')}\n`
}

function researchIndex(artifacts: readonly ArtifactRecord[]): string {
  const entries = acceptedResearch(artifacts).map(artifact => {
    assertResearchLeadCustody(artifact)
    const paths = researchEvidencePaths(artifact)
    return [
      `## ${artifact.stageId}/${artifact.waveId}/${artifact.taskId} | ${artifact.provider}`,
      `sha256:${artifact.contentDigest}`,
      ...paths.documents.map(path => `Evidence: [${path}](${path})`),
      `Observations: [${paths.observations}](${paths.observations})`,
      ...artifact.protocol.research!.observations.map(observation => `- ${observation.id} | ${observation.statement}`),
      ...(artifact.protocol.research!.leadChecks ?? []).map(check =>
        `- Lead check ${check.observationId} | ${check.conclusion} | ${check.evidenceMethod} | untested: ${check.remainingUntestedConditions.join('; ') || 'none'} | ${check.evidence}`),
    ].join('\n')
  })
  const pointer = entries.length === 0 ? '' : 'A one-line view of every pool\'s and area\'s observations is in '
    + '[research-index-short.md](research-index-short.md); searches already made are in [search-log.md](search-log.md) when there are any.\n\n'
  return `# Immutable accepted research index\n\n${pointer}${entries.join('\n\n')}\n`
}

interface AcceptedWorkspace {
  exec(command: string, options: { timeout: number }): Promise<unknown>
  mkdir(path: string, options: { recursive: boolean }): Promise<unknown>
  writeFile(path: string, content: string): Promise<unknown>
}

interface AcceptedArtifactReader {
  read(record: ArtifactRecord): Promise<Readonly<Record<string, string>>>
}

async function trustedExec(sandbox: AcceptedWorkspace, command: string, failure: string): Promise<void> {
  const result = await sandbox.exec(command, { timeout: 60_000 }) as { success?: boolean, stderr?: string } | undefined
  if (result?.success !== true) {
    throw new PermanentRunFailure(`${failure}: ${String(result?.stderr ?? '').slice(-2_000)}`, 'integrity-failed')
  }
}

/** `pocTests`: the release keeps discovery PoC tests (keepPocs), so the verifier receives them. */
export async function writeAccepted(
  sandbox: AcceptedWorkspace,
  request: Pick<AgentRequest, 'task' | 'visibleArtifacts'>,
  store: AcceptedArtifactReader,
  options: { pocTests?: boolean } = {},
): Promise<void> {
  await sandbox.exec('/usr/local/bin/ack3-reset-accepted', { timeout: 10_000 })
  const mode = acceptedMountMode(request.task)
  if (mode === 'none') return
  if (mode === 'synthesis-summary') {
    const synthesis = request.visibleArtifacts.filter(record => record.stageId === 'synthesis' && record.status === 'accepted')
    if (synthesis.length !== 1) throw new PermanentRunFailure('the gap hunter needs exactly one accepted synthesis', 'integrity-failed')
    const files = await store.read(synthesis[0]!)
    await sandbox.mkdir(SYNTHESIS_SUMMARY_DIRECTORY, { recursive: true })
    for (const name of SYNTHESIS_SUMMARY_FILES) {
      if (typeof files[name] !== 'string') throw new PermanentRunFailure(`accepted synthesis file is missing: ${name}`, 'integrity-failed')
      await sandbox.writeFile(`${SYNTHESIS_SUMMARY_DIRECTORY}/${name}`, files[name])
    }
    return
  }
  if (mode === 'negative-review-packet-only') {
    const input = await createNegativeReviewInput(request.visibleArtifacts)
    const packet = canonicalJson(input)
    const view = request.task.output.schema === 'ack3.negative-review.policy-v3'
      ? negativeReviewReadingView(input) : undefined
    await sandbox.writeFile('/workspace/accepted/negative-disposition-review-input.json', packet)
    if (view !== undefined) await sandbox.writeFile('/workspace/accepted/negative-disposition-review-view.json', view)
    if (request.task.providerClass === 'additive') {
      await sandbox.mkdir('/input', { recursive: true })
      await sandbox.writeFile('/input/negative-disposition-review-input.json', packet)
      if (view !== undefined) await sandbox.writeFile('/input/negative-disposition-review-view.json', view)
    } else {
      await sandbox.writeFile('/workspace/results/negative-disposition-review-input.json', packet)
      if (view !== undefined) await sandbox.writeFile('/workspace/results/negative-disposition-review-view.json', view)
    }
    return
  }
  // Recon notes keep fixed paths, /workspace/accepted/recon/<file>, so their links resolve.
  for (const record of request.visibleArtifacts.filter(isReconArtifact)) {
    const files = await store.read(record)
    await sandbox.mkdir('/workspace/accepted/recon', { recursive: true })
    for (const path of RECON_FILES) {
      if (typeof files[path] !== 'string') throw new PermanentRunFailure(`accepted recon file is missing: ${path}`, 'integrity-failed')
      await sandbox.writeFile(`/workspace/accepted/${path}`, files[path])
    }
    // reconLeads: the first leads, at /workspace/accepted/recon/leads.md like the notes.
    if (record.files.includes(RECON_LEADS_FILE)) {
      if (typeof files[RECON_LEADS_FILE] !== 'string') throw new PermanentRunFailure(`accepted recon file is missing: ${RECON_LEADS_FILE}`, 'integrity-failed')
      await sandbox.writeFile(`/workspace/accepted/${RECON_LEADS_FILE}`, files[RECON_LEADS_FILE])
    }
  }
  const artifacts = mode === 'research-frontier' ? acceptedResearch(request.visibleArtifacts) : request.visibleArtifacts
  // keepPocs: a research lane skips files its accepted bundles already keep; the
  // verifier gets every bundle once, laid out by a trusted extractor.
  const capture = request.task.research?.scratchCapture === undefined ? undefined : request.task.research
  const pocTests = options.pocTests === true && request.task.promptKind === 'verification'
  // Per path, the latest kept version: a file changed back to an older kept version is new again.
  const retained = new Map<string, { wave: number, path: string, sha256: string }>()
  const pocTasks: ReturnType<typeof pocManifestTask>[] = []
  if (pocTests) await sandbox.mkdir(pocBundleDirectory, { recursive: true })
  // Keep only one hash-verified artifact's file bodies resident while mounting
  // the frontier. Verification and reporting can consume many large artifacts.
  for (const record of artifacts) {
    const files = await store.read(record)
    if (mode === 'research-frontier') {
      researchEvidencePaths(record)
      if (record.files.some(path => typeof files[path] !== 'string')) {
        throw new PermanentRunFailure(`accepted research file is missing: ${record.taskId}`, 'integrity-failed')
      }
    }
    const scratch = acceptedScratchBundle(record, files)
    if (scratch !== undefined && capture !== undefined && sameScratchLane(request.task, record, scratch.bundle)) {
      const wave = pocManifestTask(record, scratch.path).wave
      for (const file of scratch.bundle.files) {
        if ((retained.get(file.path)?.wave ?? -1) < wave) retained.set(file.path, { wave, path: file.path, sha256: file.sha256 })
      }
    }
    if (scratch !== undefined && pocTests) {
      await sandbox.writeFile(`${pocBundleDirectory}/${record.taskId}.json`, files[scratch.path]!)
      pocTasks.push(pocManifestTask(record, scratch.path))
    }
    for (const [path, content] of Object.entries(files)) {
      // Bundles are never mounted as documents or aliased into results.
      if (path === scratch?.path) continue
      const destination = acceptedEvidencePath(record, path)
      await sandbox.mkdir(destination.slice(0, destination.lastIndexOf('/')), { recursive: true })
      await sandbox.writeFile(destination, content)
      if (mode === 'research-frontier' || path === SUBMISSION_PATH) continue
      const researchPath = discoveryResearchPromptPath(record, path)
      const promptPath = researchPath !== path
        ? researchPath
        : record.stageId === 'coverage' && record.taskId.startsWith('challenge-')
            && record.taskId !== 'coverage-union'
          ? `coverage-challenges/${record.taskId}.md`
          : path
      const promptDestination = `/workspace/results/${promptPath}`
      await sandbox.mkdir(promptDestination.slice(0, promptDestination.lastIndexOf('/')), { recursive: true })
      await sandbox.writeFile(promptDestination, content)
    }
  }
  // Full-frontier mounts write the same index twice; build it once (it can be megabytes).
  const index = researchIndex(artifacts)
  await sandbox.writeFile(researchIndexPath, index)
  if (acceptedResearch(artifacts).length > 0) await sandbox.writeFile(researchIndexShortPath, researchIndexShort(artifacts))
  const searches = searchLog(request.visibleArtifacts)
  if (searches !== null) await sandbox.writeFile(SEARCH_LOG_PATH, searches)
  if (capture !== undefined) {
    await sandbox.writeFile(scratchRetainedPath, scratchRetained(capture.laneScratchPath, [...retained.values()]))
    await trustedExec(sandbox, `chown 0:0 ${scratchRetainedPath} && chmod 0600 ${scratchRetainedPath}`,
      'retained scratch list permissions failed')
  }
  if (pocTests) {
    await sandbox.writeFile(`${pocBundleDirectory}/manifest.json`, canonicalJson({ schemaVersion: 1, tasks: pocTasks }))
    await trustedExec(sandbox, 'node /usr/local/bin/ack3-mount-tests', 'discovery PoC test mount failed')
  }
  if (mode === 'research-frontier') return
  // computedSeverity: the table the reporter must use, from the accepted verification facts.
  if (request.task.promptKind === 'reporting' && request.task.computedSeverity === true) {
    await sandbox.writeFile(COMPUTED_SEVERITY_PATH, computedSeverityMarkdown(verifiedOutcomes(request.visibleArtifacts)))
  }
  const accepted = canonicalJson(request.visibleArtifacts)
  await sandbox.writeFile('/workspace/accepted/accepted-artifacts.json', accepted)
  await sandbox.writeFile('/workspace/results/research-index.md', artifacts === request.visibleArtifacts ? index : researchIndex(request.visibleArtifacts))
  await sandbox.writeFile('/workspace/results/accepted-artifacts.json', accepted)
}

export function discoveryResearchPromptPath(
  artifact: Pick<ArtifactRecord, 'stageId' | 'taskId' | 'provider'>,
  path: string,
): string {
  if (artifact.stageId !== 'discovery') return path
  const poolId = researchTaskPoolId(
    artifact.taskId,
    artifact.taskId.startsWith('additive-') ? 'additive' : 'core',
  )
  return poolId === 'luna' ? path : path.replace(/^waves\//, `${poolId.toLowerCase()}-waves/`)
}
