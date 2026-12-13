import useApp from './use-app.js'
import instances from '../instances.js'
import type Ink from '../ink.js'

/**
 * The renderer that owns this component's output stream.
 *
 * A process can hold more than one root (a harness, an embedder, a second
 * `render()` on another stream), so a lookup by `process.stdout` hands a
 * component the wrong renderer or none at all. Reading the stream from the app
 * keeps every caller on the root it actually renders to.
 *
 * @returns the Ink instance registered for this app's stdout, or undefined
 *   when the component renders outside an App (default context).
 */
export function useLiveInk(): Ink | undefined {
  const { stdout } = useApp()
  return instances.get(stdout as NodeJS.WriteStream)
}
