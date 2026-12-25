import type { ExperimentDefinition, ResearchLens, TaskDefinition } from './contracts.js'

// Lenses: optional ways to read the target, listed in the prompt file and dealt by the
// engine to discovery research lanes. Releases without lenses seal none of this.

export const LENS_MAX_COUNT = 16
export const LENS_ID_MAX_LENGTH = 40
export const LENS_TEXT_MAX_BYTES = 2048
const lensIdPattern = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/
const textRule = `must be non-empty text of at most ${LENS_TEXT_MAX_BYTES} bytes`

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value)
const validText = (text: unknown): text is string => typeof text === 'string' && text.trim() !== ''
  && new TextEncoder().encode(text).byteLength <= LENS_TEXT_MAX_BYTES

/** A lens list as a prompt file writes it: 1 to 16 entries of { id, text }; each ID a unique lowercase slug. */
export function parseLensList(value: unknown, name: string): ResearchLens[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > LENS_MAX_COUNT) {
    throw new TypeError(`${name} must list 1 to ${LENS_MAX_COUNT} lenses`)
  }
  const ids = new Set<string>()
  return value.map((entry: unknown, index) => {
    if (!record(entry) || Object.keys(entry).some(key => key !== 'id' && key !== 'text')) {
      throw new TypeError(`${name}[${index}] must contain only id and text`)
    }
    const { id, text } = entry
    if (typeof id !== 'string' || id.length > LENS_ID_MAX_LENGTH || !lensIdPattern.test(id)) {
      throw new TypeError(`${name}[${index}].id must be a lowercase slug of at most ${LENS_ID_MAX_LENGTH} characters`)
    }
    // Exports count tasks without a lens under "none".
    if (id === 'none') throw new TypeError(`${name}[${index}].id none is reserved for tasks without a lens`)
    if (ids.has(id)) throw new TypeError(`${name} repeats lens ${id}`)
    if (!validText(text)) throw new TypeError(`lens ${id} text ${textRule}`)
    ids.add(id)
    return { id, text }
  })
}

/** The main prompt file's lens list, or undefined when it has none (lenses off). */
export function promptFileLenses(file: unknown): ResearchLens[] | undefined {
  const value = record(file) ? file.lenses : undefined
  return value === undefined ? undefined : parseLensList(value, 'lenses')
}

/** A prompt file without its lens list, which is checked on its own. */
export function withoutLenses(file: unknown): unknown {
  if (!record(file) || !Object.hasOwn(file, 'lenses')) return file
  const { lenses: _lenses, ...rest } = file
  return rest
}

/** A pool prompt file's lens list: new wording for some of the release's lenses, by ID. It cannot add lenses. */
export function poolLensTexts(file: unknown, lenses: readonly ResearchLens[] | undefined): Record<string, string> | undefined {
  const value = record(file) ? file.lenses : undefined
  if (value === undefined) return undefined
  const texts: Record<string, string> = {}
  for (const lens of parseLensList(value, 'lenses')) {
    if (lenses?.some(sealed => sealed.id === lens.id) !== true) throw new TypeError(`unknown lens ${lens.id}`)
    texts[lens.id] = lens.text
  }
  return texts
}

/**
 * Deal lenses like cards. `takers` holds each wave's number of lens-taking lanes, in deal order
 * (pools in config order, then lanes in order). Wave 0 starts at lens 0, and each later wave
 * continues where the previous one stopped. If that would start a wave where the previous wave
 * started, so that every lane would get its lens again, the wave starts one lens later. Returns
 * each wave's lens indexes in the same order; it depends only on the wave and the lane position.
 */
export function dealLenses(takers: readonly number[], lensCount: number): number[][] {
  if (!Number.isSafeInteger(lensCount) || lensCount < 1) throw new TypeError('lens count must be a positive integer')
  let start = 0
  return takers.map((count, wave) => {
    if (!Number.isSafeInteger(count) || count < 0) throw new TypeError('lens takers must be non-negative integers')
    if (wave > 0) {
      const previous = takers[wave - 1]!
      const next = (start + previous) % lensCount
      start = previous > 0 && next === start ? (next + 1) % lensCount : next
    }
    return Array.from({ length: count }, (_, lane) => (start + lane) % lensCount)
  })
}

/** The lens block of a research prompt: the intro line and the task's own lens. Empty for tasks without
 * a lens, so releases without lenses render as before. `definition` is the pool's view of the release. */
export function lensInstruction(definition: ExperimentDefinition, task: TaskDefinition): string {
  const id = task.research?.lens
  if (id === undefined) return ''
  const lens = definition.lenses?.find(entry => entry.id === id)
  if (lens === undefined || definition.prompts.lensIntro === undefined) {
    throw new TypeError(`research task ${task.id} names unknown lens ${id}`)
  }
  return `\n\n${definition.prompts.lensIntro}\n${lens.text}`
}

/** A stored release's lenses: the list and its intro together, each task's lens from that list on a discovery
 * research lane (one that builds on nothing, or whose plan entry set lens: true), never on the steering judge, and
 * pool wording only for listed lenses. A release without lenses has none of them. */
export function validateSealedLenses(definition: ExperimentDefinition): void {
  const lenses = definition.lenses
  const intro = definition.prompts.lensIntro
  if (lenses === undefined) {
    if (intro !== undefined) throw new TypeError('lensIntro requires lenses')
  } else {
    parseLensList(lenses, 'experiment.lenses')
    if (typeof intro !== 'string' || intro.trim() === '') throw new TypeError('lenses require a non-empty lensIntro')
  }
  const known = (id: string) => lenses?.some(lens => lens.id === id) === true
  for (const stage of definition.stages) {
    for (const wave of stage.waves) {
      for (const task of wave.tasks) {
        const id = task.research?.lens
        if (id === undefined) continue
        if (typeof id !== 'string' || !known(id)) throw new TypeError(`research task ${task.id} names unknown lens ${String(id)}`)
        if (stage.kind !== 'discovery' || task.promptKind !== 'research' || task.research!.steers !== undefined) {
          throw new TypeError('only discovery research tasks take a lens, never the steering judge')
        }
      }
    }
  }
  for (const [poolId, overrides] of Object.entries(definition.poolPrompts ?? {})) {
    if (overrides.lenses === undefined) continue
    if (!record(overrides.lenses)) throw new TypeError(`model pool ${poolId} lens overrides must be an object`)
    for (const [id, text] of Object.entries(overrides.lenses)) {
      if (!known(id)) throw new TypeError(`model pool ${poolId} rewords unknown lens ${id}`)
      if (!validText(text)) throw new TypeError(`model pool ${poolId} lens ${id} text ${textRule}`)
    }
  }
}
