import { readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import { AGENT_GUIDE } from './agent-guide'
import { brokenExamples } from './cli-reference'
import { EXIT_CODES, LOCAL_COMMANDS, parseArgv } from './cli-surface'

const PAGE = fileURLToPath(
  new URL('../../sites/web/src/content/docs/docs/agent-guide.mdx', import.meta.url)
)

describe('the agent guide', () => {
  it('stays under 60 lines', () => {
    expect(AGENT_GUIDE.trimEnd().split('\n').length).toBeLessThan(60)
  })

  it('runs every breakpoint command it shows against the CLI as it stands', () => {
    // Every line, prose included, because a guide is read and copied as a whole.
    const fenced = ['```', ...AGENT_GUIDE.split('\n'), '```']
    expect(brokenExamples(fenced.join('\n'))).toEqual([])
  })

  it('walks the loop in order, ending on assert-clean', () => {
    const steps = ['. --wait', 'settle', 'changes --since', 'check', 'shot --all', 'assert-clean']
    const at = steps.map((step) => AGENT_GUIDE.indexOf(`breakpoint ${step}`))
    expect(at.every((index) => index >= 0)).toBe(true)
    expect([...at].sort((a, b) => a - b)).toEqual(at)
  })

  it('gives every exit code the CLI uses, 0 to 3', () => {
    for (const exit of EXIT_CODES.filter((code) => code.status === 'used')) {
      expect(AGENT_GUIDE).toMatch(new RegExp(`^${exit.code}  `, 'm'))
    }
  })

  it('is what the Docs page shows, imported rather than copied', () => {
    const page = readFileSync(PAGE, 'utf8')
    expect(page).toMatch(/import \{ AGENT_GUIDE \} from '(\.\.\/)+src\/shared\/agent-guide'/)
    expect(page).toContain('code={AGENT_GUIDE}')
  })
})

describe('breakpoint agent-guide', () => {
  it('is answered locally, with no route and so no app', () => {
    const parsed = parseArgv(['agent-guide'], '/cwd')
    expect(parsed.kind).toBe('local')
    expect(parsed.kind === 'local' && parsed.command.print({ json: false })).toBe(
      AGENT_GUIDE.trimEnd()
    )
  })

  it('prints the same text as one JSON object with --json', () => {
    const command = LOCAL_COMMANDS.find((candidate) => candidate.name === 'agent-guide')
    expect(JSON.parse(command?.print({ json: true }) ?? '')).toEqual({ guide: AGENT_GUIDE })
  })

  it.each([
    [['agent-guide', 'now'], 'unexpected argument now'],
    [['agent-guide', '--since', '5'], '--since is not a flag of agent-guide'],
    [['agent-guide', '--wait'], '--wait is not a flag of agent-guide']
  ])('refuses %j', (argv, message) => {
    expect(parseArgv(argv, '/cwd')).toMatchObject({ kind: 'error', message })
  })
})
