import { lstatSync, rmSync, unlinkSync } from 'node:fs'
import { fileURLToPath } from 'node:url'

// lib/ is exclusively generated output. Resolve it from this script instead
// of the caller's cwd so the cleanup target cannot drift outside the package.
// A symlinked lib is removed as a link: a recursive rm of a link that points
// at itself fails with ELOOP and stops the whole build before it compiles.
const libDir = fileURLToPath(new URL('../lib', import.meta.url))
let linked = false
try {
  linked = lstatSync(libDir).isSymbolicLink()
}
catch {
  // Nothing to clean.
}
if (linked) unlinkSync(libDir)
else rmSync(libDir, { recursive: true, force: true })
