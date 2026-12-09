import { spawnSync } from 'node:child_process'
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

/**
 * The pre-commit hooks the Docs give, run as written against a stand-in `breakpoint` on
 * the PATH (#135). A hook is copied, not read, so what it does to a commit is the
 * contract: a Breakpoint that is closed or open on nothing has no opinion and must never
 * block one, and a finding must.
 */
const DOCS = ['agent-guide.mdx', 'cli.md'].map((page) =>
  fileURLToPath(new URL(`../../sites/web/src/content/docs/docs/${page}`, import.meta.url))
)

/** Every fenced `sh` block that is a pre-commit hook, with the page it came from. */
function hooks(): { page: string; script: string }[] {
  return DOCS.flatMap((page) =>
    [
      ...readFileSync(page, 'utf8').matchAll(
        /```sh\n(#!\/bin\/sh\n# \.git\/hooks\/pre-commit\n[\s\S]*?)```/g
      )
    ].map((match) => ({ page, script: match[1] }))
  )
}

type Answer = { status: number; stdout?: string; stderr?: string }

let dir: string

beforeAll(() => {
  dir = mkdtempSync(join(tmpdir(), 'breakpoint-hook-'))
  const fake = join(dir, 'breakpoint')
  writeFileSync(
    fake,
    '#!/bin/sh\nprintf "%s" "$FAKE_STDOUT"\nprintf "%s" "$FAKE_STDERR" >&2\nexit "$FAKE_STATUS"\n'
  )
  chmodSync(fake, 0o755)
})

afterAll(() => rmSync(dir, { recursive: true, force: true }))

function run(
  script: string,
  answer: Answer
): { status: number | null; stdout: string; stderr: string } {
  const result = spawnSync('/bin/sh', ['-c', script], {
    encoding: 'utf8',
    env: {
      PATH: `${dir}:${process.env.PATH ?? ''}`,
      FAKE_STATUS: String(answer.status),
      FAKE_STDOUT: answer.stdout ?? '',
      FAKE_STDERR: answer.stderr ?? ''
    }
  })
  return { status: result.status, stdout: result.stdout, stderr: result.stderr }
}

describe.skipIf(process.platform === 'win32')('the documented pre-commit hooks', () => {
  it.each(DOCS)('%s: invokes check and assert-clean with the documented window', (page) => {
    const commands = hooks()
      .filter((hook) => hook.page === page)
      .map(
        ({ script }) =>
          run(`breakpoint() { printf '%s\\n' "$@"; }\n${script}`, { status: 0 }).stdout
      )
    expect(commands.sort()).toEqual(['assert-clean\n--since\n10m\n', 'check\n'])
  })

  it.each(hooks())('$page: lets a commit through when Breakpoint is closed', ({ script }) => {
    const answer = { status: 3, stderr: 'breakpoint: APP_NOT_RUNNING: Breakpoint is not running\n' }
    expect(run(script, answer).status).toBe(0)
  })

  it.each(hooks())('$page: lets a commit through when no project is open', ({ script }) => {
    const answer = { status: 1, stderr: 'breakpoint: PROJECT_NOT_OPEN: no project is open\n' }
    const result = run(script, answer)
    expect(result.status).toBe(0)
    expect(result.stderr).toContain('PROJECT_NOT_OPEN')
  })

  it.each(hooks())('$page: lets a clean run through', ({ script }) => {
    expect(run(script, { status: 0, stdout: 'No layout findings.\n' }).status).toBe(0)
  })

  it.each(hooks())('$page: blocks on a finding and shows it', ({ script }) => {
    const finding = 'page overflow  :root  Mobile 22px\n'
    const result = run(script, { status: 1, stdout: finding })
    expect(result.status).toBe(1)
    expect(result.stdout).toBe(finding)
  })

  it.each(hooks())('$page: blocks on any other error', ({ script }) => {
    const stderr =
      'breakpoint: CONFIG_UNREADABLE: cannot read /work/PROJECT_NOT_OPEN/.breakpoint.json\n'
    const result = run(script, { status: 1, stderr })
    expect(result.status).toBe(1)
    expect(result.stderr).toBe(stderr)
  })

  it.each(hooks())('$page: blocks on a usage error', ({ script }) => {
    const answer = { status: 2, stderr: 'breakpoint: INVALID_USAGE: unknown flag\n' }
    expect(run(script, answer).status).toBe(2)
  })

  it.each(hooks())('$page: does not pass a finding that names PROJECT_NOT_OPEN', ({ script }) => {
    // Page text reaches stdout, never the error line the hook reads its code from.
    const answer = { status: 1, stdout: 'element overflow  #PROJECT_NOT_OPEN  Mobile 4px\n' }
    expect(run(script, answer).status).toBe(1)
  })
})
