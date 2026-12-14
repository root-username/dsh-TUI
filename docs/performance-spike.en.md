# Performance spike: what a long session actually costs

A session that runs for hours must stay responsive: the transcript can grow to
tens of thousands of rows while every keystroke still has to paint inside the
16 ms driver budget, and opening the session again has to feel like opening a
chat, not like loading a build. This page records where that time goes, which
numbers are load-bearing, and what the fork did about it.

## The bar this spike answers to

The original brief named one acceptance: **20–30 % sustained improvement against
the best TypeScript alternative, or removal of a reproducible long-session
degradation**, with Rust allowed only where a measurement points at it.

Where the answer is stated: [Acceptance](#acceptance) at the end. It is not met
for the per-row frame term, and it is met for the resume path.

## Method: what is judged

Three rules, each bought with a wrong conclusion earlier in the work:

- **Judge the slope, never absolute milliseconds.** A frame's constant part
  follows machine load; a per-row term does not. Both gates drive the same
  reproducer at 3000 and 12000 rows and report milliseconds per 1000 rows.
- **Sample paired and take the cheapest**, not the average: a busy runner only
  ever adds time, so the cheapest sample of each size is the least polluted one.
- **Readiness is certified, never inferred from silence.** The resume probe waits
  for the injection endpoint to name the requested session, for the first-launch
  wizard to be gone, for the prompt glyph to be painted and for `/quit` to be
  accepted. A pause in the output stream is not readiness: on an isolated HOME
  the wizard paints, goes quiet, and a byte-timing probe calls that "opened".
  The probe reports two moments — `readyMs`, when the prompt paints, and
  `acceptedInputMs`, when it echoes typed input — and holds no time threshold:
  it certifies that a resume worked, not that it was fast.

## Resume: a long log costs eleven seconds

Measured under a PTY against copies of two real logs in an isolated `HOME`,
five repeats each, readiness certified as above:

| Session log | first paint | session adopted | **prompt usable** |
| --- | --- | --- | --- |
| 29.2 MB | 3528 ms | 14186 ms | **15098 ms** |
| 1.6 MB | 2771 ms | 4000 ms | **4622 ms** |

The constant part of the start is real — first paint is flat at 2.8–3.5 s — but
the transcript loads *after* the first frame, and the prompt does not become
usable until that finishes: 10.5 s more for a log 18× larger.

The drift healer sat on that path. A/B on a clone of the managed release, the
only difference being the healer build:

| Build | adopted | **prompt usable** |
| --- | --- | --- |
| pre-fix healer | 14186 ms | **15098 ms** |
| fixed healer | 7026 ms | **7855 ms** |

The fix is worth more than its own CPU: the log was read several times per
resume, so every read paid the healer again.

A second pass took the healer off the path. It still decompressed every frame of
the log to re-learn that an *unchanged* file is still clean — 565 ms on 29 MB —
and the strings it produced were garbage the projection paid for afterwards. The
verdict is monotone: a frame that was clean stays clean, so only bytes appended
since the last pass can carry a new drift row. The healer now records how many
bytes it verified and the hash that vouches for them in a `.drift-verified`
sidecar beside the log, and decodes only the tail.

| Build | adopted | **prompt usable** |
| --- | --- | --- |
| healer that re-decodes the whole log | 6670 ms | 7405 ms |
| healer that verifies only the new tail | 5233 ms | 6259 ms |

Six interleaved runs on one clone of the release, three per build: 7304 / 6394 /
6311 ms against 5243 / 5263 / 5193 ms, so the gap is not a warm-cache artefact.
The scan alone goes 565 → 0 ms (untouched bytes) or 86 ms (one appended frame),
measured by `scripts/probe-drift-heal-cost.tsx`; the rest of the end-to-end gain
is the garbage that pass used to hand to the collector before the projection ran.

## What one read of the log costs

Decomposed on the same 29.2 MB log (second run, warm page cache):

| Step | ms |
| --- | --- |
| `readFileSync` | 8 |
| split into zstd frames (50491) | 54 |
| decode all frames (81.3 MB of text) | 453 |
| split into 150435 lines | 116 |
| `JSON.parse` each line | 357 |
| **one full read** | **~1000** |

A resume used to decode that three times: once for the preset, once for the
model route, once for the session itself. The first two now share one read.

## Per-row frame work

`verify-frame-cost` at 3000 and 12000 rows, cheapest of three interleaved
samples per size:

| Tree | slope (ms per 1000 rows) | ratio |
| --- | --- | --- |
| before the read-projection fix | 0.789 | 1.83 |
| after it | 0.589 | 1.74 |
| after resuming the last-user-row scan | 0.511 (quiet host) / 1.056 (host load 19.5) | 1.49 |
| after the snapshot, window and fold passes (three paired runs) | 0.478 / 0.522 / 0.578, median of pair differences 0.52 | not judged |
| target | **0.25** | not judged |

The slope's noise band is wider than one fix's effect: the same tree measured
0.511 and then 1.056 while another workload held the machine at load average
19.5, and the estimator cannot cancel a load that differs between the two sizes.
Three paired runs after the last three fixes gave 0.478, 0.522 and 0.578, with
one pair at **−0.24** — a spread wider than any of the changes below. The proof
for such a fix is therefore the visit count, not the wall number, and the slope
gate remains the regression ceiling it can honestly be.

Four passes over the whole transcript ran on every frame, each standing in for a
recomputation that rarely moved:

| Site | Before | After | Proven by |
| --- | --- | --- | --- |
| the read projection copied and froze every row on each delta | 36006 row probes per delta | 12 probes; a revision that marks the container without touching a row returns the same frozen array | `verify-read-view-delta-cost` |
| the mount window's prefix scan | 12000 height lookups per frame | 0 while the versions and the row count stand | `verify-row-offsets` |
| the tail-side window extension walked to the last row | a full pass from the window end | a scan from the tail that stops at the first hit | `verify-row-offsets` (the shape) and the frame gate |
| `rows.some(row => row.folded)` | a second full pass | the flag rides the fingerprint pass that already visits every row | `verify-transcript-delta-cost`, the fold cases of the UI gate |

The snapshot is the one that changes behaviour, so its contract is explicit:
a container carries a **composition** counter beside the per-row marks, and the
frozen snapshot is reused only when neither moved. The head/tail witnesses that
stood in for it could not see a replaced *middle* row — a probe proved the old
fast path served the previous text for it. Rows are now rearranged in one place
(`src/channel/rows.ts`), and the gate scans the sources so a structural edit
cannot slip in without the marker.

What the frame still paid per row was **not** in that table: a streaming reply
grew the frame from 8.0 ms at 3001 rows to 15.4 ms at 12001 (0.82 ms per 1000
rows, 1.6× the scenario the gate measures), and the profile put `isTurnRow` at
0.93 ms per frame. The cause was the turn rail: it walks the whole transcript to
list its turns and previews, and its memo key carried the geometry version — a
growing row is re-measured on every chunk, so the walk ran per commit only to
recompute tops for the few turns inside the window. The list now follows the
structure (a touched turn row, the row count, the window's membership, the width
and the language) and the tops are derived per frame from the window's prefix
sums. `verify-timeline-turns` counts the walks — 12001 row visits on a rebuild,
**0** on a geometry-only frame — and fails if the key follows the heights again.
Wall, two runs per size on this host: 8.0 → **7.0** ms at 3001 rows and 15.4 →
**11.2 / 13.8** ms at 12001, so the growth term fell from about 0.82 to 0.47–0.76
per 1000 rows. Directional only: the spread between two runs of the same size is
as wide as the remaining gap, and the counter, not the clock, is the proof.

## Memory

`verify-memory-slope` samples the reproducer's peak RSS from outside:

| Rows | slope |
| --- | --- |
| 3000 → 12000 | 7678 KB per 1000 rows (baseline 9722, tolerance 50 %) |

The gate is noisy: three runs of the same tree gave 7678, 9722 and 12078, a
1.6× spread against a 50 % tolerance. It catches an order-of-magnitude leak, not
a regression of a few percent.

## Zone verdicts

| Zone | Verdict | Number | How it was measured |
| --- | --- | --- | --- |
| Drift healer | **fixed in TS** | 3547 → 503 ms, then 565 → 0–86 ms per resume (only appended bytes are decoded); resume 15.1 → 7.9 → 6.3 s | PTY probe, A/B on a release clone |
| Log read on resume | **fixed in TS** | one read of three; the ~1000 ms estimate is arithmetic on the read decomposition, not a measured end-to-end gain | `opens` counter, read decomposition |
| Per-row frame term | **in progress in TS** | five counted sites removed (row probes 36006 → 12, height lookups 12000 → 0, two passes folded into one); slope 0.789 → ~0.52, target 0.25; the streaming path still costs 0.82 ms per 1000 rows | frame gate, element-read counters, profile inside the window |
| Layout | **stays TS** | 245 ms of a 4737 ms synthetic open (5.2 %); yoga 0.2 % self in the hot frame | CPU profile inside the measurement window |
| linkify | **stays TS** | 0.3 % self on 12k unchanged rows | CPU profile |
| Row container | **stays TS** | rows are memoized already; the cost was visiting them, not rendering them | profile attribution 3.6 → 11.2 % |
| Compaction | **not measured** | a checkpoint appends one row and removes nothing, so growth looks like the session-length growth the two gates cover — read from the code, not from a K-cycle run | `src/channel/projection.ts`, compaction branch |
| Rust | **not started anywhere** | the measured remainders are TypeScript work over rows (the frame) plus the resume read; Rust keeps no entry point that a number points at | the table above |

Rust was the hypothesis this spike started from, and no zone asked for it. The
only place a language change could matter is the 1000 ms read, and that is 453 ms
of C++ zstd plus 357 ms of `JSON.parse` — a rewrite would have to replace both
native paths to win anything.

## Acceptance

- **Long-session degradation: removed, measured.** Opening the heaviest session
  in the store went from 15.1 s to 7.9 s of readiness (p50; 14.2 → 7.2 s at the
  minimum) with the healer fix alone, and the second decode of the log is gone
  on top of that. That is the brief's second branch: a reproducible
  long-session degradation, measured, fixed, and gated.
- **20–30 % against the best TS alternative: not claimed.** No rewrite was
  attempted, so there is no TS-alternative baseline to compare against; what
  exists is per-site work proven by counters (3001 → 2 row reads per frame) and a
  slope whose noise band, on a shared machine, is wider than one fix's effect.
- **The per-row frame term is not gone.** Five counted sites are fixed, the gate
  still reports `target missed`, and the streaming path — the one a user actually
  watches — costs 1.6× more per row than the scenario the gate drives. That is
  the open item.

## Rollout

The changes reach a user through the ordinary release lane; the order matters
because the resume path and the frame path fail differently:

1. **Isolated release clone.** Copy the working tree's build into a clone
   (`cp -cR`, not a symlink — swapping a build through a symlink changed more
   than the intended file and produced incomparable numbers) and resume the
   heaviest log there with `perf-resume-pty.mjs`. Gate: readiness certified,
   `logUnchanged` true for the copy.
2. **Log integrity.** Resume, stream a reply, `/quit`, reopen the same session.
   The transcript must come back complete and in order; the healer must not
   touch a clean log.
3. **Frame under load.** Stream a long answer while scrolled up, scroll during
   the stream, switch sessions (`/resume`, `/new`), and open a session with
   history. Watch for stale text, a collapsed spacer, or a rail that names the
   wrong turn.
4. **Limited use, then the normal release.** Nothing here changes the log
   format or the protocol, so the only reason to stage it is the frame path.

Roll back to the previous build if any of these appears: text that stops
updating while a reply streams, geometry that jumps or loses rows, a resume that
does not reach a prompt, or a confirmed regression on the two gates.

## What is not measured

- **Expanded history and inline re-coloring.** The reproducer holds a 120-row
  rendered window and never expands history, so neither mode is covered.
- **Growth across several compaction cycles.** The projection's behaviour is
  read from the code; no generator produces K cycles.
- **The wall-clock effect of the shared read.** The change is proven by an
  `opens` counter (2 → 1); re-measuring the wall needs the working tree's build
  copied into a release clone, because swapping the build through a symlink
  changed more than the intended file and produced incomparable numbers.
- **The combined gain of the last three commits.** Each one is proven by its own
  counter; the wall number they move together is inside the noise band of this
  machine (0.478–0.578 across three paired runs, one pair at −0.24).
- **A sustained Rust advantage.** No zone produced a number that a rewrite would
  improve; nothing was attempted, so the absence is an argument, not a trial.
- **`verify:contract`** fails against the installed host (a replica of the host
  surface drifted); it is a separate task and fails without these changes too.

## Reproducing

```sh
node scripts/verify-frame-cost.mjs          # slope, target, regression ceiling
node scripts/verify-memory-slope.mjs        # peak RSS slope
node --import tsx/esm scripts/verify-read-view-delta-cost.ts  # snapshot reuse and composition
node --import tsx/esm scripts/verify-row-offsets.ts           # window geometry, height lookups
node --import tsx/esm scripts/verify-last-user-row.ts         # frame scan cost, counted
node --import tsx/esm scripts/verify-timeline-turns.ts        # rail walk, counted; key contract
node --import tsx/esm scripts/verify-resume-composition.ts    # one read per resume
pnpm verify:drift-selfheal                  # healer: clean log untouched, drift repaired
node scripts/perf-resume-pty.mjs --reps 5   # real PTY resume, readiness certified
```

`N=3000 PROFILE=1 node --import tsx/esm scripts/repro-freeze-stream.tsx` profiles
the frame window; `.dev/dsh-perf-rust-spike/probes/grow.tsx` (not versioned)
profiles the streaming-growth path the reproducer does not exercise.

`perf-resume-pty.mjs` boots the installed profile against a copy of a session log
in an isolated `HOME`; `--session <id>` picks the log, `--runtime-root <dir>`
measures an isolated or cloned release, `--tui-lib <dir>` swaps in a working
tree's build.
