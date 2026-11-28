import { shell } from 'electron'
import launchEditor from 'launch-editor'
import type { SourceOpener } from '../services/source-service'

/**
 * How a location reaches the file ([ADR-0027]): the developer's editor at the line, the way
 * Vite's error overlay does it. `launch-editor` honours `LAUNCH_EDITOR`, then whichever
 * known editor is running, then `VISUAL` and `EDITOR`. With none to find, or one that fails
 * to start, the file opens with the system's default handler for it instead: the right
 * file at the wrong line is still the file.
 */
export const openInEditor: SourceOpener = (file, line, column) => {
  let fellBack = false
  const fallBack = (): void => {
    if (fellBack) return
    fellBack = true
    const report = (failure: unknown): void => {
      console.error(`[breakpoint] could not open ${file}: ${String(failure)}`)
    }
    void shell.openPath(file).then((failure) => {
      if (failure) report(failure)
    }, report)
  }
  launchEditor(`${file}:${line}:${column}`, (_, message) => {
    // A terminal editor guessed from `EDITOR` has no terminal to draw in from a GUI app,
    // and exits; so does any editor command that is misconfigured.
    console.error(`[breakpoint] no editor opened ${file}${message ? `: ${message}` : ''}`)
    fallBack()
  })
}
