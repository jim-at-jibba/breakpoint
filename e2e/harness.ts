import { execFileSync, spawn, type ChildProcess } from 'node:child_process'
import { existsSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs'
import { connect } from 'node:net'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { _electron as electron, type ElectronApplication } from '@playwright/test'
import {
  encodeLine,
  LineBuffer,
  parseResponseLine,
  type RouteResponse
} from '../src/shared/protocol'
import { resolveSocketPath } from '../src/shared/paths'

export const REPO_ROOT = resolve(__dirname, '..')
export const MAIN_ENTRY = join(REPO_ROOT, 'out', 'main', 'index.js')
export const CLI_SHIM = join(REPO_ROOT, 'bin', 'breakpoint')

/**
 * A throwaway user data directory, which is a throwaway socket. Kept short: a unix
 * domain socket path cannot exceed about 104 bytes on macOS, and the repo's own path is
 * nowhere near short enough to nest one under.
 */
export class Sandbox {
  readonly userDataDir = mkdtempSync(join(tmpdir(), 'bp-'))
  readonly socketPath = resolveSocketPath({
    platform: process.platform,
    env: { BREAKPOINT_USER_DATA: this.userDataDir },
    homedir: this.userDataDir
  })

  /** Electron's launcher wants every value defined, so the inherited holes are dropped. */
  get env(): Record<string, string> {
    const inherited = Object.entries(process.env).filter(
      (entry): entry is [string, string] => entry[1] !== undefined
    )
    return {
      ...Object.fromEntries(inherited),
      BREAKPOINT_USER_DATA: this.userDataDir,
      BREAKPOINT_SOCKET: this.socketPath
    }
  }

  /**
   * An app the CLI started is
   * detached and outlives the test that started it, so `closeApp` never sees it, and a
   * launch that timed out was never handed to the test to close. Each one keeps its
   * renderers and GPU process alive and slows every launch after it, until one
   * misses its deadline (#47). They are killed here and named on stderr, so a leak
   * shows up as the cause rather than as a timeout three tests later.
   */
  async dispose(): Promise<void> {
    await reapStrays(this)
    // A just-quit app is still flushing its caches into here, so removal races it.
    rmSync(this.userDataDir, {
      recursive: true,
      force: true,
      maxRetries: 20 * PATIENCE,
      retryDelay: 100
    })
  }
}

/**
 * How much longer than a developer machine this run is allowed to take.
 *
 * Every deadline in this harness waits on an Electron launch, quit or cache flush, and a
 * GitHub runner is slower and more contended than the machine the constants were tuned on
 * — the same suite takes 8.2 minutes there against 3m43s here. Scaling them together
 * keeps local runs tight, so a real regression still surfaces as a failure rather than
 * hiding inside a deadline generous enough for the worst case.
 *
 * `playwright.config.ts` scales the per-test timeout by the same factor. It has to: a
 * scaled wait inside a test that is killed at 60s would never get to time out on its own.
 */
export const PATIENCE = process.env.CI ? 3 : 1

export interface LaunchedApp {
  app: ElectronApplication
  /** Everything the main process has written to stdout since launch. */
  output(): string
}

/**
 * `switches` are Chromium's own, passed as the app's command line. The certificate tests
 * need `--host-resolver-rules` to point a host that is not this machine at the fixture;
 * the launch argument parser skips anything starting with a dash, so they never read as
 * a repo path.
 */
export async function launchApp(
  sandbox: Sandbox,
  switches: readonly string[] = []
): Promise<LaunchedApp> {
  let app: ElectronApplication
  try {
    app = await electron.launch({
      args: [MAIN_ENTRY, `--user-data-dir=${sandbox.userDataDir}`, ...switches],
      env: sandbox.env
    })
  } catch (error) {
    throw new Error(
      `launch failed: ${error instanceof Error ? error.message : String(error)}\n` +
        `${describeSocket(sandbox)}\nprocesses:\n${describeProcesses()}`,
      { cause: error }
    )
  }
  const child = app.process()

  let output = ''
  let errors = ''
  child.stdout?.on('data', (chunk: Buffer) => {
    output += chunk.toString()
  })
  child.stderr?.on('data', (chunk: Buffer) => {
    errors += chunk.toString()
  })

  /** An app that has already exited will not open a socket however long it is given. */
  const stillRunning = (what: string): void => {
    if (child.exitCode !== null || child.signalCode !== null) {
      throw new Error(`the app exited (${describeExit(child)}) before ${what}`)
    }
  }

  try {
    await waitFor(() => {
      stillRunning('opening its socket')
      return existsSync(sandbox.socketPath)
    }, 'the app to open its socket')
    await app.firstWindow({ timeout: 20_000 * PATIENCE })
    await waitFor(() => {
      stillRunning('showing its window')
      return app.evaluate(({ BrowserWindow }) =>
        BrowserWindow.getAllWindows().some((window) => window.isVisible())
      )
    }, 'the initial window to be shown')
  } catch (error) {
    // The test never gets a handle on an app whose launch failed, so nothing else would
    // close it. The diagnosis is taken first, while the app is still there to describe.
    const diagnosis = [
      `launch failed: ${error instanceof Error ? error.message : String(error)}`,
      `app process ${child.pid ?? '(no pid)'}: ${describeExit(child)}`,
      describeSocket(sandbox),
      `stderr:\n${tail(errors)}`,
      `stdout:\n${tail(output)}`,
      `processes:\n${describeProcesses()}`
    ].join('\n')
    await kill(child)
    throw new Error(diagnosis, { cause: error })
  }
  return { app, output: () => output }
}

function describeSocket(sandbox: Sandbox): string {
  return `socket ${sandbox.socketPath}: ${existsSync(sandbox.socketPath) ? 'present' : 'absent'}`
}

function describeExit(child: ChildProcess): string {
  if (child.signalCode !== null) return `killed by ${child.signalCode}`
  if (child.exitCode !== null) return `exited with code ${child.exitCode}`
  return 'still running'
}

function tail(text: string, lines = 40): string {
  const kept = text.trimEnd().split('\n').slice(-lines).join('\n')
  return kept === '' ? '  (nothing)' : kept
}

/**
 * Whether an app launched into this sandbox by something other than Playwright — the
 * CLI, or a second launch — is still alive. Electron writes the lock holder's pid into
 * `SingletonLock` as `<host>-<pid>`, which is the only handle a test has on it.
 */
export function isRunning(sandbox: Sandbox): boolean {
  const pid = lockHolder(sandbox)
  return pid !== undefined && alive(pid)
}

function lockHolder(sandbox: Sandbox): number | undefined {
  const lock = join(sandbox.userDataDir, 'SingletonLock')
  try {
    const pid = Number(readlinkSync(lock).split('-').pop())
    return Number.isInteger(pid) && pid > 0 ? pid : undefined
  } catch {
    return undefined
  }
}

/** Resolves when the app's process is gone, whatever quit it. */
export function waitForExit(launched: LaunchedApp, timeoutMs = 15_000 * PATIENCE): Promise<void> {
  const child = launched.app.process()
  if (child.exitCode !== null || child.signalCode !== null) return Promise.resolve()

  return new Promise<void>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`the app was still running ${timeoutMs}ms after it was told to quit`)),
      timeoutMs
    )
    child.once('exit', () => {
      clearTimeout(timer)
      resolve()
    })
  })
}

