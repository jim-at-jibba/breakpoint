import {
  levelOf,
  LOG_SOURCES,
  truncateText,
  type ConsoleEntryBody,
  type ConsoleLevel,
  type ConsoleSource,
  type SourceLocation,
  type StackFrame
} from './event-log'

/**
 * Console capture: what a pane's attachment hears, turned into event log entries.
 *
 * The attachment enables `Runtime` and `Log` and nothing else ([ADR-0019]). `Runtime`
 * carries the page's console calls and its uncaught exceptions and rejections; `Log`
 * carries the browser's own messages — CORS, CSP, mixed content, failed requests,
 * deprecations — each with a `source` saying what kind it is, which is why neither
 * `Network` nor `Page` is needed.
 *
 * Pure: the pane host hands this every debugger message and appends what comes back.
 * Anything that is not console output comes back `null`. Only what stays true is kept
 * ([ADR-0021]): previews, never the handles they were made from.
 */

/**
 * The commands that turn capture on, in order. `Runtime.enable` also replays what the
 * page logged before it was sent, which is the only way a message from before the page's
 * own scripts ran is captured — so it is sent on whichever attempt attaches.
 */
export const CONSOLE_ENABLE_COMMANDS = ['Runtime.enable', 'Log.enable'] as const

/**
 * What the attachment hears when the page's document has been replaced by another, which
 * is what starts a pane's error count again ([ADR-0022]). Chromium sends it on both sides
 * of the commit, and never for a navigation that left the page where it was.
 */
export const PAGE_REPLACED = 'Runtime.executionContextsCleared'

/** What the attachment hears when one execution context goes, a frame's say. */
export const CONTEXT_DESTROYED = 'Runtime.executionContextDestroyed'

/**
 * What the attachment hears when the page handles a rejection V8 had already reported as
 * unhandled, naming it by the `exceptionId` it was thrown with. V8 decides a rejection is
 * unhandled at the end of a microtask checkpoint, so a handler added a task later is the
 * usual cause. Not an entry: the rejection happened, and the log keeps it ([ADR-0006]).
 */
export const EXCEPTION_REVOKED = 'Runtime.exceptionRevoked'

/** Frames kept of a stack: enough to find the call site, bounded whatever the page does. */
export const MAX_STACK_FRAMES = 32

/** Properties an expansion answers with, at most: the rest are said to be missing. */
export const MAX_EXPANDED_PROPERTIES = 256

/** Bytes of JSON a property's name or value is shortened to, each on its own. */
export const MAX_PROPERTY_TEXT_BYTES = 1024

/** What expanding an object asks the page that minted it: the object's own properties. */
export const EXPAND_COMMAND = 'Runtime.getProperties'

export function expandParams(objectId: string): Record<string, unknown> {
  return { objectId, ownProperties: true, generatePreview: true }
}

/**
 * The handles behind one entry's arguments, which never go in the entry ([ADR-0021]):
 * one per argument, in order, `null` where it was not an object. An exception's one
 * argument is the value it threw. `context` is the execution context that minted them,
 * where CDP says; they are valid only while it lives. A browser message's belong to no
 * context CDP names, so only the page being replaced lets go of them.
 */
export interface HeardHandles {
  context: number | null
  handles: readonly (string | null)[]
}

/** One property of an expanded object, previewed as the console prints a value in one. */
export interface ObjectProperty {
  name: string
  value: string
  /**
   * Whether the value is itself an object that can be expanded, by naming this property
   * at the end of an expansion's `path`. Never says how: the handle stays in the page.
   */
  expandable: boolean
}

/** How deep an expansion's `path` may reach: deep enough to read, bounded whatever asks. */
export const MAX_EXPANSION_DEPTH = 32

/**
 * What expanding a logged object answers. `live` is false whenever there is no object
 * behind the argument any more — its page has gone — or there never was one. `truncated`
 * says properties were left out, or a name or value was shortened.
 */
export type Expansion =
  { live: true; properties: ObjectProperty[]; truncated: boolean } | { live: false }

/** The parts of CDP's `Runtime.RemoteObject` a preview reads. */
interface RemoteObject {
  objectId?: string
  type?: string
  subtype?: string
  className?: string
  value?: unknown
  unserializableValue?: string
  description?: string
  preview?: ObjectPreview
}

interface ObjectPreview {
  type?: string
  subtype?: string
  description?: string
  overflow?: boolean
  properties?: PropertyPreview[]
  entries?: { key?: ObjectPreview; value?: ObjectPreview }[]
}

interface PropertyPreview {
  name?: string
  type?: string
  subtype?: string
  value?: string
}

