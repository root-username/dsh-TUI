/** Detached in-process read projections. Executable leaves are guarded, not serialized. */

/**
 * Rows are mutable while the channel reduces live events, but renderer-facing
 * snapshots are not. The reducer marks a row when it changes so a later read
 * can retain every untouched immutable row from the preceding revision.
 */
const dirtyRevisions = new WeakMap<object, number>()
/**
 * Projection brands distinguish inert immutable data from a graph containing
 * an executable leaf. An outer capability may reuse the former, but MUST walk
 * the latter so its own lifetime fence wraps every retained callback.
 */
const projectedValues = new WeakMap<object, boolean>()
let nextDirtyRevision = 1
/**
 * Row marks alone, counted beside the general counter: a container is marked on
 * every delta and on membership changes, so its own mark cannot tell a reader
 * whether any ROW moved. When this counter is unchanged since a snapshot, no row
 * anywhere has been touched and a transcript snapshot is provably reusable.
 */
let nextRowRevision = 1
/**
 * Structure counter: bumped only when a container's rows were rearranged. A row
 * mark says "this row's content moved"; a row that LEFT the list has no mark to
 * give, and a row that arrived at the same index may have been projected long
 * ago. Witnesses on the head and tail catch a replaced END of the list, never a
 * replaced middle, so the counter is what makes reuse provable.
 */
let nextCompositionRevision = 1

export function markChannelReadDirty(value: object): void {
  dirtyRevisions.set(value, nextDirtyRevision++)
  if (isTranscriptRow(value)) nextRowRevision += 1
}

/**
 * The container's COMPOSITION changed: rows were appended, removed, inserted,
 * reordered or replaced, which is not the same event as a row's content
 * changing in place. Kept apart from the row counter so a reader can tell
 * "nothing moved" from "the transcript was rearranged".
 */
export function markChannelCompositionChanged(container: object): void {
  markChannelReadDirty(container)
  nextCompositionRevision += 1
}

/** The composition counter's current value, for callers that cache a scan. */
export function channelCompositionRevision(): number {
  return nextCompositionRevision
}

function isTranscriptRow(value: object): boolean {
  return 'id' in value && 'kind' in value && 'text' in value
}

type CopyEntry = {
  readonly value: object
  readonly version: number
  readonly dirtyRevision: number
  /** Row-mark counter when this snapshot was taken (see `nextRowRevision`). */
  readonly rowWatermark: number
  /** Structure counter when this snapshot was taken (see
   *  `nextCompositionRevision`): a replaced middle row moves this and nothing
   *  else, so reuse stands on it rather than on the witnesses alone. */
  readonly compositionRevision: number
  /** The container's witness rows: a rewind replaces rows without marking them,
   *  and the head/tail identity catches that without visiting the middle. Rows
   *  are append-only between rewinds, so a replaced middle is the one shape the
   *  witnesses cannot see — that is the counter's job. */
  readonly head?: object
  readonly tail?: object
}

/** A row list in transcript shape: detached per row, retained by container. */
function isTranscriptArray(value: readonly unknown[]): boolean {
  const head = value[0]
  return head !== null && typeof head === 'object' && isTranscriptRow(head)
}

/** A projected child that carries an executable leaf, as the mark records it. */
function isExecutableLeaf(child: unknown): boolean {
  return child !== null && (typeof child === 'object' || typeof child === 'function')
    && projectedValues.get(child as object) === true
}

