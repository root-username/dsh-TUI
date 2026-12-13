#!/usr/bin/env node
/**
 * The single door for a package release: `pnpm release` reports, `--go`
 * publishes. The canonical rules live in `docs/releasing.en.md`; this script
 * only refuses what that page forbids and never restates a gate it can call.
 *
 *   pnpm release                          # check only, changes nothing
 *   pnpm release --bump patch             # check a version bump, still nothing
 *   pnpm release --go                     # commit the bump, push main, push the tag
 *   pnpm release --go --dry-run           # print the exact git commands
 *   pnpm release --resume                 # tag pushed, package not published
 *   pnpm release --offline <snapshot>     # tags and versions from a recorded snapshot
 *
 * Why the tag is created here rather than by hand: `.github/workflows/publish.yml`
 * fires on a `v*` tag and requires the tag to equal `package.json`, so the two
 * are compared before the tag exists instead of after a failed publication.
 *
 * Why "already published" is not a hard stop for a pushed tag: a workflow that
 * died before `npm publish` leaves exactly that state, and the workflow is
 * idempotent on a rerun — so that state resumes, while a published version
 * refuses.
 */
import { execFileSync } from 'node:child_process'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const REMOTE = 'mine'
const USAGE = 'usage: node scripts/release.mjs [--check] [--go [--dry-run]] [--resume] [--bump patch|minor|major] [--offline <snapshot.json>] [--allow-older-line] [--root <dir>]'

const options = {
  mode: 'check',
  dryRun: false,
  bump: undefined,
  offline: undefined,
  allowOlderLine: false,
  root: undefined,
}
for (let i = 2; i < process.argv.length; i += 1) {
  const arg = process.argv[i]
  if (arg === '--check') options.mode = 'check'
  else if (arg === '--go') options.mode = 'go'
  else if (arg === '--resume') options.mode = 'resume'
  else if (arg === '--dry-run') options.dryRun = true
  else if (arg === '--allow-older-line') options.allowOlderLine = true
  else if (arg === '--bump') options.bump = process.argv[++i]
  else if (arg === '--offline') options.offline = process.argv[++i]
  else if (arg === '--root') options.root = process.argv[++i]
  else if (arg === '--help' || arg === '-h') { console.log(USAGE); process.exit(0) }
  else { console.error(`release: unknown argument ${arg}\n${USAGE}`); process.exit(2) }
}
if (options.bump !== undefined && !['patch', 'minor', 'major'].includes(options.bump)) {
  console.error(`release: --bump takes patch, minor or major, not ${options.bump}`)
  process.exit(2)
}

const root = options.root ?? fileURLToPath(new URL('../', import.meta.url))
const manifestPath = join(root, 'package.json')
// The first-party feed pins this package at the version it publishes
// (verify-plugin-feed). A bump that leaves the pin behind fails the very
// publication it prepares, so the feed moves with the manifest.
const feedPath = join(root, 'tui-profile', 'feed', 'first-party.json')

function git(...args) {
  return execFileSync('git', args, { cwd: root, encoding: 'utf8' }).trim()
}
function tryGit(...args) {
  try { return git(...args) } catch { return undefined }
}
function refuse(lines) {
  for (const line of lines) console.error(line)
  process.exit(1)
}

// --- semver -----------------------------------------------------------------

const parseVersion = (value) => {
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value)
  if (match === null) return undefined
  return { major: Number(match[1]), minor: Number(match[2]), patch: Number(match[3]), prerelease: match[4] }
}
const compareVersions = (left, right) => {
  const a = parseVersion(left)
  const b = parseVersion(right)
  if (a === undefined || b === undefined) return 0
  for (const key of ['major', 'minor', 'patch']) {
    if (a[key] !== b[key]) return a[key] < b[key] ? -1 : 1
  }
  if (a.prerelease === b.prerelease) return 0
  if (a.prerelease === undefined) return 1
  if (b.prerelease === undefined) return -1
  return a.prerelease < b.prerelease ? -1 : 1
}
const bumped = (version, kind) => {
  const parsed = parseVersion(version)
  if (parsed === undefined) return version
  if (kind === 'major') return `${parsed.major + 1}.0.0`
  if (kind === 'minor') return `${parsed.major}.${parsed.minor + 1}.0`
  return `${parsed.major}.${parsed.minor}.${parsed.patch + 1}`
}

