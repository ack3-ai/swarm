import { expect, it } from 'vitest'
import { canonicalJson } from '../src/canonical.js'
import { validateExperiment } from '../src/validation.js'
import example from '../../../docs/examples/audit.json' with { type: 'json' }
import { compileExperimentConfig } from './support/compile-config.js'

const withContainer = (container: unknown) => ({ ...example, environment: { ...example.environment, container } })

it('seals a container size only when set, filled in, so other releases keep their definition', () => {
  const plain = compileExperimentConfig(example).definition
  expect(plain.target.runtime).not.toHaveProperty('container')
  expect(canonicalJson(compileExperimentConfig(withContainer(undefined)).definition)).toBe(canonicalJson(plain))
  expect(compileExperimentConfig(withContainer({ memoryMiB: 2_048 })).definition.target.runtime.container)
    .toEqual({ vcpu: 0.5, memoryMiB: 2_048, diskMB: 6_000 })
})

it('rejects sizes outside the limits and a tampered definition', () => {
  expect(() => compileExperimentConfig(withContainer({ memoryMiB: 65_536 }))).toThrow('memoryMiB')
  expect(() => compileExperimentConfig(withContainer({ memoryMiB: 2_048, vcpu: 2 }))).toThrow('per vCPU')
  const definition = compileExperimentConfig(withContainer({ memoryMiB: 4_096 })).definition as any
  definition.target.runtime.container.vcpu = 8
  expect(() => validateExperiment(definition)).toThrow('vcpu')
})