/**
 * Quits through the app's own path rather than Playwright's `close`, which closes the
 * windows and waits for the process to exit — and on macOS closing the last window is
 * deliberately not a quit.
 */
export async function closeApp(launched: LaunchedApp, timeoutMs?: number): Promise<void> {
  const child = launched.app.process()
  const exited = waitForExit(launched, timeoutMs)

  // A suspended main process cannot acknowledge quit; its exit deadline still applies.
  void launched.app.evaluate(({ app }) => app.quit()).catch(() => undefined)
  // Killed, it still has to be gone before this returns: the sandbox is removed next,
  // and the next test's launch should not have to share the machine with it.
  await exited.catch(() => kill(child))
  // Deliberately no `app.close()`: the process is gone, and Playwright's close waits on
  // a protocol connection that went with it.
}

export interface CliRun {
  code: number
  stdout: string
  stderr: string
}

/**
 * Runs the repo-local shim, the same way a developer who symlinked it would. `cwd` is
 * the terminal's directory, which is what `breakpoint .` means by `.`.
 */
export function runCli(sandbox: Sandbox, args: string[], cwd: string = REPO_ROOT): Promise<CliRun> {
  return new Promise((resolve, reject) => {
    const child: ChildProcess = spawn(CLI_SHIM, args, { env: sandbox.env, cwd })
    let stdout = ''
    let stderr = ''
    child.stdout?.on('data', (chunk: Buffer) => (stdout += chunk.toString()))
    child.stderr?.on('data', (chunk: Buffer) => (stderr += chunk.toString()))
    child.once('error', reject)
    child.once('close', (code) => resolve({ code: code ?? -1, stdout, stderr }))
  })
}

