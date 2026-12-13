# Releasing

This page owns every push and release decision in the fork. Other pages
(`AGENTS.md`, `docs/contributing.en.md`, `README.md`) state their own scope and
point here for the rest, so a rule exists in one place and cannot drift into
two.

The fork ships three different things. They share no commands and no
preconditions, and a question that does not name one of them is answered by
`pnpm release --check`, which prints the lane and the exact steps.

## Which door

| What you want | Lane | Command | Who owns it |
| --- | --- | --- | --- |
| Land a change on the fork | push | `git add <paths> && git commit … && git push mine main` | the agent, standing authorization |
| Publish a version users install from npm | package release | `pnpm release --check`, then `--go` | explicit request, executed by the agent |
| Update the TUI on the author's machine | managed runtime release | `dsh-runtime-publish proof` then `go` | explicit request, executed by the agent |

`pnpm release --check` prints all three lanes, then the one this invocation
drives and the commands it would run. Nothing else does the routing.

A package release and a runtime release are independent: publishing `0.21.2` to
npm changes nothing on a machine until that machine's runtime is switched, and
switching a runtime does not publish anything.

## Lane 1 — push to the fork

`mine` = `root-username/dsh-TUI`, writable. `origin` = `ccch1mneyyy/dsh-TUI`, read-only: fetch and
merge from it, never push to it.

- The agent commits and pushes its own verified changes without waiting to be
  asked; a rejected push is reported, never forced.
- Stage explicit paths. `git add .` and `git add -A` stay out.
- Commit format: `type(scope): description`, English past tense, no
  attribution.
- Branch and worktree rules, and the checks a change must pass before it is
  committed, are in `docs/contributing.en.md` — this page does not repeat them.
- A push to `main` is not a release. Tags, npm publication, and runtime
  switches are separate decisions with their own authorization.

## Lane 2 — package release (npm and the GitHub Release)

Only on an explicit request. The gate is `.github/workflows/publish.yml`, which
runs on a pushed `v*` tag and does the whole publication: build, focused
regressions, `npm publish` with provenance, then the GitHub Release with
generated notes.

1. Set `version` in `package.json`. It is the single source of the tag: the
   workflow refuses to match anything else, and `pnpm release --check` compares
   the two before any tag exists.
2. Optionally write `.github/release-notes/vX.Y.Z.md` and commit it before
   tagging. Entries end with `(#PR by @user)`, bare handle and number — GitHub
   renders both as links. Without the file the Release carries generated notes
   only.
3. `pnpm release --check` — prints the lane, the next tag, the state of the
   tree, whether the tag or the version already exists, and the commands `--go`
   would run. It changes nothing.
4. `pnpm release --go` — commits a bump if one was requested, pushes `main`,
   then pushes the annotated tag. Before the tag exists, a release whose range
   since the last tag touches the transcript surface (`MessageList`,
   `TimelineRail`, `screens/timelineTurns`) runs `verify:interaction-budget`
   and `verify:fold-seek-window` and refuses on failure: the render-scroll CI
   group only proves them after the tag is pushed, and a widened mount window
   reaches the user as a frozen transcript rather than as a failing test.
5. The tag push starts the workflow. Watch it, then confirm the version on the
   registry and the Release on the tag.

`--bump patch|minor|major` edits the version and commits it; a bare `--go` uses
the version already in the manifest.

### Release-line continuity

Users install the TUI through `/update`, which validates the new TUI against the dsh they are
running. Keep the previous validated dsh line listed in the
`@deepseek-ai/dsh-app-boot` peer range alongside the new line: dropping it makes the
manager reject the update for everyone still on the old line. `pnpm
verify:manifest-deps` enforces this and runs inside the publication chain, so
the release script calls that gate instead of restating the rule.

### When the tag exists

A tag whose version is already on npm means the release happened; the script
refuses and the way forward is a new patch version, not a rewritten tag.
A tag that exists but is not on npm is a release whose workflow failed at or
before `npm publish`; `pnpm release --resume` re-pushes nothing and prints the
recovery, because `publish.yml` is idempotent: it skips an already published
version, keeps generated notes behind their marker, and rebuilds missing
bundles on a rerun.

| State | Action |
| --- | --- |
| Tag exists, version published | Stop. New patch version, new tag. |
| Tag exists, version missing | Re-run the failed workflow jobs for that tag; `--resume` prints the link path. |
| Main pushed, tag push rejected | Push the tag again (`git push mine vX.Y.Z`); no bump, no second commit. |
| Wrong commit tagged | New patch version. Deleting a pushed tag needs an explicit request. |

`workflow_dispatch` with a tag only backfills the Release notes; it never
publishes to npm.

### Notes and changelog

Release notes are generated from the GitHub Release Notes API (What's Changed,
New Contributors, Full Changelog; `.github/release.yml` excludes bots). A hand-written summary in
`.github/release-notes/<tag>.md` is optional and is published above the generated
block. There is no `CHANGELOG.md` in this repository and none is added: the
tag, the Release, and the notes file are the record.

## Lane 3 — managed runtime release

Only on an explicit request, like the package release: switching `current`
changes the TUI the author actually runs, so the request is what authorizes it
and the agent performs the run.

This is a local operation on `~/.dsh/runtime`, and it lives outside this
repository; the entry point is the wrapper `~/.claude/bin/dsh-runtime-publish`.

1. Build a candidate: `node ~/.dsh/bin/dsh-runtime.mjs prepare --candidate`.
2. Run it for real: open the candidate in a headless terminal session, send a
   prompt, interrupt it, run a second turn, exit, and confirm the process ended
   with a zero status. This is the acceptance run, not a smoke check.
3. `dsh-runtime-publish proof <absolute release path> <proof.json>` records the
   external inputs of that run.
4. `dsh-runtime-publish go <absolute release path> <proof.json>` switches
   `current` under compare-and-swap on `current` and `generation`.
   `--dry-run` prints the exact publish instead.

`proof` and `go` belong to one pass: anything that changes the external inputs
in between (a hook sync, an install) invalidates the proof and `go` answers
`Runtime external input changed after verification`. Rollback is
`dsh-runtime.mjs rollback`; `status` shows `current`, `previous`, and the
generation.

Publish the package first, switch the runtime second: a runtime built from a
version that is not published cannot be reinstalled after a machine reset.

The step-by-step terminal recipe, including the headless panel and the traps,
is `~/.claude/skills/debug-kit/kit/recipes/dsh-runtime-publish-ghostty.md`.

## Refusals and their fixes

| Refusal | Fix |
| --- | --- |
| Dirty working tree | Commit or discard the listed paths; `lib/` is generated and ignored. |
| Branch is not `main` | Switch to `main` and push there; feature work lands through the fork's own commits. |
| Version already published | New patch version. |
| `version` is not semver | Fix `package.json`; the tag is derived from it and the workflow compares the two. |
| Version lower than the highest published | Publishing it would move the default `latest` dist-tag backwards; publish a higher version, or add `--allow-older-line` when the older line is the intent. |
| `verify:manifest-deps` failed | Fix the peer range as that gate's message says. |
| Proxy or network down | `--offline <snapshot.json>` runs the checks against a recorded tag and registry snapshot. |

## Keeping this page the only copy

When a push, release, or runtime rule changes, update this page and the places
that point at it: `AGENTS.md` Git safety, the cross-file checklist in
`docs/contributing.en.md`, `docs/agent/map.json` (the `release-meta` doc), the
header comment of `.github/workflows/publish.yml`, and the two fork blocks in
`README.md`.