interface CallFrame {
  functionName?: string
  url?: string
  lineNumber?: number
  columnNumber?: number
}

interface StackTrace {
  callFrames?: CallFrame[]
}

/**
 * One attachment's listener: `consoleEntryFor`, less whatever a world other than the
 * page's own logged into it. Electron runs its preload bootstrap in an isolated world in
 * every guest and warns from there about the app's security, which is about Breakpoint
 * and not about the page. Only a context CDP has said is not a default one is dropped;
 * one it has said nothing about is the page's.
 *
 * `Runtime.enable` announces the contexts that exist before it replays what they logged,
 * so the replay is judged by the same rule. Replayed arguments arrive without their
 * object previews — V8 does not keep them — and read as `Object`, `Array(2)`.
 */
export class ConsoleCapture {
  private readonly foreign = new Set<number>()

  hear(method: string, params: unknown): ConsoleEntryBody | null {
    if (!isRecord(params)) return null
    switch (method) {
      case 'Runtime.executionContextCreated': {
        const context = isRecord(params.context) ? params.context : {}
        const aux = isRecord(context.auxData) ? context.auxData : {}
        if (typeof context.id === 'number' && aux.isDefault === false) {
          this.foreign.add(context.id)
        }
        return null
      }
      case CONTEXT_DESTROYED:
        if (typeof params.executionContextId === 'number') {
          this.foreign.delete(params.executionContextId)
        }
        return null
      case PAGE_REPLACED:
        this.foreign.clear()
        return null
      case 'Runtime.consoleAPICalled':
        if (this.isForeign(params.executionContextId)) return null
        break
      case 'Runtime.exceptionThrown':
        if (isRecord(params.exceptionDetails)) {
          if (this.isForeign(params.exceptionDetails.executionContextId)) return null
        }
        break
    }
    return consoleEntryFor(method, params)
  }

  private isForeign(context: unknown): boolean {
    return typeof context === 'number' && this.foreign.has(context)
  }
}

export function consoleEntryFor(method: string, params: unknown): ConsoleEntryBody | null {
  if (!isRecord(params)) return null
  switch (method) {
    case 'Runtime.consoleAPICalled':
      return consoleCall(params)
    case 'Runtime.exceptionThrown':
      return isRecord(params.exceptionDetails) ? exception(params.exceptionDetails) : null
    case 'Log.entryAdded':
      return isRecord(params.entry) ? browserMessage(params.entry) : null
    default:
      return null
  }
}

/**
 * The handles behind what `consoleEntryFor` makes of the same message, or `null` when
 * none of its arguments was an object and so nothing is worth holding.
 */
export function handlesIn(method: string, params: unknown): HeardHandles | null {
  if (!isRecord(params)) return null
  let context: unknown = null
  let args: unknown[] = []
  switch (method) {
    case 'Runtime.consoleAPICalled':
      context = params.executionContextId
      args = Array.isArray(params.args) ? params.args : []
      break
    case 'Runtime.exceptionThrown':
      if (!isRecord(params.exceptionDetails)) return null
      context = params.exceptionDetails.executionContextId
      args = [params.exceptionDetails.exception]
      break
    case 'Log.entryAdded':
      args = isRecord(params.entry) && Array.isArray(params.entry.args) ? params.entry.args : []
      break
    default:
      return null
  }
  const handles = args.map(handleOf)
  if (handles.every((handle) => handle === null)) return null
  return { context: typeof context === 'number' ? context : null, handles }
}

/**
 * The id V8 gave an exception it reported, which a later `EXCEPTION_REVOKED` names, or
 * `null` for anything else. Kept beside the log, never in it ([ADR-0021]): it means
 * something only to the page that threw.
 */
export function exceptionIdIn(method: string, params: unknown): number | null {
  if (!isRecord(params)) return null
  switch (method) {
    case 'Runtime.exceptionThrown':
      return isRecord(params.exceptionDetails) ? idOf(params.exceptionDetails.exceptionId) : null
    case EXCEPTION_REVOKED:
      return idOf(params.exceptionId)
    default:
      return null
  }
}

function idOf(value: unknown): number | null {
  return typeof value === 'number' && Number.isInteger(value) ? value : null
}

/**
 * An answer to `EXPAND_COMMAND` as properties: own ones first, then the internal ones
 * V8 names in double brackets. An accessor is not invoked, so it reads `(...)` as it
 * does in DevTools. Bounded in count and in text, so one enormous object cannot make an
 * answer the socket will not carry.
 */
