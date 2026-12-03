import { appPids, PREEXISTING_APPS } from './harness'

/**
 * Records the apps of this checkout that were running before the suite started, so the
 * harness's leak reaping (`Sandbox.dispose`) leaves a developer's own copy alone. Workers
 * inherit the runner's environment, which is how the list reaches them.
 */
export default function globalSetup(): void {
  process.env[PREEXISTING_APPS] = appPids().join(',')
}
