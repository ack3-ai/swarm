import { readFileSync, readdirSync } from 'node:fs'
import { describe, expect, it } from 'vitest'

const directory = new URL('../../../.github/workflows/', import.meta.url)

describe('CI publication boundary', () => {
  it('does not build container images or publish the shared Worker in GitHub', () => {
    for (const name of readdirSync(directory).filter(name => /\.ya?ml$/.test(name))) {
      const workflow = readFileSync(new URL(name, directory), 'utf8')
      expect(workflow, name).not.toMatch(/docker\s+(?:build|buildx)|docker\/(?:build-push-action|bake-action)/)
      expect(workflow, name).not.toMatch(/wrangler\s+deploy|pnpm\s+deploy:(?:worker|runtime|code)/)
      expect(workflow, name).not.toContain('CLOUDFLARE_API_TOKEN')
    }
  })

  it('runs the contributor check on every pull request without credentials', () => {
    const workflow = readFileSync(new URL('ci.yml', directory), 'utf8')
    expect(workflow).toMatch(/^on:\n(?: {2}\S.*\n|\s{4}.*\n)*? {2}pull_request:/m)
    // CI runs `pnpm check` in two parallel parts. A step added to either script must be added there too.
    const scripts = (JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { scripts: Record<string, string> }).scripts
    expect(scripts.check).toBe('pnpm typecheck && pnpm test && pnpm build')
    expect(scripts.test).toBe('vitest run && pnpm test:node')
    expect(workflow).toMatch(/^ {8}part: \[1, 2\]$/m)
    expect(workflow).toMatch(/^ {6}- run: pnpm --filter @ack3\/cloudflare-experiment-engine exec vitest run --shard=\$\{\{ matrix\.part \}\}\/2$/m)
    for (const command of ['pnpm typecheck', 'pnpm --filter @ack3/cloudflare-experiment-engine test:node', 'pnpm build']) {
      expect(workflow).toContain(`      - if: matrix.part == 2\n        run: ${command}\n`)
    }
    expect(workflow).not.toMatch(/secrets\./)
  })
})
