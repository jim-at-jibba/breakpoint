import { expect, test } from '@playwright/test'
import { readlinkSync, rmdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { closeApp, isRunning, launchApp, runCli, Sandbox, type LaunchedApp } from './harness'

test('disposing a sandbox reaps its detached app and spares a concurrent app', async () => {
  const owner = new Sandbox()
  const other = new Sandbox()
  let launched: LaunchedApp | undefined
  try {
    launched = await launchApp(other)
    expect((await runCli(owner, ['state', '--json'])).code).toBe(0)
    expect(isRunning(owner)).toBe(true)
    const pid = Number(readlinkSync(join(owner.userDataDir, 'SingletonLock')).split('-').pop())
    await owner.dispose()
    expect(() => process.kill(pid, 0)).toThrow(expect.objectContaining({ code: 'ESRCH' }))
    expect(await launched.app.evaluate(({ app }) => app.isReady())).toBe(true)
  } finally {
    if (launched) await closeApp(launched)
    await other.dispose()
    await owner.dispose()
  }
})

test('a startup failure reports the sandbox socket and process state', async () => {
  const sandbox = new Sandbox()
  rmdirSync(sandbox.userDataDir)
  writeFileSync(sandbox.userDataDir, '')
  try {
    const launch = launchApp(sandbox)
    await expect(launch).rejects.toThrow(`socket ${sandbox.socketPath}: absent`)
    await expect(launch).rejects.toThrow('processes:\n')
  } finally {
    await sandbox.dispose()
  }
})

test('close waits for a suspended app to be killed', async () => {
  const sandbox = new Sandbox()
  try {
    const launched = await launchApp(sandbox)
    const child = launched.app.process()
    child.kill('SIGSTOP')
    await closeApp(launched, 200)
    expect(child.signalCode).toBe('SIGKILL')
  } finally {
    await sandbox.dispose()
  }
})