export function propertiesOf(result: unknown): {
  properties: ObjectProperty[]
  truncated: boolean
} {
  const answer = isRecord(result) ? result : {}
  const descriptors = [answer.result, answer.internalProperties]
    .flatMap((list) => (Array.isArray(list) ? list : []))
    .filter(isRecord)
  const properties: ObjectProperty[] = []
  const names = new Set<string>()
  let truncated = descriptors.length > MAX_EXPANDED_PROPERTIES
  for (const descriptor of descriptors.slice(0, MAX_EXPANDED_PROPERTIES)) {
    const name = typeof descriptor.name === 'string' ? descriptor.name : ''
    const value = isRecord(descriptor.value)
      ? propertyPreview(descriptor.value as RemoteObject)
      : isRecord(descriptor.get) || isRecord(descriptor.set)
        ? '(...)'
        : 'undefined'
    const label = truncateText(name, MAX_PROPERTY_TEXT_BYTES)
    const short = {
      name: label,
      value: truncateText(value, MAX_PROPERTY_TEXT_BYTES),
      expandable: label === name && !names.has(name) && valueHandle(descriptor) !== null
    }
    names.add(name)
    if (short.name !== name || short.value !== value) truncated = true
    properties.push(short)
  }
  return { properties, truncated }
}

/**
 * The handle behind one property of an answer to `EXPAND_COMMAND`, which is how an
 * expansion walks its `path` one name at a time; `null` when there is no such property
 * or its value is not an object, so there is nothing further to expand.
 */
export function propertyHandle(result: unknown, name: string): string | null {
  const answer = isRecord(result) ? result : {}
  for (const list of [answer.result, answer.internalProperties]) {
    if (!Array.isArray(list)) continue
    for (const descriptor of list) {
      if (isRecord(descriptor) && descriptor.name === name) return valueHandle(descriptor)
    }
  }
  return null
}

function valueHandle(descriptor: Record<string, unknown>): string | null {
  const value = descriptor.value
  if (!isRecord(value) || value.subtype === 'null') return null
  return handleOf(value)
}

/** Inside an object a string is quoted, which is how it is told from a word. */
function propertyPreview(object: RemoteObject): string {
  if (object.type === 'string') return `'${typeof object.value === 'string' ? object.value : ''}'`
  return preview(object)
}

/**
 * Whether what a pane heard is something wrong with its page, which is what its error
 * count counts ([ADR-0022]): anything thrown and not caught, and anything said at error
 * level, by the page or by the browser about it. A warning is not.
 */
export function isConsoleError(body: ConsoleEntryBody): boolean {
  return levelOf(body) === 'error'
}

function consoleCall(params: Record<string, unknown>): ConsoleEntryBody | null {
  if (typeof params.type !== 'string' || !Array.isArray(params.args)) return null
  const args = params.args.filter(isRecord) as RemoteObject[]
  const stack = stackOf(params.stackTrace)
  return {
    type: 'console.message',
    level: consoleLevel(params.type),
    source: 'console',
    text: formatArgs(args),
    args: args.map(preview),
    objects: objectIndices(args),
    url: null,
    location: innermost(stack),
    stack
  }
}

/**
 * V8 reports an unhandled rejection through the same event as an uncaught exception, and
 * says which it was only in the headline.
 */
function exception(details: Record<string, unknown>): ConsoleEntryBody {
  const headline = typeof details.text === 'string' ? details.text : 'Uncaught'
  const thrown = isRecord(details.exception) ? preview(details.exception as RemoteObject) : null
  const stack = stackOf(details.stackTrace)
  const alreadySaid = thrown !== null && (headline === thrown || headline.endsWith(` ${thrown}`))
  return {
    type: 'console.exception',
    rejection: headline.startsWith('Uncaught (in promise)'),
    text: thrown === null || alreadySaid ? headline : `${headline} ${thrown}`,
    error: thrown,
    objects: objectIndices([details.exception]),
    location: innermost(stack) ?? reportedLocation(details),
    stack
  }
}

function browserMessage(entry: Record<string, unknown>): ConsoleEntryBody {
  const stack = stackOf(entry.stackTrace)
  const args = Array.isArray(entry.args) ? (entry.args.filter(isRecord) as RemoteObject[]) : []
  return {
    type: 'console.message',
    level: logLevel(entry.level),
    source: logSource(entry.source),
    text: typeof entry.text === 'string' ? entry.text : '',
    args: args.map(preview),
    objects: objectIndices(args),
    url: typeof entry.url === 'string' && entry.url !== '' ? entry.url : null,
    location: innermost(stack) ?? reportedLocation(entry),
    stack
  }
}

// ---------------------------------------------------------------------------------------
// Levels and sources
// ---------------------------------------------------------------------------------------

