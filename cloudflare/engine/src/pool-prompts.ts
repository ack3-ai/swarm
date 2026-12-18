import type { AuditStageKind, ExperimentDefinition, PoolPromptOverrides, StageKind, TaskDefinition } from './contracts.js'
import { promptFileInstructions, validateStagePrompts } from './methods/system-prompts.js'
import { poolLensTexts, withoutLenses } from './lenses.js'

/** The distinct {{NAME}} placeholders of a text. An override must keep those of the text it replaces. */
export function promptPlaceholders(text: string): string {
  return [...new Set(text.match(/\{\{[A-Za-z0-9_]+\}\}/g) ?? [])].toSorted().join(', ') || 'none'
}

/** The sealed overrides of one pool, if the release has any. */
export function poolPromptOverrides(definition: ExperimentDefinition, poolId: string | undefined): PoolPromptOverrides | undefined {
  return poolId !== undefined && definition.poolPrompts !== undefined && Object.hasOwn(definition.poolPrompts, poolId)
    ? definition.poolPrompts[poolId] : undefined
}

/** The release as one pool's tasks see it. Without overrides for that pool this is the release
 * itself, so its prompts render exactly as before. */
export function poolPromptDefinition(definition: ExperimentDefinition, poolId: string | undefined): ExperimentDefinition {
  const overrides = poolPromptOverrides(definition, poolId)
  return overrides === undefined ? definition : { ...definition,
    prompts: { ...definition.prompts, ...overrides.prompts },
    stagePrompts: { ...definition.stagePrompts, ...overrides.stagePrompts },
    // The pool's wording of a lens replaces its text; the list and the deal stay the release's.
    ...(overrides.lenses === undefined || definition.lenses === undefined ? {} : { lenses: definition.lenses.map(lens =>
      Object.hasOwn(overrides.lenses!, lens.id) ? { ...lens, text: overrides.lenses![lens.id]! } : lens) }) }
}

/** A task with its pool's texts. The task objective is the stage text, which coverage fills in as its perspective. */
export function poolPromptView(definition: ExperimentDefinition, task: TaskDefinition, stageKind?: StageKind) {
  const view = poolPromptDefinition(definition, task.modelPool)
  if (view === definition) return { definition, task }
  const kind = stageKind ?? definition.stages.find(stage => stage.waves.some(wave => wave.tasks.some(candidate => candidate.id === task.id)))?.kind
  const objective = poolPromptOverrides(definition, task.modelPool)?.stagePrompts?.[kind as AuditStageKind]
  return { definition: view, task: objective === undefined ? task : { ...task, objective } }
}

/** Each pool prompt file reduced to the texts this release uses; undefined when no pool names one.
 * `contents` holds each file's parsed JSON by pool ID, read next to the config like the main prompt file.
 * Placeholders and the other release rules are checked when the release is validated. */
export function sealPoolPrompts(pools: readonly { id: string; promptFile?: unknown; lenses?: unknown }[],
  contents: Readonly<Record<string, unknown>> | undefined,
  definition: Pick<ExperimentDefinition, 'prompts' | 'stagePrompts' | 'lenses'>): ExperimentDefinition['poolPrompts'] {
  for (const id of Object.keys(contents ?? {})) {
    if (!pools.some(pool => pool.id === id && pool.promptFile !== undefined)) throw new TypeError(`model pool ${id} prompt text requires promptFile`)
  }
  const sealed: Record<string, PoolPromptOverrides> = {}
  for (const pool of pools) {
    if (pool.promptFile === undefined) continue
    if (typeof pool.promptFile !== 'string' || pool.promptFile.trim() === '') throw new TypeError(`model pool ${pool.id} promptFile must name a file`)
    if (contents === undefined || !Object.hasOwn(contents, pool.id)) throw new TypeError(`model pool ${pool.id} promptFile contents are required`)
    const file = contents[pool.id]
    // The main file's rules: known stage and instruction keys, each with non-empty text, and lenses of the main file.
    let lenses: Record<string, string> | undefined
    try {
      validateStagePrompts(withoutLenses(file), [])
      promptFileInstructions(file)
      lenses = poolLensTexts(file, definition.lenses)
    } catch (error) {
      throw new TypeError(`model pool ${pool.id} promptFile: ${(error as Error).message}`)
    }
    if (lenses !== undefined && pool.lenses === false) {
      throw new TypeError(`model pool ${pool.id} sets lenses: false, so its promptFile may not reword lenses`)
    }
    const { instructions, lenses: _lenses, ...stages } = file as Record<string, unknown>
    const used = (texts: object, sealedTexts: object) =>
      Object.fromEntries(Object.entries(texts).filter(([key]) => Object.hasOwn(sealedTexts, key))) as Record<string, string>
    const stagePrompts = used(stages, definition.stagePrompts)
    const prompts = used((instructions ?? {}) as object, definition.prompts)
    if (Object.keys(stagePrompts).length + Object.keys(prompts).length === 0 && lenses === undefined) {
      throw new TypeError(`model pool ${pool.id} promptFile sets no prompt that this audit uses`)
    }
    sealed[pool.id] = { ...(Object.keys(stagePrompts).length === 0 ? {} : { stagePrompts }),
      ...(Object.keys(prompts).length === 0 ? {} : { prompts }), ...(lenses === undefined ? {} : { lenses }) }
  }
  return Object.keys(sealed).length === 0 ? undefined : sealed
}
