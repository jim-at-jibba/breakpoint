/**
 * `.breakpoint.json`: the project config a repo carries with it, so what it says is shared
 * and visible to agents (PRD J5). Read from the repo's root, per use, so an edit is the one
 * the next check sees. Pure: the main process reads the file, this decides what a valid
 * one says.
 *
 * Only what has shipped is accepted. Today that is `layout.ignore` (#111): selectors whose
 * elements, and everything in them, the layout checks skip. A key this build does not know
 * is refused rather than ignored, because a misspelt `layuot` silently doing nothing is the
 * one outcome worse than an error.
 *
 * Permission tiers are never read from here (PRD 7.7): cloning a repo must not grant an
 * agent control of the browser.
 */

export const REPO_CONFIG_FILE = '.breakpoint.json'

export interface RepoConfig {
  layout: { ignore: string[] }
}

export const EMPTY_REPO_CONFIG: RepoConfig = { layout: { ignore: [] } }

export type ParsedRepoConfig = { ok: true; config: RepoConfig } | { ok: false; message: string }

function asObject(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return undefined
  return value as Record<string, unknown>
}

/** The file's text, validated as a whole. */
export function parseRepoConfig(text: string): ParsedRepoConfig {
  let raw: unknown
  try {
    raw = JSON.parse(text)
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error)
    return { ok: false, message: `${REPO_CONFIG_FILE} is not JSON: ${message}` }
  }
  return readRepoConfig(raw)
}

export function readRepoConfig(raw: unknown): ParsedRepoConfig {
  const refuse = (message: string): ParsedRepoConfig => ({
    ok: false,
    message: `${REPO_CONFIG_FILE}: ${message}`
  })
  const top = asObject(raw)
  if (!top) return refuse('must be a JSON object')
  const unknownTop = Object.keys(top).filter((key) => key !== 'layout')
  if (unknownTop.length > 0) return refuse(`unknown key ${unknownTop.join(', ')}`)
  if (top.layout === undefined) return { ok: true, config: { layout: { ignore: [] } } }

  const layout = asObject(top.layout)
  if (!layout) return refuse('layout must be an object')
  const unknownLayout = Object.keys(layout).filter((key) => key !== 'ignore')
  if (unknownLayout.length > 0) {
    return refuse(`unknown key ${unknownLayout.map((key) => `layout.${key}`).join(', ')}`)
  }
  const { ignore = [] } = layout
  if (!Array.isArray(ignore)) return refuse('layout.ignore must be an array of CSS selectors')
  for (const [index, selector] of ignore.entries()) {
    if (typeof selector !== 'string' || selector.trim() === '') {
      return refuse(
        `layout.ignore[${index}] must be a CSS selector, not ${JSON.stringify(selector)}`
      )
    }
  }
  return { ok: true, config: { layout: { ignore: [...(ignore as string[])] } } }
}
