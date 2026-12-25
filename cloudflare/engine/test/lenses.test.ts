import { describe, expect, it } from 'vitest'
import prompts from '../../../docs/examples/prompts.json' with { type: 'json' }
import document from './fixtures/audit0-hello-vault.json' with { type: 'json' }
import { canonicalJson } from '../src/canonical.js'
import { compileExperimentConfig as compile } from '../src/config-compiler.js'
import type { ExperimentDefinition, TaskDefinition } from '../src/contracts.js'
import { dealLenses } from '../src/lenses.js'
import { assertAmendmentFrontier } from '../src/manifest-amendment.js'
import { DEFAULT_LENS_INTRO } from '../src/methods/system-prompts.js'
import { renderTaskPrompt } from '../src/prompts.js'
import { compiledTaskContract } from '../src/task-contract.js'
import { validateExperiment } from '../src/validation.js'

// Feature: optional lenses in the prompt file, dealt by the engine across discovery research lanes.
const deadline = '2026-11-17T00:00:00.000Z'
const LENSES = [
  { id: 'trust-boundaries', text: 'Trust boundaries: follow each value that a caller or an outside system controls.' },
  { id: 'state-order', text: 'State order: change the order of steps that write stored state, and repeat them.' },
  { id: 'edge-values', text: 'Edge values: try zero, one, the largest value and empty input, and check rounding.' },
  { id: 'role-powers', text: 'Role powers: check what each role can do to the others.' },
  { id: 'outside-calls', text: 'Outside calls: check every call into code the target does not control.' },
  { id: 'docs-mismatch', text: 'Docs mismatch: compare the code with its comments, documentation and tests.' },
  { id: 'setup-steps', text: 'Setup steps: check deployment, initialization, configuration and upgrades.' },
]
const lensList = (count: number) => Array.from({ length: count }, (_, index) => LENSES[index]
  ?? { id: `extra-${index + 1}`, text: `Extra angle ${index + 1}: read the code with this in mind.` })
const withLenses = (count = 7, extra: object = {}) => ({ ...prompts, lenses: lensList(count), ...extra })
const base = { ...document, forceSearch: true, nativeSearch: {} }
const [luna, deepseek] = document.modelPools
const pools = (agents: Readonly<Record<string, number>>, extra: Readonly<Record<string, object>> = {}) =>
  Object.entries(agents).map(([id, count]) => ({ ...(id === 'luna' ? luna : deepseek)!, id, agents: count, ...extra[id] }))
const layout = (agents: Readonly<Record<string, number>>, waves: number, extra: object = {}) =>
  ({ ...base, maxDiscoveryWaves: waves, modelPools: pools({ ...agents, deepseek: agents.deepseek ?? 0 }), ...extra })

const discovery = (definition: ExperimentDefinition) => definition.stages.find(stage => stage.kind === 'discovery')!
const allTasks = (definition: ExperimentDefinition) => definition.stages.flatMap(stage =>
  stage.waves.flatMap(wave => wave.tasks.map(task => ({ task, stageKind: stage.kind }))))
/** Each wave's tasks in order, as the index of their lens in the list, or '-' without one. */
const dealt = (definition: ExperimentDefinition) => discovery(definition).waves.map(wave => wave.tasks.map(task =>
  task.research!.lens === undefined ? '-' : definition.lenses!.findIndex(lens => lens.id === task.research!.lens)))
/** Builders need their peer's artifacts to render; their own assignment is what matters here. */
const standalone = (task: TaskDefinition): TaskDefinition => task.research === undefined ? task
  : { ...task, research: { ...task.research, buildsOn: 'none' } }
const render = (definition: ExperimentDefinition, task: TaskDefinition, stageKind: ExperimentDefinition['stages'][number]['kind'],
  extra: { diagnostics?: readonly string[], formatRepairOnly?: boolean } = {}) =>
  renderTaskPrompt({ definition, task: standalone(task), stageKind, visibleArtifacts: [], deadline, ...extra })