const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'))
const currentVersion = manifest.version
const targetVersion = options.bump === undefined ? currentVersion : bumped(currentVersion, options.bump)
const tag = `v${targetVersion}`

// --- probes -----------------------------------------------------------------

let remoteTags
let publishedVersions
if (options.offline === undefined) {
  const listed = tryGit('ls-remote', '--tags', REMOTE)
  if (listed === undefined) {
    refuse([`release: cannot read tags from ${REMOTE} — git ls-remote --tags ${REMOTE} failed`,
      'release: pass --offline <snapshot.json> to check against recorded data'])
  }
  remoteTags = [...new Set(listed.split('\n').map((line) => /refs\/tags\/(.+?)(?:\^\{\})?$/.exec(line)?.[1]).filter((name) => name !== undefined))]
  try {
    const output = execFileSync('npm', ['view', manifest.name, 'versions', '--json'], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] })
    const parsed = JSON.parse(output.trim())
    publishedVersions = Array.isArray(parsed) ? parsed : [parsed]
  } catch (error) {
    refuse([`release: cannot read published versions of ${manifest.name} — ${error.message.split('\n')[0]}`,
      'release: pass --offline <snapshot.json> to check against recorded data'])
  }
} else {
  const snapshot = JSON.parse(readFileSync(options.offline, 'utf8'))
  remoteTags = snapshot.remoteTags ?? []
  publishedVersions = snapshot.versions ?? []
}

const branch = tryGit('rev-parse', '--abbrev-ref', 'HEAD') ?? '(detached)'
// Porcelain starts with the two status columns, and the leading space of an
// unstaged modification is part of that format — read it untrimmed.
const rawStatus = (() => {
  try { return execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd: root, encoding: 'utf8' }) } catch { return '' }
})()
const dirty = rawStatus
  .split('\n')
  .map((line) => /^.. (.*)$/.exec(line)?.[1]?.trim())
  .filter((path) => path !== undefined && path !== '' && !path.startsWith('lib/'))
const tagOnRemote = remoteTags.includes(tag)
const versionPublished = publishedVersions.includes(targetVersion)
const highestPublished = [...publishedVersions].sort(compareVersions).at(-1)

// --- report -----------------------------------------------------------------

console.log('lanes: push (`git push mine main`) | package release (`pnpm release`) | managed runtime (`dsh-runtime-publish`)')
console.log('lane: package release (npm and the GitHub Release), see docs/releasing.en.md')
console.log(`package: ${manifest.name}`)
console.log(`version: ${targetVersion}${options.bump === undefined ? ' (unchanged; --bump moves it)' : ` (--bump ${options.bump} from ${currentVersion})`}`)
console.log(`tag: ${tag}`)
console.log(`branch: ${branch}`)
console.log(`tree: ${dirty.length === 0 ? 'clean' : `dirty — ${dirty.join(', ')}`}`)
console.log(`remote: ${REMOTE}, tag ${tagOnRemote ? 'exists' : 'absent'}`)
console.log(`npm: ${targetVersion} ${versionPublished ? 'already published' : 'not published'}${highestPublished === undefined ? '' : `, highest published ${highestPublished}`}`)

const plan = []
if (options.bump !== undefined) plan.push(`git add package.json tui-profile/feed/first-party.json && git commit -m "chore(release): bumped the version to ${targetVersion}"`)
plan.push(`git push ${REMOTE} main`)
plan.push(`git tag -a ${tag} -m ${tag} && git push ${REMOTE} ${tag}`)

// --- refusals ---------------------------------------------------------------

if (options.mode === 'resume') {
  if (!tagOnRemote) refuse([`release: refused — ${tag} is not on ${REMOTE}, so there is nothing to resume`])
  if (versionPublished) refuse([`release: refused — ${targetVersion} is already published; a published tag means the release happened`,
    'release: the way forward is a new patch version, not a rewritten tag'])
  console.log('')
  console.log(`resume: ${tag} is pushed but ${targetVersion} is not on npm — the publication died at or before npm publish`)
  console.log(`open the failed run for ${tag} (Actions -> Publish) and use "Re-run all jobs"; publish.yml skips a version npm already has`)
  console.log('workflow_dispatch only backfills Release notes and never publishes')
  process.exit(0)
}