/** By console method; everything that is not a level of its own prints as a log. */
function consoleLevel(type: string): ConsoleLevel {
  switch (type) {
    case 'debug':
    case 'info':
    case 'error':
      return type
    case 'warning':
      return 'warn'
    case 'assert':
      return 'error'
    default:
      return 'log'
  }
}

function logLevel(level: unknown): ConsoleLevel {
  switch (level) {
    case 'verbose':
      return 'debug'
    case 'warning':
      return 'warn'
    case 'error':
      return 'error'
    default:
      return 'info'
  }
}

const KNOWN_LOG_SOURCES: ReadonlySet<string> = new Set(LOG_SOURCES)

/** A source a later Chromium adds is still a browser message, so it is kept as `other`. */
function logSource(source: unknown): ConsoleSource {
  return typeof source === 'string' && KNOWN_LOG_SOURCES.has(source)
    ? (source as ConsoleSource)
    : 'other'
}

// ---------------------------------------------------------------------------------------
// Locations
// ---------------------------------------------------------------------------------------

/** CDP counts lines and columns from zero; an editor, and every entry, from one. */
function stackOf(trace: unknown): StackFrame[] {
  if (!isRecord(trace) || !Array.isArray((trace as StackTrace).callFrames)) return []
  return ((trace as StackTrace).callFrames ?? [])
    .filter(isRecord)
    .slice(0, MAX_STACK_FRAMES)
    .map((frame: CallFrame) => ({
      function: typeof frame.functionName === 'string' ? frame.functionName : '',
      url: typeof frame.url === 'string' ? frame.url : '',
      line: oneBased(frame.lineNumber),
      column: oneBased(frame.columnNumber),
      resolution: 'failed',
      path: null
    }))
}

/**
 * Where the stack says it happened: its innermost frame, less the function name. Every
 * location starts unresolved; resolution happens before the append ([ADR-0020]).
 */
function innermost(stack: readonly StackFrame[]): SourceLocation | null {
  if (!stack[0]) return null
  const { url, line, column } = stack[0]
  return { url, line, column, resolution: 'failed', path: null }
}

/** Where a message with no stack says it came from, if it says. */
function reportedLocation(fields: Record<string, unknown>): SourceLocation | null {
  if (typeof fields.url !== 'string' || fields.url === '') return null
  if (typeof fields.lineNumber !== 'number') return null
  return {
    url: fields.url,
    line: oneBased(fields.lineNumber),
    column: oneBased(fields.columnNumber),
    resolution: 'failed',
    path: null
  }
}

function oneBased(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value + 1 : 1
}

// ---------------------------------------------------------------------------------------
// Text and previews
// ---------------------------------------------------------------------------------------

/**
 * What the console prints for a call: a leading string's format specifiers filled from
 * the arguments after it, and whatever is left over after that, space-separated.
 */
function formatArgs(args: readonly RemoteObject[]): string {
  const [first, ...rest] = args
  if (!first) return ''
  if (first.type !== 'string' || typeof first.value !== 'string') {
    return args.map(preview).join(' ')
  }
  const remaining = [...rest]
  const formatted = first.value.replace(/%([sdifoOc%])/g, (specifier, letter: string) => {
    if (letter === '%') return '%'
    const arg = remaining[0]
    if (!arg) return specifier
    remaining.shift()
    switch (letter) {
      case 'c':
        return ''
      case 'd':
      case 'i':
        return typeof arg.value === 'number' ? String(Math.trunc(arg.value)) : 'NaN'
      case 'f':
        return typeof arg.value === 'number' ? String(arg.value) : 'NaN'
      default:
        return preview(arg)
    }
  })
  return [formatted, ...remaining.map(preview)].join(' ')
}

/**
 * Which of a message's arguments were objects: the ones with a handle behind them, as
 * `handlesIn` holds them, so an entry says which arguments can be expanded without ever
 * holding what expands them ([ADR-0021]).
 */
function objectIndices(args: readonly unknown[]): number[] {
  return args.flatMap((arg, index) => (handleOf(arg) === null ? [] : [index]))
}

function handleOf(arg: unknown): string | null {
  return isRecord(arg) && typeof arg.objectId === 'string' ? arg.objectId : null
}

/** One argument as the console prints it: a string bare, anything else as it reads. */
function preview(object: RemoteObject): string {
  switch (object.type) {
    case 'string':
      return typeof object.value === 'string' ? object.value : ''
    case 'undefined':
      return 'undefined'
    case 'number':
    case 'bigint':
    case 'boolean':
      return object.unserializableValue ?? object.description ?? String(object.value)
    case 'object':
      if (object.subtype === 'null') return 'null'
      if (object.subtype === 'error') return withoutStack(object.description ?? 'Error')
      if (object.preview) return objectPreview(object.preview)
      return object.description ?? object.className ?? 'Object'
    default:
      return object.description ?? String(object.type)
  }
}