export function createChannelReadView(check: (mutation: boolean) => void) {
  let version = -1
  let copies = new WeakMap<object, CopyEntry>()
  function copy<T>(value: T, key: string | number = '', receiver?: object): T {
    if (typeof value === 'function') {
      const prior = copies.get(value)
      if (prior?.version === version) return prior.value as T
      // Settings conversions are local presentation callbacks. Every other
      // executable leaf (workspace continuations/run, etc.) is a mutation.
      const result = ((...args: unknown[]) => {
        check(key !== 'format' && key !== 'parse')
        const output = Reflect.apply(value, receiver, args)
        if (output instanceof Promise) return output.then(v => { check(false); return copy(v) })
        return copy(output)
      }) as T
      projectedValues.set(result as object, true)
      copies.set(value, { value: result as object, version, dirtyRevision: 0, rowWatermark: nextRowRevision, compositionRevision: nextCompositionRevision })
      return result
    }
    if (value === null || typeof value !== 'object') return value
    // Structural containers are detached below. Every other object is a leaf
    // with its own identity and semantics — binary buffers, Date, Error, class
    // instances, promises — and copying one key by key silently hollows it
    // out: a projected transcript image reached sharp as a plain object and
    // decoded as "Input file is missing" (rendered 无法预览). Date and RegExp
    // get a faithful detached copy; everything else is shared as-is, because
    // no copy preserves an opaque value and a hollow one is strictly worse.
    if (!Array.isArray(value) && !(value instanceof Map) && !(value instanceof Set)) {
      if (value instanceof Date) return new Date(value.getTime()) as T
      if (value instanceof RegExp) return new RegExp(value.source, value.flags) as T
      const proto = Object.getPrototypeOf(value)
      if (proto !== Object.prototype && proto !== null) return value
    }
    // An inner ChannelUi projection is safe immutable data, but an outer
    // production mount must still capture its own lifetime around nested
    // callbacks. Reuse purely structural data; walk callable graphs again.
    if (projectedValues.get(value) === false) return value
    const prior = copies.get(value)
    const dirtyRevision = dirtyRevisions.get(value) ?? 0
    // Transcript row identity is deliberately stable across unrelated channel
    // revisions. A dirty row gets a new detached copy; old snapshots remain
    // frozen and therefore cannot observe the backend mutation.
    if (prior !== undefined && isTranscriptRow(value) && prior.dirtyRevision === dirtyRevision) return prior.value as T
    // The transcript container is marked on every delta and on membership
    // changes, while the rows under it are shared with the previous snapshot
    // and mutated in place. Re-projecting all of them made one streamed chunk
    // cost a pass over the whole session. Retain the previous copies and
    // detach only the rows the reducer marked since this snapshot was taken;
    // a revision that marks the container without touching a row (activity and
    // status bumps do exactly that) returns the frozen snapshot unchanged, so a
    // renderer's identity check skips its own passes as well.
    if (
      prior !== undefined &&
      Array.isArray(value) &&
      (value.length === 0 || isTranscriptArray(value)) &&
      (prior.value as unknown[]).length === value.length
    ) {
      const previous = prior.value as unknown[]
      // No ROW was marked anywhere since this snapshot, no row left or arrived,
      // and the container still starts and ends with the same rows: nothing can
      // have moved. Witnesses alone are not enough — a replaced MIDDLE row
      // leaves the ends untouched — so the composition counter has the last
      // word, and the reducer moves it whenever the list is rearranged.
      if (
        prior.rowWatermark === nextRowRevision &&
        prior.compositionRevision === nextCompositionRevision &&
        value[0] === prior.head &&
        value[value.length - 1] === prior.tail
      ) return previous as T
      let next: unknown[] | undefined
      let executable = projectedValues.get(prior.value) === true
      for (let index = 0; index < value.length; index++) {
        const row = value[index] as object
        // A row marked after this snapshot, or an object never projected at all
        // (a replacement at the same index): both need a detached copy. Every
        // other row keeps the copy the old snapshot already holds.
        const unchanged = (dirtyRevisions.get(row) ?? 0) <= prior.dirtyRevision &&
          copies.get(row)?.value === previous[index]
        if (unchanged) continue
        next ??= previous.slice()
        const detached = copy(row, index, value)
        next[index] = detached
        if (!executable && isExecutableLeaf(detached)) executable = true
      }
      // Proving that no row moved also proves the snapshot is current: the
      // witness is refreshed so the next revision can skip the walk entirely.
      if (next === undefined) {
        copies.set(value, { ...prior, rowWatermark: nextRowRevision, compositionRevision: nextCompositionRevision, version })
        return previous as T
      }
      const frozenNext = Object.freeze(next)
      projectedValues.set(frozenNext, executable)
      copies.set(value, {
        value: frozenNext,
        version,
        dirtyRevision,
        rowWatermark: nextRowRevision,
        compositionRevision: nextCompositionRevision,
        head: value[0],
        tail: value[value.length - 1],
      })
      return frozenNext as T
    }
    if (prior !== undefined && !isTranscriptRow(value) && prior.version === version) return prior.value as T
    if (value instanceof Map) {
      const entries = new Map([...value].map(([k, v]) => [copy(k), copy(v)]))
      const view: ReadonlyMap<unknown, unknown> = Object.freeze({
        get size() { return entries.size }, has: entries.has.bind(entries), get: entries.get.bind(entries),
        entries: entries.entries.bind(entries), keys: entries.keys.bind(entries), values: entries.values.bind(entries),
        [Symbol.iterator]: entries[Symbol.iterator].bind(entries),
        forEach(callback, thisArg) { entries.forEach((v, k) => callback.call(thisArg, v, k, view)) },
      })
      const executable = [...entries].some(([key, entry]) => projectedValues.get(key) === true || projectedValues.get(entry) === true)
      projectedValues.set(view, executable)
      copies.set(value, { value: view, version, dirtyRevision, rowWatermark: nextRowRevision, compositionRevision: nextCompositionRevision })
      return view as T
    }
    if (value instanceof Set) {
      const entries = new Set([...value].map(v => copy(v)))
      const view: ReadonlySet<unknown> = Object.freeze({
        get size() { return entries.size }, has: entries.has.bind(entries),
        entries: entries.entries.bind(entries), keys: entries.keys.bind(entries), values: entries.values.bind(entries),
        [Symbol.iterator]: entries[Symbol.iterator].bind(entries),
        forEach(callback, thisArg) { entries.forEach(v => callback.call(thisArg, v, v, view)) },
      })
      const executable = [...entries].some(entry => projectedValues.get(entry) === true)
      projectedValues.set(view, executable)
      copies.set(value, { value: view, version, dirtyRevision, rowWatermark: nextRowRevision, compositionRevision: nextCompositionRevision })
      return view as T
    }
    const result = Array.isArray(value) ? [] : Object.create(null)
    copies.set(value, { value: result, version, dirtyRevision, rowWatermark: nextRowRevision, compositionRevision: nextCompositionRevision })
    // The executable mark is accumulated while the children are copied: a
    // per-frame `Object.values(result).some(...)` allocated a second array the
    // length of the transcript on every container, in the frame's hot path.
    let executable = false
    if (Array.isArray(value)) {
      // Avoid Object.entries' whole-history tuple allocation. The new frozen
      // container is required to preserve old array snapshots, while each
      // unchanged row itself is structurally shared above.
      for (let index = 0; index < value.length; index++) {
        const child = copy(value[index], index, value)
        result.push(child)
        if (!executable && isExecutableLeaf(child)) executable = true
      }
    } else {
      for (const [name, entry] of Object.entries(value)) {
        const child = copy(entry, name, value)
        result[name] = child
        if (!executable && isExecutableLeaf(child)) executable = true
      }
    }
    const frozen = Object.freeze(result)
    projectedValues.set(frozen, executable)
    copies.set(value, {
      value: frozen,
      version,
      dirtyRevision,
      rowWatermark: nextRowRevision,
      compositionRevision: nextCompositionRevision,
      head: Array.isArray(value) ? value[0] : undefined,
      tail: Array.isArray(value) ? value[value.length - 1] : undefined,
    })
    return frozen as T
  }
  return <T>(value: T, nextVersion: number): T => {
    version = nextVersion
    return copy(value)
  }
}