if (parseVersion(targetVersion) === undefined) refuse([`release: refused — ${targetVersion} is not a semver version`])
if (options.mode !== 'resume' && branch !== 'main') refuse([`release: refused — on branch ${branch}; a package release is pushed from main`])
if (dirty.length > 0) refuse([`release: refused — the working tree is dirty: ${dirty.join(', ')}`, 'release: commit or discard those paths first; lib/ is generated and ignored'])
if (parseVersion(currentVersion) === undefined) refuse([`release: refused — package.json version ${currentVersion} is not semver`])

if (versionPublished) {
  refuse([`release: refused — ${targetVersion} is already published on npm`,
    '',
    `this version is on npm${tagOnRemote ? ` and ${tag} is on ${REMOTE}` : ''}: the release already happened`,
    'release: publish a new patch version instead of moving a published tag'])
}
if (tagOnRemote) {
  console.log('')
  console.log(`state: ${tag} is pushed but not published — run \`pnpm release --resume\` instead of --go`)
  process.exit(0)
}

if (highestPublished !== undefined && compareVersions(targetVersion, highestPublished) < 0 && !options.allowOlderLine) {
  refuse([`release: refused — ${targetVersion} is lower than the highest published ${highestPublished}`,
    'release: a stable build takes the default `latest` dist-tag, so publishing it moves latest backwards',
    'release: publish a higher version, or add --allow-older-line when the older line is the intent'])
}

if (options.offline === undefined) {
  try {
    execFileSync('pnpm', ['verify:manifest-deps'], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })
  } catch {
    refuse(['', 'release: refused — pnpm verify:manifest-deps failed; fix the peer range as its message says'])
  }
}

// The transcript surface has a mount-window budget that CI proves only AFTER
// the tag is pushed — a widened window therefore ships as a frozen UI (0.21.4
// shipped a rail click that laid out 4500 rows in one commit). When the range
// since the last tag touches that surface, prove the budget before the tag
// exists.
const INTERACTION_SURFACE = [
  'src/components/MessageList.tsx',
  'src/components/TimelineRail.tsx',
  'src/screens/timelineTurns.ts',
]
const lastTagged = tryGit('describe', '--tags', '--abbrev=0', 'HEAD')
if (lastTagged !== undefined) {
  const touched = (tryGit('diff', '--name-only', `${lastTagged}..HEAD`) ?? '').split('\n')
  const surfaceHits = touched.filter((path) => INTERACTION_SURFACE.includes(path))
  if (surfaceHits.length > 0) {
    for (const gate of ['verify:interaction-budget', 'verify:fold-seek-window']) {
      try {
        execFileSync('pnpm', [gate], { cwd: root, stdio: ['ignore', 'pipe', 'inherit'] })
      } catch {
        refuse([`release: refused — pnpm ${gate} failed on a release that touches the transcript surface`,
          `release: the range since ${lastTagged} changes ${surfaceHits.join(', ')}`,
          'release: a widened mount window reaches the user as a frozen transcript, not as a failing test'])
      }
    }
  }
}

// --- execution --------------------------------------------------------------

console.log('')
console.log('commands:')
for (const line of plan) console.log(`  ${line}`)
console.log('')
console.log('after the tag push: publish.yml builds, publishes to npm, and creates the GitHub Release')
console.log(`runtime lane (what the author's \`ds\` runs — independent of npm): dsh-runtime-publish proof|go, see docs/releasing.en.md`)

if (options.mode !== 'go') {
  console.log('')
  console.log('check only — nothing was changed; add --go to run the commands above')
  process.exit(0)
}
if (options.dryRun) {
  console.log('')
  console.log('--dry-run — the commands above were not run')
  process.exit(0)
}

if (options.bump !== undefined) {
  const source = readFileSync(manifestPath, 'utf8')
  writeFileSync(manifestPath, source.replace(/("version":\s*)"[^"]+"/, `$1"${targetVersion}"`))
  const feed = readFileSync(feedPath, 'utf8')
  const own = new RegExp(`("name":\\s*"${manifest.name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')}"[^}]*?"version":\\s*)"[^"]+"`, 'u')
  writeFileSync(feedPath, feed.replace(own, `$1"${targetVersion}"`))
  git('add', 'package.json', 'tui-profile/feed/first-party.json')
  git('commit', '-m', `chore(release): bumped the version to ${targetVersion}`)
}
git('push', REMOTE, 'main')
git('tag', '-a', tag, '-m', tag)
git('push', REMOTE, tag)
console.log('')
console.log(`pushed ${tag}; watch Actions -> Publish, then confirm ${targetVersion} on npm and the Release on the tag`)