/** An error's description is its `stack`; the frames are kept as frames, not as text. */
function withoutStack(description: string): string {
  const at = description.search(/\n\s+at\s/)
  return at === -1 ? description : description.slice(0, at)
}

function objectPreview(preview: ObjectPreview): string {
  const description = preview.description ?? 'Object'
  const more = preview.overflow ? ['…'] : []
  switch (preview.subtype) {
    case 'array':
    case 'typedarray': {
      const items = (preview.properties ?? []).map(propertyValue)
      return `${description} [${[...items, ...more].join(', ')}]`
    }
    case 'map':
    case 'weakmap':
    case 'set':
    case 'weakset': {
      const items = (preview.entries ?? []).map(({ key, value }) =>
        key ? `${entryValue(key)} => ${entryValue(value)}` : entryValue(value)
      )
      return `${description} {${[...items, ...more].join(', ')}}`
    }
    case undefined: {
      const items = (preview.properties ?? []).map(
        (property) => `${property.name ?? ''}: ${propertyValue(property)}`
      )
      const body = `{${[...items, ...more].join(', ')}}`
      return description === 'Object' ? body : `${description} ${body}`
    }
    default:
      return description
  }
}

function propertyValue(property: PropertyPreview): string {
  if (property.type === 'string') return `'${property.value ?? ''}'`
  if (property.type === 'object' && property.subtype === 'null') return 'null'
  return property.value ?? '…'
}

function entryValue(preview: ObjectPreview | undefined): string {
  if (!preview) return 'undefined'
  if (preview.type === 'string') return `'${preview.description ?? ''}'`
  return preview.description ?? String(preview.type)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// ---------------------------------------------------------------------------------------
// Evaluation
// ---------------------------------------------------------------------------------------

/**
 * What the REPL asks a pane's page ([PRD §11.6]): `Runtime.evaluate` in REPL mode, so
 * top-level `await` resolves and a `let` may be declared again, with the console's own
 * helpers such as `$0` and `copy` in scope, as the console a developer already uses has.
 */
export const EVALUATE_COMMAND = 'Runtime.evaluate'

/**
 * The object group an evaluation's result is minted into, released once it is read: the
 * answer is a preview, and nothing asks about the object behind it afterwards.
 */
export const EVALUATION_GROUP = 'breakpoint-repl'

export const RELEASE_GROUP_COMMAND = 'Runtime.releaseObjectGroup'

export function evaluateParams(expression: string): Record<string, unknown> {
  return {
    expression,
    replMode: true,
    awaitPromise: true,
    includeCommandLineAPI: true,
    generatePreview: true,
    userGesture: true,
    objectGroup: EVALUATION_GROUP
  }
}

/** Bytes of JSON a result's text is shortened to, so one huge string still crosses the socket. */
export const MAX_EVALUATION_TEXT_BYTES = 16 * 1024

/**
 * How one pane's evaluation ended: with a `value`, with the expression having `thrown`,
 * or `failed` when it could not be asked at all — no attachment, or no answer in time.
 */
export type EvaluationOutcome = 'value' | 'thrown' | 'failed'

/** One pane's answer, as the console prints a value: a string quoted, an object previewed. */
export interface Evaluation {
  pane: string
  outcome: EvaluationOutcome
  text: string
}

/**
 * An answer to `EVALUATE_COMMAND` as the console prints it. A thrown value reads as
 * DevTools reads it, `Uncaught` and what was thrown, and is an answer rather than a
 * failure: the expression ran, and this is what it did.
 */
export function evaluationOf(answer: unknown): { outcome: 'value' | 'thrown'; text: string } {
  const response = isRecord(answer) ? answer : {}
  if (isRecord(response.exceptionDetails)) {
    const details = response.exceptionDetails
    const thrown = isRecord(details.exception) ? preview(details.exception as RemoteObject) : null
    const text =
      thrown !== null
        ? `Uncaught ${thrown}`
        : typeof details.text === 'string'
          ? details.text
          : 'Uncaught'
    return { outcome: 'thrown', text: truncateText(text, MAX_EVALUATION_TEXT_BYTES) }
  }
  const result = isRecord(response.result) ? (response.result as RemoteObject) : {}
  return {
    outcome: 'value',
    text: truncateText(propertyPreview(result), MAX_EVALUATION_TEXT_BYTES)
  }
}