const withoutLens = (task: TaskDefinition): TaskDefinition => {
  if (task.research?.lens === undefined) return task
  const { lens: _lens, ...research } = task.research
  return { ...task, research }
}

describe('lenses', () => {
  const plain = compile(base, prompts).definition
  const dealtRelease = compile(base, withLenses()).definition

  it('leaves audits without lenses unchanged', () => {
    expect(plain).not.toHaveProperty('lenses')
    expect(plain.prompts).not.toHaveProperty('lensIntro')
    for (const { task } of allTasks(plain)) expect(task.research ?? {}).not.toHaveProperty('lens')
    // lenses: true is the default; a lensIntro without a lens list is not sealed.
    const marked = { ...base, modelPools: base.modelPools.map(pool => ({ ...pool, lenses: true })) }
    expect(canonicalJson(compile(marked, prompts).definition)).toBe(canonicalJson(plain))
    expect(canonicalJson(compile(base, { ...prompts, instructions: { lensIntro: 'Not used.' } }).definition)).toBe(canonicalJson(plain))
  })

  it('seals the lens list, the intro and the lens of each lens-taking task, and nothing else', () => {
    expect(dealtRelease.lenses).toEqual(LENSES)
    expect(dealtRelease.prompts.lensIntro).toBe(DEFAULT_LENS_INTRO)
    const { lensIntro: _intro, ...catalog } = dealtRelease.prompts
    expect(catalog).toEqual(plain.prompts)
    expect(dealtRelease.pools).toEqual(plain.pools)
    expect(dealtRelease.stages.filter(stage => stage.kind !== 'discovery')).toEqual(plain.stages.filter(stage => stage.kind !== 'discovery'))
    expect(discovery(dealtRelease).waves.map(wave => ({ ...wave, tasks: wave.tasks.map(withoutLens) }))).toEqual(discovery(plain).waves)
    expect(compile(base, withLenses(7, { instructions: { lensIntro: 'Your angle:' } })).definition.prompts.lensIntro).toBe('Your angle:')
    expect(() => validateExperiment(dealtRelease)).not.toThrow()
  })

  describe('the deal', () => {
    it('deals pools in config order, then lanes in order, and continues each wave where the last one stopped', () => {
      // The worked example in docs/running-audit.md: 3 pools with 1 lane each, 7 lenses.
      const three = compile(layout({ luna: 1, deepseek: 1, kimi: 1 }, 3), withLenses()).definition
      expect(discovery(three).waves[0]!.tasks.map(task => task.modelPool)).toEqual(['luna', 'deepseek', 'kimi'])
      expect(dealt(three)).toEqual([[0, 1, 2], [3, 4, 5], [6, 0, 1]])
      expect(dealt(compile(layout({ luna: 2 }, 6), withLenses()).definition))
        .toEqual([[0, 1], [2, 3], [4, 5], [6, 0], [1, 2], [3, 4]])
      expect(dealt(dealtRelease).slice(0, 3)).toEqual([[0, 1, 2, 3, 4, 5], [6, 0, 1, 2, 3, 4], [5, 6, 0, 1, 2, 3]])
    })

    it('shifts a wave by one when it would start where the previous wave started', () => {
      expect(dealt(compile(layout({ luna: 7 }, 3), withLenses()).definition))
        .toEqual([[0, 1, 2, 3, 4, 5, 6], [1, 2, 3, 4, 5, 6, 0], [2, 3, 4, 5, 6, 0, 1]])
      expect(dealt(compile(layout({ luna: 2 }, 4), withLenses(2)).definition)).toEqual([[0, 1], [1, 0], [0, 1], [1, 0]])
      // A single lens goes to every lens-taking lane.
      expect(dealt(compile(base, withLenses(1)).definition).flat().every(index => index === 0)).toBe(true)
    })

    it('never gives a lane the same lens two waves in a row', () => {
      const repeats = (definition: ExperimentDefinition) => {
        const last = new Map<string, { wave: number, lens: string }>()
        const found: string[] = []
        for (const [wave, { tasks }] of discovery(definition).waves.entries()) for (const task of tasks) {
          const previous = last.get(task.workspaceKey)
          if (previous?.wave === wave - 1 && previous.lens === task.research!.lens) found.push(`${task.id}: ${task.research!.lens}`)
          last.set(task.workspaceKey, { wave, lens: task.research!.lens! })
        }
        return found
      }
      for (let count = 2; count <= 16; count += 1) {
        for (const agents of [{ luna: 2 }, { luna: 3 }, { luna: 2, deepseek: 2 }, { luna: 3, deepseek: 3 }, { luna: 1, deepseek: 1, kimi: 1 }]) {
          expect(repeats(compile(layout(agents, 16), withLenses(count)).definition), `${count} lenses, ${JSON.stringify(agents)}`).toEqual([])
        }
      }
      // Any steady layout: the same number of lens-taking lanes in every wave.
      for (let lanes = 1; lanes <= 24; lanes += 1) for (let count = 2; count <= 16; count += 1) {
        const waves = dealLenses(Array.from({ length: 16 }, () => lanes), count)
        for (let wave = 1; wave < waves.length; wave += 1) {
          expect(waves[wave]!.some((lens, lane) => lens === waves[wave - 1]![lane]), `${lanes} lanes, ${count} lenses`).toBe(false)
        }
      }
    })

    it('depends only on the wave and lane position, so a fork that adds waves continues the same deal', () => {
      const short = compile(layout({ luna: 3, deepseek: 3 }, 3), withLenses()).definition
      const long = compile(layout({ luna: 3, deepseek: 3 }, 9), withLenses()).definition
      expect(discovery(long).waves.slice(0, 3)).toEqual(discovery(short).waves)
      expect(dealLenses([2, 0, 2], 7)).toEqual([[0, 1], [], [2, 3]])
    })

    it('skips builder lanes: they get no lens and use none up', () => {
      const researchPlan = { first: [{ role: 'a' }, { role: 'b' }],
        cycle: [[{ role: 'a' }, { role: 'b', buildsOn: 'previous-wave/research-1' }]] }
      const planned = compile(layout({ luna: 2 }, 4, { researchPlan }), withLenses()).definition
      expect(dealt(planned)).toEqual([[0, 1], [2, '-'], [3, '-'], [4, '-']])
      const before = compile(layout({ luna: 2 }, 4, { researchPlan }), prompts).definition
      for (const wave of discovery(planned).waves.slice(1)) {
        const builder = wave.tasks[1]!
        expect(render(planned, builder, 'discovery')).toBe(render(before, builder, 'discovery'))
      }
    })

    it('deals a lens to a building lane whose plan entry sets lens: true, and keeps its peer', () => {
      const build = (lane: number, extra: object = {}) => ({ role: 'builder', buildsOn: `previous-wave/research-${lane}`, ...extra })
      const researchPlan = { first: [{ role: 'a' }, { role: 'b' }],
        cycle: [[build(2), build(1, { lens: true })], [build(2, { lens: true }), build(1, { lens: true })]] }
      const planned = compile(layout({ luna: 2 }, 4, { researchPlan }), withLenses()).definition
      // Only flagged builders take a lens; the unflagged one beside them takes none and uses none up.
      expect(dealt(planned)).toEqual([[0, 1], ['-', 2], [3, 4], ['-', 5]])
      const fresh = discovery(planned).waves[2]!.tasks
      expect(fresh.map(task => task.research!.buildsOn)).toEqual(['wave-1/research-2', 'wave-1/research-1'])
      expect(fresh.map(task => task.research!.role)).toEqual(['builder', 'builder'])
      // Without lenses in the prompt file, lens: true changes nothing.
      const unflagged = { ...researchPlan, cycle: [[build(2), build(1)], [build(2), build(1)]] }
      expect(canonicalJson(compile(layout({ luna: 2 }, 4, { researchPlan }), prompts).definition))
        .toBe(canonicalJson(compile(layout({ luna: 2 }, 4, { researchPlan: unflagged }), prompts).definition))
      expect(() => compile(layout({ luna: 2 }, 4, { researchPlan: { ...researchPlan, cycle: [[build(1, { lens: 'yes' }), build(2)]] } }),
        withLenses())).toThrow('researchPlan.cycle[0][0].lens must be true when set')
    })

    it('gives a lane a new lens each time when waves without lenses lie between', () => {
      const deal = dealLenses([8, 0, 8, 0, 0, 8], 5)
      for (let lane = 0; lane < 8; lane += 1) {
        const lensesOfLane = [0, 2, 5].map(wave => deal[wave]![lane]!)
        expect(new Set(lensesOfLane).size, `lane ${lane + 1}: ${lensesOfLane.join(', ')}`).toBe(3)
      }
    })

    it('keeps a pool with lenses: false on today\'s prompt and deals only to the other pools', () => {
      const agents = { luna: 2, deepseek: 2 }, optOut = { deepseek: { lenses: false } }
      const control = compile({ ...layout(agents, 3), modelPools: pools(agents, optOut) }, withLenses()).definition
      const before = compile(layout(agents, 3), prompts).definition
      expect(dealt(control)).toEqual([[0, 1, '-', '-'], [2, 3, '-', '-'], [4, 5, '-', '-']])
      expect(control.pools).toEqual(before.pools)
      for (const { task, stageKind } of allTasks(control).filter(({ task }) => task.modelPool === 'deepseek')) {
        expect(render(control, task, stageKind)).toBe(render(before, task, stageKind))
      }
    })

    it('deals lenses to a lensWaves pool only in its first waves, then its lanes research without a lens', () => {
      const agents = { luna: 2, deepseek: 2 }, sweep = { luna: { lensWaves: 2 } }
      const release = compile({ ...layout(agents, 4), modelPools: pools(agents, sweep) }, withLenses()).definition
      // Luna sweeps lenses in waves 0 and 1; DeepSeek keeps taking them, continuing the deal.
      expect(dealt(release)).toEqual([[0, 1, 2, 3], [4, 5, 6, 0], ['-', '-', 1, 2], ['-', '-', 3, 4]])
      const plainRelease = compile(layout(agents, 4), prompts).definition
      const later = allTasks(release).filter(({ task, stageKind }) => stageKind === 'discovery' && task.modelPool === 'luna' && task.research!.wave >= 2)
      expect(later.length).toBe(4)
      for (const { task, stageKind } of later) {
        const twin = allTasks(plainRelease).find(({ task: other }) => other.id === task.id)!
        expect(render(release, task, stageKind).replace(release.prompts.lensIntro!, '')).not.toContain('Trust boundaries:')
        expect(task.research!.lens).toBeUndefined()
        expect(twin.task.research!.lens).toBeUndefined()
      }
      expect(release.pools).toEqual(plainRelease.pools)
      // Without lensWaves the release is exactly as before.
      expect(canonicalJson(compile({ ...layout(agents, 4), modelPools: pools(agents) }, withLenses()).definition))
        .toBe(canonicalJson(compile(layout(agents, 4), withLenses()).definition))
    })
  })

  describe('rendering', () => {
    const stageText = `Stage instructions:\n${prompts.discovery}`

    it('shows a lens-taking task only its own lens, after the stage text', () => {
      let shown = 0
      for (const { task, stageKind } of allTasks(dealtRelease)) {
        const before = render(plain, withoutLens(task), stageKind)
        const prompt = render(dealtRelease, task, stageKind)
        if (task.research?.lens === undefined) {
          expect(prompt).toBe(before)
          continue
        }
        shown += 1
        const lens = LENSES.find(entry => entry.id === task.research!.lens)!
        expect(before).toContain(`${stageText}\n\n`)
        expect(prompt).toBe(before.replace(`${stageText}\n\n`, `${stageText}\n\n${DEFAULT_LENS_INTRO}\n${lens.text}\n\n`))
        for (const other of LENSES) {
          expect(prompt).not.toContain(other.id)
          if (other !== lens) expect(prompt).not.toContain(other.text)
        }
      }
      expect(shown).toBe(discovery(dealtRelease).waves.flatMap(wave => wave.tasks).length)
    })

    it('treats the lens like the stage text in corrections', () => {
      const task = discovery(dealtRelease).waves[1]!.tasks[0]!
      const lens = LENSES.find(entry => entry.id === task.research!.lens)!.text
      expect(render(dealtRelease, task, 'discovery', { diagnostics: ['x'] })).toContain(`${stageText}\n\n${DEFAULT_LENS_INTRO}\n${lens}`)
      const correction = { diagnostics: ['x'], formatRepairOnly: true }
      expect(render(dealtRelease, task, 'discovery', correction)).toBe(render(plain, withoutLens(task), 'discovery', correction))
      expect(compiledTaskContract(dealtRelease, 'discovery', task)).toContain(JSON.stringify(lens).slice(1, -1))
    })
  })

  describe('pool prompt files', () => {
    const profiled = { ...base, modelPools: base.modelPools.map(pool => pool.id === 'deepseek' ? { ...pool, promptFile: 'p.json' } : pool) }
    const poolFile = { lenses: [{ id: 'edge-values', text: 'Pool wording for edge values.' }], instructions: { lensIntro: 'Pool intro:' } }
    const reworded = compile(profiled, withLenses(), undefined, { deepseek: poolFile }).definition

    it('rewords lenses and the intro for that pool without changing the deal', () => {
      expect(reworded.poolPrompts).toEqual({ deepseek: { prompts: { lensIntro: 'Pool intro:' },
        lenses: { 'edge-values': 'Pool wording for edge values.' } } })
      expect(reworded.stages).toEqual(dealtRelease.stages)
      expect(reworded.lenses).toEqual(dealtRelease.lenses)
      const research = discovery(reworded).waves.flatMap(wave => wave.tasks)
      const edge = (pool: string) => research.find(task => task.modelPool === pool && task.research!.lens === 'edge-values')!
      expect(render(reworded, edge('deepseek'), 'discovery')).toContain('Pool intro:\nPool wording for edge values.\n\n')
      expect(render(reworded, edge('luna'), 'discovery')).toBe(render(dealtRelease, edge('luna'), 'discovery'))
      const other = research.find(task => task.modelPool === 'deepseek' && task.research!.lens === 'state-order')!
      expect(render(reworded, other, 'discovery')).toContain(`Pool intro:\n${LENSES[1]!.text}\n\n`)
      // A pool file may hold only lenses.
      expect(compile(profiled, withLenses(), undefined, { deepseek: { lenses: poolFile.lenses } }).definition.poolPrompts)
        .toEqual({ deepseek: { lenses: { 'edge-values': 'Pool wording for edge values.' } } })
    })

    it('refuses unknown, repeated or empty lens rewording, and rewording for a pool without lenses', () => {
      const withPool = (file: unknown, promptFile: unknown = withLenses(), config: object = profiled) =>
        () => compile(config, promptFile, undefined, { deepseek: file })
      expect(withPool({ lenses: [{ id: 'ghost', text: 'x' }] })).toThrow('model pool deepseek promptFile: unknown lens ghost')
      expect(withPool({ lenses: [{ id: 'edge-values', text: 'x' }] }, prompts)).toThrow('model pool deepseek promptFile: unknown lens edge-values')
      expect(withPool({ lenses: [poolFile.lenses[0], poolFile.lenses[0]] })).toThrow('model pool deepseek promptFile: lenses repeats lens edge-values')
      expect(withPool({ lenses: [{ id: 'edge-values', text: ' ' }] }))
        .toThrow('model pool deepseek promptFile: lens edge-values text must be non-empty text of at most 2048 bytes')
      expect(withPool({ lenses: [] })).toThrow('model pool deepseek promptFile: lenses must list 1 to 16 lenses')
      const optedOut = { ...profiled, modelPools: profiled.modelPools.map(pool => pool.id === 'deepseek' ? { ...pool, lenses: false } : pool) }
      expect(withPool(poolFile, withLenses(), optedOut)).toThrow('model pool deepseek sets lenses: false, so its promptFile may not reword lenses')
    })
  })

  it('refuses invalid lens lists and pool settings', () => {
    const lenses = (value: unknown) => () => compile(base, { ...prompts, lenses: value })
    expect(lenses({})).toThrow('lenses must list 1 to 16 lenses')
    expect(lenses([])).toThrow('lenses must list 1 to 16 lenses')
    expect(lenses(lensList(17))).toThrow('lenses must list 1 to 16 lenses')
    expect(() => compile(base, withLenses(16))).not.toThrow()
    expect(lenses([{ id: 'Trust Boundaries', text: 'x' }])).toThrow('lenses[0].id must be a lowercase slug of at most 40 characters')
    expect(lenses([{ id: 'a'.repeat(41), text: 'x' }])).toThrow('lenses[0].id must be a lowercase slug of at most 40 characters')
    expect(lenses([{ id: 'none', text: 'x' }])).toThrow('lenses[0].id none is reserved for tasks without a lens')
    expect(lenses([LENSES[0], LENSES[0]])).toThrow('lenses repeats lens trust-boundaries')
    expect(lenses([{ id: 'trust-boundaries', text: '' }])).toThrow('lens trust-boundaries text must be non-empty text of at most 2048 bytes')
    expect(lenses([{ id: 'trust-boundaries', text: 'é'.repeat(1025) }])).toThrow('lens trust-boundaries text must be non-empty text of at most 2048 bytes')
    expect(lenses([{ ...LENSES[0], weight: 2 }])).toThrow('lenses[0] must contain only id and text')
    const pool = (setting: unknown, promptFile: unknown = withLenses()) =>
      () => compile({ ...base, modelPools: base.modelPools.map(entry => entry.id === 'deepseek' ? { ...entry, lenses: setting } : entry) }, promptFile)
    expect(pool('no')).toThrow('model pool deepseek lenses must be true or false')
    expect(pool(false, prompts)).toThrow('model pool deepseek sets lenses: false, but the prompt file has no lenses')
    const everyPool = { ...base, modelPools: base.modelPools.map(entry => ({ ...entry, lenses: false })) }
    expect(() => compile(everyPool, withLenses())).toThrow('lenses need at least one discovery pool without lenses: false')
    const sweep = (value: unknown, extra: object = {}, promptFile: unknown = withLenses()) => () => compile({ ...base,
      modelPools: base.modelPools.map(entry => entry.id === 'deepseek' ? { ...entry, lensWaves: value, ...extra } : entry) }, promptFile)
    expect(sweep(0)).toThrow('model pool deepseek lensWaves must be a whole number from 1 to maxDiscoveryWaves')
    expect(sweep(base.maxDiscoveryWaves + 1)).toThrow('lensWaves must be a whole number')
    expect(sweep(1, { lenses: false })).toThrow('model pool deepseek sets lensWaves but takes no lenses')
    expect(sweep(1, {}, prompts)).toThrow('model pool deepseek sets lensWaves, but the prompt file has no lenses')
    expect(sweep(1)).not.toThrow()
  })

  it('validates sealed lenses when a stored release is read', () => {
    const stored = (change: (definition: ExperimentDefinition & Record<string, any>) => void) => {
      const definition = structuredClone(dealtRelease) as ExperimentDefinition & Record<string, any>
      change(definition)
      return () => validateExperiment(definition)
    }
    const firstTask = (definition: ExperimentDefinition) => discovery(definition).waves[0]!.tasks[0]! as any
    expect(stored(() => {})).not.toThrow()
    expect(() => validateExperiment({ ...plain, prompts: { ...plain.prompts, lensIntro: 'x' } })).toThrow('lensIntro requires lenses')
    expect(stored(definition => { delete definition.prompts.lensIntro })).toThrow('lenses require a non-empty lensIntro')
    expect(stored(definition => { definition.lenses = [] })).toThrow('experiment.lenses must list 1 to 16 lenses')
    expect(stored(definition => { firstTask(definition).research.lens = 'ghost' }))
      .toThrow(`research task ${firstTask(dealtRelease).id} names unknown lens ghost`)
    expect(stored(definition => { delete definition.lenses; delete definition.prompts.lensIntro }))
      .toThrow(`research task ${firstTask(dealtRelease).id} names unknown lens trust-boundaries`)
    expect(stored(definition => { firstTask(definition).research.steers = [{ pool: 'deepseek', lanes: 1 }] }))
      .toThrow('only discovery research tasks take a lens, never the steering judge')
    expect(stored(definition => { firstTask(definition).promptKind = 'synthesis' }))
      .toThrow('only discovery research tasks take a lens, never the steering judge')
    expect(stored(definition => { definition.poolPrompts = { deepseek: { lenses: { ghost: 'x' } } } }))
      .toThrow('model pool deepseek rewords unknown lens ghost')
    expect(stored(definition => { definition.poolPrompts = { deepseek: { lenses: { 'edge-values': ' ' } } } }))
      .toThrow('model pool deepseek lens edge-values text must be non-empty text of at most 2048 bytes')
  })

  describe('forks', () => {
    // Stages: preflight 0, discovery 1, synthesis 2, ...
    const afterDiscovery = { stageIndex: 2, waveIndex: 0 }
    const refusal = (pools: string) => `manifest amendment changes a sealed stage: discovery, ${pools} (its tasks or rendered instructions differ); `
      + 'invalidate its consumers first'

    it('keeps discovery when the lenses are unchanged, and lets an unfinished discovery take new lenses', () => {
      expect(() => assertAmendmentFrontier(dealtRelease, compile(base, structuredClone(withLenses())).definition, afterDiscovery)).not.toThrow()
      const reordered = compile(base, { ...prompts, lenses: [...LENSES].reverse() }).definition
      expect(() => assertAmendmentFrontier(dealtRelease, reordered, { stageIndex: 1, waveIndex: 0 })).not.toThrow()
    })

    it('refuses changed lens texts or lists for a finished discovery', () => {
      const changedText = compile(base, { ...prompts, lenses: LENSES.map((lens, index) => index === 0 ? { ...lens, text: 'Other words.' } : lens) }).definition
      for (const next of [changedText, compile(base, { ...prompts, lenses: [...LENSES].reverse() }).definition,
        compile(base, withLenses(6)).definition, plain]) {
        expect(() => assertAmendmentFrontier(dealtRelease, next, afterDiscovery)).toThrow(refusal('pools deepseek, luna'))
      }
      expect(() => assertAmendmentFrontier(plain, dealtRelease, afterDiscovery)).toThrow(refusal('pools deepseek, luna'))
      const profiled = { ...base, modelPools: base.modelPools.map(pool => pool.id === 'deepseek' ? { ...pool, promptFile: 'p.json' } : pool) }
      const reworded = compile(profiled, withLenses(), undefined, { deepseek: { lenses: [{ id: 'state-order', text: 'Pool words.' }] } }).definition
      expect(() => assertAmendmentFrontier(dealtRelease, reworded, afterDiscovery)).toThrow(refusal('pool deepseek'))
    })
  })
})
