#!/usr/bin/env node
/**
 * copy-notify-helper.mjs — copy shipped native notification helper sources
 * into the compiled `lib/types/ink/notify-helper/` tree.
 *
 * npm packages ship `lib/`, not `src/`, while both helpers compile on first
 * use from their shipped sources: the Windows C# helper and the macOS Swift
 * app bundle. tsc emits only `.js`, so this script copies the source files
 * byte for byte next to the compiled modules.
 *
 * Usage: node scripts/copy-notify-helper.mjs
 *        `compile` / `compile:src` run it after tsc and gen-settings-json.
 * A missing source exits non-zero with its path: silently skipping would defer
 * the failure to the first notification on an installed package.
 */
import { copyFileSync, existsSync, mkdirSync } from 'node:fs'
import { dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..')
const files = [
  ['src/ink/notify-helper/activate.cs', 'lib/types/ink/notify-helper/activate.cs'],
  ['src/ink/notify-helper/macos/main.swift', 'lib/types/ink/notify-helper/macos/main.swift'],
  ['src/ink/notify-helper/macos/Info.plist', 'lib/types/ink/notify-helper/macos/Info.plist'],
]

for (const [sourceRelative, targetRelative] of files) {
  const source = join(repoRoot, sourceRelative)
  const target = join(repoRoot, targetRelative)
  if (!existsSync(source)) {
    console.error(`[notify-helper] missing source: ${source}`)
    process.exit(1)
  }
  mkdirSync(dirname(target), { recursive: true })
  copyFileSync(source, target)
  console.log(`[notify-helper] ${target} copied`)
}