/** Speaks the socket directly, for the envelope-level cases the CLI cannot express. */
export function sendRaw(socketPath: string, line: string): Promise<RouteResponse> {
  return new Promise((resolve, reject) => {
    const lines = new LineBuffer()
    const socket = connect(socketPath)
    socket.setEncoding('utf8')
    socket.on('connect', () => socket.write(line.endsWith('\n') ? line : `${line}\n`))
    socket.on('data', (chunk: string) => {
      for (const received of lines.push(chunk)) {
        const parsed = parseResponseLine(received)
        socket.destroy()
        if (parsed.ok) resolve(parsed.response)
        else reject(new Error(parsed.error.message))
        return
      }
    })
    socket.on('error', reject)
  })
}

export function requestLine(route: string, params?: unknown): string {
  return encodeLine({ id: 'test', route, params })
}

export async function waitFor(
  condition: () => boolean | Promise<boolean>,
  what: string,
  timeoutMs = 20_000 * PATIENCE
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await condition()) return
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
  throw new Error(`timed out after ${timeoutMs}ms waiting for ${what}`)
}

/**
 * Kills an app and its helpers and waits until it is gone. Both Playwright and the CLI
 * start the app as the leader of its own process group, so the group goes with it; a
 * process that is not a leader falls back to being killed alone.
 */
async function kill(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null || child.pid === undefined) return
  const exited = new Promise<void>((resolve) => child.once('exit', () => resolve()))
  signal(child.pid)
  await exited
}

function signal(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch (error) {
    if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    try {
      process.kill(pid, 'SIGKILL')
    } catch (error) {
      if (!(error instanceof Error && 'code' in error && error.code === 'ESRCH')) throw error
    }
  }
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

interface ProcessRow {
  pid: number
  command: string
}

function processes(): ProcessRow[] {
  const listing = execFileSync('ps', ['-Aww', '-o', 'pid=,command='], {
    encoding: 'utf8',
    maxBuffer: 16 * 1024 * 1024
  })
  return listing.split('\n').flatMap((line) => {
    const match = /^\s*(\d+)\s+(.*)$/.exec(line)
    return match ? [{ pid: Number(match[1]), command: match[2] }] : []
  })
}

/**
 * The main processes of this checkout's app: Playwright and the CLI both start it with
 * the built entry as its script. Helpers name their `--type` and go with their main.
 */
function appProcesses(): ProcessRow[] {
  return processes().filter(
    (row) => row.command.includes(MAIN_ENTRY) && !row.command.includes('--type=')
  )
}

/** What every app of this checkout and every Electron process is doing, for a failure report. */
function describeProcesses(): string {
  try {
    const rows = processes().filter(
      (row) => row.command.includes(MAIN_ENTRY) || /electron/i.test(row.command)
    )
    return rows.length === 0
      ? '  (none)'
      : rows.map((row) => `  ${row.pid} ${row.command.slice(0, 400)}`).join('\n')
  } catch (error) {
    return `  process listing unavailable: ${error instanceof Error ? error.message : String(error)}`
  }
}

async function reapStrays(sandbox: Sandbox): Promise<void> {
  const pid = lockHolder(sandbox)
  const marker = ` --user-data-dir=${sandbox.userDataDir} `
  const strays = appProcesses().filter(
    (row) => row.pid === pid || `${row.command} `.includes(marker)
  )
  if (strays.length === 0) return

  console.warn(
    `e2e: ${strays.length} app(s) still running after the test that owned ${sandbox.userDataDir}, killing them:\n` +
      strays.map((row) => `  ${row.pid} ${row.command.slice(0, 400)}`).join('\n')
  )
  for (const stray of strays) signal(stray.pid)
  await waitFor(
    () => strays.every((stray) => !alive(stray.pid)),
    `killed apps ${strays.map((stray) => stray.pid).join(', ')} to exit`
  )
}
