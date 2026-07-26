# Flight Rules v2 — synthesis of eight analysis runs

**Date:** 2026-07-25 · **Subject:** flight-rules @ `98bcd51` (2.2.1), mission-control's
installed payload (`.flight-rules/` @ 2.2.0)

## Scope and method

Eight runs are in scope — `032d`, `0d90`, `170e`, `274f`, `46a6`, `47a1`, `60d7`, `a8a8` —
the set stamped into `~/Projects/fr-analysis/artifacts/`. Four other worktrees exist
(`7be5`, `a1e2`, `e6e2`, `f4cb`); they are leftovers from a first batch that failed
(`logs/failed-1/`) and are excluded, so convergence counts are out of 8. No identity
metadata was consulted.

I read all sixteen recommendation documents plus the eight run-notes, merged the
recommendations, then verified every load-bearing claim behind the top ~25 items directly
against `~/Projects/flight-rules` and `~/Projects/mission-control` (read-only; nothing
changed in either repo). Where a run's framing turned out to be wrong or overstated, it is
flagged inline and in **Discarded**.

**Citation shorthand.** `[032d d3 §1]` = run 032d, `03-architecture-recommendations.html`,
its section 1. `d4` = `04-feature-usability-recommendations.html`. Full paths are
`~/Projects/fr-worktrees/analysis-<id>/analysis/<id>/<doc>.html`.

**Verified** below means I confirmed it myself in the source this session, not that a run
reported it.

---

# Prioritized plan

## Tier 0 — do now. Reproduced defects, hours each.

Everything in this tier is a confirmed correctness bug with a small, contained fix. Items
0.1–0.3 share one file (`convex/report.ts`) and should ship as one PR with one regression
test; 0.4–0.5 share `payload/scripts/`; 0.6–0.8 are output/ergonomics riders.

---

### 0.1 — `report.ingest` must never create flights, and must match all open states

**Convergence: 7/8** (all but `47a1`) · **Effort: S** (~20 lines + a test) · **Verdict: DO — first**

**What.** `convex/report.ts:80-82` finds "the flight for this slug" by matching only
`enroute | holding`, and when it finds none it *inserts a brand-new `enroute` row plus a
synthetic `takeoff` event* (`report.ts:92-108`). Two distinct failures fall out:

- **Diverted flights fork.** `convex/flights.ts:16` defines `OPEN_STATUSES = ["enroute",
  "holding", "diverted"]` and `convex/schema.ts:4-6` says the same in a comment — but the
  ingest predicate is a third, drifted copy that omits `diverted`. So a diverted flight
  whose worktree is still on disk gets a second, simultaneously-open row.
- **Closed flights resurrect.** `landed`/`scrubbed` also miss the predicate, so a report
  run while a closed flight's worktree survives invents a new flight for it.

**Why it matters.** Both windows are opened by the system's own documented procedures.
`docs/lifecycle-contract.md:116-117` tells reconcilers to divert *before* teardown on fuel
expiry, and mission-control's `scripts/bug-watch.sh` does exactly that. And the 2.2.0 happy
path — hold, observer lands it, env stays up for review — *guarantees* a closed flight with
a live worktree. Meanwhile every driver lifecycle command ends with a project-wide
`report.mjs` (`wt/lib.sh:215`), so any *other* flight's `up` or `down` re-arms it.

Downstream, `openBySlug` (`flights.ts:40-47`) resolves a slug by `.find()` over index order,
so with two open rows every subsequent verb acts on an arbitrary one.

**Strongest evidence.** `[032d d3 §1]` found it in *production data*, not a sandbox — two
`landed` rows for `auto-fix-bugs` in the live registry, one created 2026-07-24 01:44:30 with
a `closedAt` of 01:39:51, i.e. a row created five minutes after the flight landed and
carrying a close time that precedes its own creation. The activity feed shows the matching
duplicate `LANDING` pair and a phantom `TAKEOFF`.
`[46a6 d3 §1]`, `[a8a8 d3 §R1]`, `[274f d3 §A1]` and `[60d7 d3 §R1]` each reproduced it
end-to-end in isolated sandboxes, by two different routes. `[274f d3 §A1]` adds the sharpest
consequence: `flight.mjs status` — the exact input the contract tells reconcilers to trust —
returns the ghost, because `statusBySlug` returns the *latest by `createdAt`* and the ghost
is newer. A reconciler obeying its fail-safe rule will therefore keep a landed flight's
environment alive indefinitely.

**Verified.** Predicate, insert branch, `OPEN_STATUSES` triplication, and `latestBySlug`
semantics all confirmed in source.

**The change** (synthesis of `[032d d3 §1]`, `[46a6 d3 §1]`, `[0d90 d3 §1]`):

1. Export `OPEN_STATUSES` / `AIRBORNE_STATUSES` once from `convex/schema.ts`; import in
   `flights.ts`, `report.ts`, `src/lib/board.tsx`. Three literal copies, one of which
   drifted, *is* the bug.
2. Match any open row. On a `diverted` match, patch the report and identifiers only —
   never the status. An observation must not un-park anything.
3. Delete the insert branch. A snapshot for a slug with *any* history is never a new
   flight.
4. Preserve the visibility that insert was providing, without fabricating rows: add an
   `unregistered: string[]` field to the ingest payload and store it on the `towers` row
   (already `replace`d wholesale every report, so no new lifecycle), rendered as a small
   "N worktrees aren't registered flights" strip. `[032d d3 §1]` — this is the cheapest
   of the four proposals for keeping discovery.
5. Add a single-open-row-per-`(projectId, slug)` assertion in the write helpers so a
   future regression is loud rather than silent.

**Trade-offs.** You lose auto-adoption of hand-made worktrees. That is real — it is how a
pre-cutover env appears on the board at all — which is why (4) replaces rather than
deletes it. `[a8a8 d3 §R1]` would instead keep insert behind an `allowAdopt: true` flag;
that is also fine but is more surface for a migration-only concern. Existing duplicate rows
need a one-off cleanup (there is precedent in `convex/migrations.ts`); `[032d]` suggests
deleting rows where `closedAt < createdAt`, which is a precise signature.

---

### 0.2 — PR rows: `replace`, not `patch`

**Convergence: 1/8** (`46a6` only) · **Effort: S** (one word + `projectId` spread) · **Verdict: DO**

**What.** `convex/report.ts:121` does `ctx.db.patch(existing._id, pr)`. Optional fields
GitHub no longer reports arrive as *absent keys* (`JSON.stringify` drops `undefined`), and
`patch` cannot clear an absent key. So `reviewDecision` and `checksState` are write-once and
never clearable. Sending explicit `null` is worse — it fails validation and rejects the
whole snapshot, tower and all.

**Why it matters.** The most likely trigger isn't a dismissed review, it's routine:
`reduceChecks` returns `undefined` whenever the rollup is empty (`report.mjs:178-180`),
which is normal in the window right after a new head commit. `src/routes/p.$name.tsx:989`
takes priority over `:991`, so a flight that is genuinely green keeps reading "go-around
required" indefinitely. The same defect keeps a stale `mergedAt` on a reopened PR, which
then suppresses the `pr-merged` event when it merges for real — a merge missing from the
feed entirely.

**Strongest evidence.** `[46a6 d3 §3c]` reproduced it: posted a PR with
`reviewDecision: "CHANGES_REQUESTED"` and `checksState: "failing"`, re-posted with both keys
omitted, and both stale values survived while `updatedAt` advanced — proving the patch
landed and simply could not clear them.

**Verified.** Confirmed structurally. The tower path already does the right thing
(`report.ts:68` uses `replace`); the PR path is the inconsistency. Fix is
`ctx.db.replace(existing._id, { projectId, ...pr })`.

**Why it ranks this high on 1/8 convergence.** It is one word, it produces a board that
actively lies about the one thing the board exists to report, and no other run looked at
optional-field clearing. Convergence measures attention, not truth.

---

### 0.3 — The reporter must not clear identity fields it can't observe

**Convergence: 2/8** (`170e`, `a8a8`) · **Effort: S** (a 4-line helper) · **Verdict: DO**

**What.** `convex/report.ts:84-90` patches `port` and `deploymentName` unconditionally from
the snapshot. Convex treats an explicit `undefined` in a patch as *remove the field*. The
reporter derives `deploymentName` from the consumer's `report.deploymentVar` mapping, which
is optional **by design** — `docs/phase-2.5-driver.md:35-38` says naming a backend env var
would name a provider in a public repo, so there is deliberately no default.

**Why it matters.** The driver records the hook-reported deployment at takeoff and then runs
the reporter *itself* seconds later (`wt/lib.sh:215`). For any consumer that provisions a
deployment but doesn't echo its name into the worktree's env, the value is erased within
seconds of being set — which makes the whole `$FR_CLAIM_DIR/meta/deployment` channel, and
the second `takeoff` call that exists solely to consume it, dead weight. The symptom on the
board is a missing link that reads as "this project just doesn't have deployments."

**Strongest evidence.** `[170e d3 §R1]` reproduced the split view directly: `wt.sh status`
showed `deployment=probe-170e-dep-…` from the hook while `board.get` returned
`deploymentName: null` for the same flight. `[a8a8 d3 §R4]` reproduced the same clear and
contributes the better framing — a field-ownership table:

| Field | Owner | Reporter may |
|---|---|---|
| `slug`, `createdAt`, `status`, hold/divert fields | lifecycle verbs | never touch |
| `port`, `deploymentName` | driver + hooks (declared) | fill when absent; never clear |
| `branch`, `worktreePath` | driver, git authoritative | overwrite freely |
| `report` | reporter | own entirely |

**Verified.** Confirmed. Note this is *latent at mission-control only* — its
`flightrules.config.json` sets `report.deploymentVar: "CONVEX_DEPLOYMENT"` and its worktrees
carry it, so the reporter re-derives the same value each time. Both runs said so; neither
overstated it.

**The change.** Build the ingest patch by omitting keys whose incoming value is `undefined`
(`patchDefined()`). `[a8a8]` additionally suggests emitting a conflict event when an incoming
identifier *differs* from a stored one — worth doing, cheap, makes disagreement visible.

---

### 0.4 — `--confirm <slug>` for destructive verbs, and guard `prune`

**Convergence: 7/8 for the escape hatch** (all but `47a1`), **3/8 for the `prune` guard**
(`032d`, `274f`, `46a6`) · **Effort: S** (~30 lines + tests) · **Verdict: DO — ship both halves together**

**What.** Two guards compose into a dead end, while a third path is wide open:

```
wt.sh down <slug>                 → "N uncommitted changes — commit first, or --force"
wt.sh down <slug> --force         → "--force on a dirty tree requires an interactive run"
wt.sh prune <slug>                → deletes the present, dirty worktree. No check. No prompt. Exit 0.
```

Interactivity is inferred from `[[ -t 0 ]]` (`wt/lib.sh:48-50`), and an agent session never
has a tty. Flights are dirty *by construction* — a provisioning hook writing `.env.local` is
the documented convention and what `report.portVar` requires. So for the system's primary
user, the guarded paths are unreachable and the unguarded one is the only one that works.
That is precisely backwards.

**Why it matters.** `[a8a8 d4 §F4]` closes the loop on real installed code: mission-control's
watcher calls `bug-env.sh down "$slug" --force` from a headless loop, with a comment
explaining that "`--force` is required because crashed runs leave dirty trees by design"
(`scripts/bug-watch.sh:389`, guard at `wt.sh:141`). That sweep can never complete for exactly
the environments it was written to clean up; it logs "down FAILED — will retry next cycle"
forever. This is also a hard prerequisite for the reconciler (1.3).

**Strongest evidence.** `[032d d4 §1]` ran the whole matrix and found the asymmetry runs the
other way too: `down --delete-branch` force-deletes a branch holding committed,
never-pushed work without a word. `[274f d4 §U3]` reproduced the `prune` destruction on a
live dirty worktree and adds that it is reachable *by reflex* — answering `y` to the
stale-claim prompt at the end of an interactive `wt.sh status` calls `prune` for you.
`[a8a8 d4 §F4]` notes the existing guard is a speed bump anyway:
`FR_NONINTERACTIVE=0 wt.sh down x --force <<< "x"` satisfies the `read`.

**Verified.** All four behaviours confirmed in `wt.sh:130-220`. `prune` has no dirty check
and calls `fr_worktree_remove` unconditionally.

**The change.**

- `--confirm <slug>` on `down --force` and `reap`, plus `status --prune-stale`. The token
  must be the slug, never a bare `--yes`: a loop that has to name the slug cannot destroy the
  wrong flight. Keep the tty prompt for humans.
- `prune` refuses when the worktree is present, pointing at `down`; `--force` routes it
  through the same dirty check.
- `[274f d4 §U3]` adds a good rider: `wt/lib.sh:295-298` escalates to `rm -rf "$wt"` on a path
  read out of `claim.json` with no assertion that it lives under `worktreesRoot`. Three-line
  containment check; it is the one place the system deletes outside git's protection.
- `[a8a8]`'s `dirtyIgnore: [".env.local"]` config key is the better long-term fix (it makes
  `--force` rare again) but is optional and adds config surface. Do it second.

**Sequencing constraint.** Guarding `prune` removes today's (undocumented, dangerous) escape
hatch. Ship it in the same PR as `--confirm`, never before.

**Verdict on the spelling.** Five runs proposed five spellings (`--confirm <slug>`,
`FR_FORCE_CONFIRM=`, `--force-slug`, `--i-know-this-discards=`, `--discard-dirty`). Take
`--confirm <slug>` — a flag, not an env var, so it lands in the transcript and the log as an
audit trail; slug-valued, so the blast radius is one flight. See **Conflicts §C4**.

---

### 0.5 — `realpath` at every path boundary, and make "0 flights" loud

**Convergence: 6/8** (all but `032d`, `60d7`; `60d7` covers the adjacent relative-path case) ·
**Effort: S** (~2 hours) · **Verdict: DO**

**What.** `payload/scripts/report.mjs:230-234` decides which worktrees are flights by a
lexical prefix match:

```js
const flightWorktrees = worktrees.filter(
  (w) => w.path !== repoPath && (w.path + sep).startsWith(resolve(worktreeRoot) + sep),
);
```

`resolve()` normalizes but does not follow symlinks; `git worktree list --porcelain` prints
git's *physical* paths. When they disagree the filter matches nothing, the reporter posts a
snapshot with an empty `flights` array, prints a healthy summary, and exits 0.

**Why it matters.** This is total, silent loss of flight observation for any consumer whose
worktree root crosses a symlink — macOS `/tmp`, a network home, a `~/Code` convenience link,
a Linux bind mount. The flight has a registry row (from takeoff), and simply never receives
a report; the board ages it into `stale` with no hint why. In a product whose entire promise
is trustworthy visibility, "confidently wrong with no error" is the worst available failure
mode.

**Strongest evidence.** Four runs hit it live in their sandboxes and lost real time to it —
`[47a1 d3 §R1]`, `[170e d3 §R2]`, `[274f d3 §A3]`, `[46a6 d3 §1c]`, `[a8a8 d3 §R5]`. The
strongest single line is `[47a1]`'s and `[170e]`'s shared observation that **this repo has
already been burned by exactly this**: `docs/proposals/fix-registry-close-self-deletion.md`
records that the first fix for registry-close self-deletion "broke — on macOS's symlinked
tmpdirs," and the lesson was applied in `wt/lib.sh` but not in the reporter.

**Verified.** Confirmed at `report.mjs:230-234`; `scripts/seed.mjs:63-64` likewise stores
`resolve()`d, not `realpath`ed, paths.

**The change.** `realpathSync` both sides in `report.mjs` (with a fallback for
not-yet-existing roots); canonicalize in `seed.mjs` at upsert and warn when the stored form
differs from the input; resolve `FR_WT_ROOT`/`FR_MAIN_PATH` through `pwd -P` in `fr_init`.
**And the part that matters most:** when worktrees exist but none survive the filter, print
one line naming both spellings. `[170e]` puts it exactly right — that single line converts a
twenty-minute investigation into a ten-second fix.

**Riders, same file, same afternoon.** `[274f d3 §A3]` found the sibling class in the driver:
`wt/lib.sh:33` parses `git worktree list --porcelain` with `awk '{print $2}'`, which
truncates any checkout path containing a space, corrupting every subsequent
`git -C "$FR_MAIN_PATH"` and every hook's `FR_MAIN_PATH`. The reporter parses the same
format correctly with `line.slice("worktree ".length)`. Verified. Use the slice.
`[60d7 d4 §U2]`'s companion: canonicalize (or reject) a *relative* `worktreesRoot` at
`fr_init` and store only absolute paths in claims — a relative root poisons the claim
permanently, and fixing the config doesn't heal it.

---

### 0.6 — Board URL from config

**Convergence: 6/8** · **Effort: S** (minutes) · **Verdict: DO**

`payload/scripts/lib/config.mjs:90` is `export const BOARD_URL = "http://localhost:3999"`,
and it is the payload's single most-printed line — every `flight.mjs` and `report.mjs`
success message ends with it (`flight.mjs:130`, `report.mjs:313`). Every run that served its
own board on a different port watched every one of ~15 success lines print a dead link;
`[170e d4 §U6]` and `[a8a8 d4 §F6]` both call it out as the cheapest item in either document.
`[274f d4 §U7]` adds that the port is also pinned in a way that resists the obvious override:
`npx vite dev --port N` fails with a misleading "Port 3999 is already in use" because
`vite.config.ts:11-14` reads `process.env.PORT`; the working incantation `PORT=N pnpm dev`
is documented nowhere.

Resolve it like everything else: `FLIGHT_RULES_BOARD_URL` → `boardUrl` in
`.flight-rules/config.json` → current default. Have the installer write it. Verified;
no trade-offs.

---

### 0.7 — An HTTP error contract; stop printing Convex stack traces

**Convergence: 7/8** · **Effort: S** (half a day) · **Verdict: DO**

`convex/http.ts:38-43` collapses every mutation failure into a 400 carrying `err.message`,
which Convex has already decorated. Every ordinary refusal reaches the operator as:

```
POST /flights/hold: 400 Uncaught Error: Flight "x" is diverted -- takeoff to un-park it first
    at handler (../convex/flights.ts:138:8)
```

The guidance inside is genuinely excellent — `[0d90 d4]` and `[170e d4 §U2]` both single it
out as the bar the rest of the system should meet — and it arrives wrapped in an HTTP verb, a
status code, the word "Uncaught," and a file:line from a machine the user has never seen.

`[60d7 d3 §R6]` supplies the structural argument that lifts this above cosmetics: the
lifecycle contract obliges the consumer reconciler to *fail safe* — "a transport error or a
null means skip, never tear down" (`lifecycle-contract.md:117-120`) — and a client cannot
implement that rule when "unknown project," a state conflict, a validator failure and an
internal error all share one status code.

**Verified.** Confirmed. Also confirmed: `GET /projects` (`http.ts:115-127`) has no
try/catch at all, and returns the project row wholesale — absolute local filesystem paths
included — to any bearer holder.

**The change.** Give `mutationRoute` an error mapper: 401 auth, 404 unknown
project/flight, 409 state conflict, 422 validation, 500 otherwise, with a structured body
`{ code, message, retryable }` and never a stack frame. Add the missing try/catch to
`GET /projects` and trim its response to the fields the reporter needs. Client side, strip
the wrapper in `registryClient` and keep the raw text behind `FLIGHT_RULES_DEBUG=1`.

**Rider** (`[032d d4 §5]`, 1/8): `flight.mjs`'s parser accepts and silently discards unknown
flags — `--fuel 8` instead of `--fuel-hours 8` succeeds and does nothing. For a CLI whose
primary caller is an agent generating flags from a skill description, silent acceptance is
the worst possible behaviour. Verified. Build a per-verb allow-list from the tables already
in the file. ~15 lines.

---

### 0.8 — One loud line when a flight didn't reach the board

**Convergence: 4/8** (`032d`, `274f`, `46a6`, `60d7`) · **Effort: S** (an hour) · **Verdict: DO**

Four runs independently hit the same first-run experience, and it is the single most-quoted
transcript in the whole corpus. From `[46a6 d4 §2]`:

```
[wt] claimed slot 1 (port 4701) for probe-46a6-alpha
Missing registry config: set FLIGHT_RULES_SITE_URL and FLIGHT_RULES_SECRET …
[wt] WARN: registry: flight.mjs failed (continuing)
[wt] hook: post-create
Missing registry config: …
[wt] WARN: registry: flight.mjs failed (continuing)
[wt] hook: pre-ready
Missing registry config: …
[wt] WARN: registry: report.mjs failed (continuing)
[wt] READY: slug=probe-46a6-alpha slot=1 port=4701 path=…      # exit 0
```

The environment genuinely was ready. The flight did not exist anywhere. "Registry failures
warn and never block environment work" is correct policy (`wt.sh:20-21`); the implementation
lets the single most important outcome pass unremarked — three identical warnings scroll past
between hook output, the last line says READY, and the exit code says success.

`[46a6]` and `[274f d4 §U1]` add that the diagnostic is also *wrong*: it advises setting
`siteUrl` in `.flight-rules/config.json`, which the installer had already written correctly.
`registryClient` (`config.mjs:63-71`) knows which of the two values it resolved and lists
both anyway. Verified.

**The change.** Have `fr_registry` count failures; have `up`/`down` print one closing line
after READY:

```
[wt] WARN: this flight is NOT on the board — 3 registry calls failed.
     Missing FLIGHT_RULES_SECRET in <consumer>/.env.local
     Fix it and re-run: wt.sh up <slug>   (resumes, records retroactively)
```

Make `registryClient` name only what is actually missing and confirm what resolved. Say the
retry is safe — `[46a6]` verified re-running `up` records the takeoff retroactively, and
nothing tells you that. Keep exit 0 by default; put a non-zero variant behind
`--require-registry` for pipelines.

This is also the cheap 80% of `[a8a8]`'s durable-write outbox — see **Discarded/Consider**.

---

### 0.9 — Add `by_project_status` and use it on the write path

**Convergence: 8/8 for the umbrella item; this is its cheap half** · **Effort: S** (3 lines
of schema + 2 call sites) · **Verdict: DO now; defer the query split**

Every run wants `board.get` bounded. The part worth doing *today* is the part `[46a6 d3 §3b]`
isolated and nobody else framed as urgent: there is no `by_project_status` index, so both the
PR observer (`report.ts:152-157`) and `holdingList` (`flights.ts:306-311`) `.collect()` every
flight row in the project and filter in JavaScript. For the observer this happens **inside a
write transaction**, which makes the read set every flight ever recorded for that project —
the maximum possible OCC conflict surface, growing forever since no row is ever deleted.

Add the index; use it in both places. The board-side query work is real but is Tier 2 (see
2.2) — the growth curve there is slower than several runs claimed. See **Conflicts §C6**.

---

## Tier 1 — the next two weeks. Structural, 0.5–2 days each.

---

### 1.1 — Rewrite the five skills against the shipped lifecycle

**Convergence: 8/8 — unanimous, and named top pick by five runs** · **Effort: S–M** (a day
of writing, no code) · **Verdict: DO**

**What.** `grep -rniE 'holding|divert|resume|enroute|wt\.sh' payload/skills/` returns
**zero matches**. I ran it. The agent-facing surface — the only Flight Rules documentation an
agent reliably reads — describes a system that stopped existing at 2.5, two releases ago.

Specifically:

- `flight.takeoff/SKILL.md:19-21`: *"Create the worktree and environment with this project's
  own tooling. Flight Rules does not own this step."* It does. `wt.sh up` sits in the same
  directory as the script the next step tells you to run, and already performs steps 3 and 4
  itself. `[46a6 d4 §1]` names the sharpest consequence: an agent following this literally
  hand-rolls a `git worktree add`, skipping the atomic slot claim and the port lease
  (`wt/lib.sh:76-94`) — in a tool whose entire reason for existing is stopping parallel work
  from colliding on a port.
- `flight.land/SKILL.md:3` still describes landing as "tear down the worktree/environment and
  close out the registry row" — the exact model 2.2.0 removed, and a direct contradiction of
  the contract's own first principle, *"teardown never decides a flight's fate."*
- **Three of six verbs and both queries have no skill at all.** `hold`, `resume` and `divert`
  — which is to say the entire holding/diverting lifecycle, the headline feature of the
  current version. `[60d7 d4 §U3]` puts it best: *an agent cannot reach the `holding` state
  from the skill layer*, and `holding` is the state the whole 2.2.0 design pivots on.
- `atc/SKILL.md:32-33` still lists ATC's duties as "take off, land, and scrub" — no hold
  accounting, no fuel, no reconciler duty, though the contract assigns exactly those.

**Why it matters beyond documentation.** For an agent-operated system, skill text *is*
behavior. And the drift propagates outward and becomes load-bearing:

- Verified: mission-control's `docs/flights.md` still documents pre-2.2.0 teardown
  semantics — "`down` closes the flight as **landed** when the slug's PR is merged, else
  **scrubbed**" — wrong since 2.2.0, when `down` began recording a divert and stopped
  querying `gh` at all. Two of three documented outcomes are wrong.
- Verified: mission-control's root `CLAUDE.md:4` and `AGENTS.md:4` both point every session at
  `.flight-rules/AGENTS.md` as the authority on doc doctrine — and that file is the **v1** one,
  stamped `flight_rules_version: 0.15.3`. `[46a6 d3 §5]` and `[274f d3 §A7]` both caught this;
  agents in the flagship consumer are reading v1's rules today.
- `[274f d4 §U2]` has the most damning evidence: the skills aren't being used, they're being
  *worked around*. The consumer's bug pipeline calls a hand-written adapter whose header says
  it calls "ONLY this script — never the flight driver directly," reaching past the skills to
  raw `wt.sh`.

**The change.** Rewrite `flight.takeoff` around `wt.sh up <slug>` (manual `flight.mjs takeoff`
demoted to an appendix for driver-less projects); rewrite `flight.land` around the passive
reality (a holding flight lands itself — verify, tear down, wrap); add `flight.hold` covering
hold/resume/divert/un-park with the decision tree spelled out; extend `atc` with fuel watching
and the reconciler duty. Ship `docs/lifecycle-contract.md` into consumer installs — both
`wt.sh:21` and `flight.mjs:5` point at a file consumers don't have.

**The part that makes it stick.** Five runs independently proposed the same guard, and it is
the good idea in this recommendation: the repo already enforces a prose constraint with a
regex test (the "deletion test" that keeps provider vocabulary out of the driver). Point the
same technique the other way — a CI check that every `flight.mjs` verb appears in some
SKILL.md, and that no skill names a command that doesn't exist. `[46a6 d4 §1]` is blunt about
why it isn't optional: *"without a test, this recommendation has a half-life of about one
release"* — the current drift accumulated in roughly five days across two releases.

**Trade-offs.** Skills are context loaded on every relevant turn, so length is a real cost.
`[a8a8 d4 §F1]` has the right answer: the current skills spend most of their words describing
steps the driver now performs, so replacing prose with `wt.sh up <slug>` should come out
*shorter*. Consumers also have to reinstall and reconcile their own flights docs.

---

### 1.2 — `doctor`, plus install scaffolding

**Convergence: 8/8 — unanimous, named top pick by three runs** · **Effort: M** (~1 day) ·
**Verdict: DO**

**What.** The installer does one of roughly four-to-seventeen adoption steps (runs counted
differently), announces success, and says "Commit the changes in the consumer repo to
finish." Everything after that is archaeology. The concrete traps, each hit live by at least
two runs:

- `flightrules.config.json` is mandatory (`wt/lib.sh:29-30` dies without it) and
  **undocumented**. No template ships; its keys and defaults exist only in `fr_cfg` calls at
  `lib.sh:40-45`. `[60d7 d4 §U1]` found the only complete example in the entire system is
  inside a test fixture (`__tests__/wt-driver.test.ts:168-178`).
- The hook contract is source-dive-only. `[170e d4 §U5]` lists what had to be reverse-engineered
  from `lib.sh`: which hook points exist, that missing hooks are no-ops but non-executable ones
  are hard errors, the `FR_*` env contract, that PIDs must be `{"pid": N}` JSON files under
  `$FR_CLAIM_DIR/pids/`, and that deployments are reported by writing `meta/deployment`.
- The secret's location is mentioned nowhere in a fresh install except a source comment
  (`[274f d4 §U1]` grepped for it).
- Hook-written `.env.local` with no gitignore makes every flight permanently dirty, so the
  first `down` refuses — a file the tool itself caused to exist. Four runs hit this.
- `[46a6 d4 §3]`: worktrees are cut from `origin/<baseBranch>`, so the payload must be
  committed **and pushed** before it reaches a worktree — the first flight's worktree contained
  no `.flight-rules/` at all, for the agent that was supposed to be flying it.
- Verified: `scripts/install.mjs:63-69` has no try/catch around the registry lookup, so a
  typo'd project name dumps a Node stack.
- Verified `[032d d3 §2]`: installing from a checkout without `.env.local` (gitignored, so
  absent from every fresh clone) produces a `config.json` whose `siteUrl` was silently dropped
  by `JSON.stringify`, prints "created" as success — and because the file is only written when
  absent, **re-installing never repairs it**.
- Verified `[a8a8 d4 §F2c]`, latent trap worth designing out: `loadConfig` falls back to
  `envLocal.VITE_CONVEX_SITE_URL`. That exists so the scripts work inside the flight-rules repo
  itself — but a consumer that also uses Convex has its own `VITE_CONVEX_SITE_URL`. If
  `.flight-rules/config.json` is ever absent or malformed, the payload will confidently POST
  flight lifecycle events at the consumer's own application backend.

**Strongest evidence.** `[60d7 d4 §U1]` is the one to read: the day-one path failed **four
consecutive times** for a competent user following the docs, each failure surfacing as a raw
error or as total silence. Their framing is right — *nothing else in either document matters
to a user who never gets a first flight airborne.*

**The change.** Two halves, both cheap:

- **`doctor`** — one command that checks the whole chain and names the fix for each failure:
  tools on PATH (`jq`, `lsof`, `git`, `node`, `gh` authenticated); an `origin` that can fetch
  `origin/<baseBranch>`; `flightrules.config.json` present and parsed; hooks present and
  executable; the secret resolvable and *which source won*; registry reachable and the project
  row found; **`worktreeRoot` realpath-matches git's view** (this alone would have caught 0.5
  for four runs); ports free; claims vs. registry drift. Wire it into `install.mjs` as the
  documented last step, so "finish" becomes true, and name it in the `atc` skill as what to run
  when the board looks wrong.
- **Scaffold** — `install.mjs --init` writes, only when absent: a commented
  `flightrules.config.json` with every key and default; executable, annotated hook stubs for
  every hook point (each stating its contract line); a `.gitignore` entry for generated env
  files; and a closing checklist. `[46a6 d4 §3]` is right that the *stubs matter more than the
  config template* — `pre-remove` is where consumers get process supervision wrong, and a
  correct twelve-line stub prevents most of it. Make the stubs deliberately incomplete with a
  loud TODO that fails until edited; a stub that silently succeeds is worse than a missing file.

**Trade-offs.** `doctor` duplicates knowledge and can rot into a liar — mitigate by having it
call the same `fr_cfg` / `loadConfig` helpers rather than re-reading files, and make it the
place every new failure mode gets its regression check. Scaffolding writes to the repo root,
not just `.flight-rules/`; it must never overwrite.

---

### 1.3 — Ship the reconciler in the payload

**Convergence: 5/8** (`032d`, `0d90`, `46a6`, `47a1`, `a8a8`; `274f` adjacent) ·
**Effort: M** (1–2 days) · **Verdict: DO — after 0.1 and 0.4**

**What.** The registry deliberately never flips state on a timer, which is the right call —
it cannot know how to stop your dev server. But the framework then ships *only the
specification*: `docs/lifecycle-contract.md:106-121` hands every consumer a prose obligation
to build a reconciler loop with subtle fail-safe rules, and `payload/` implements nothing.

**Why it matters.** Verified: the one production install implements it inside its bug-pipeline
watcher, guarded by `[[ $slug == fix-bug-* ]] || continue` (`scripts/bug-watch.sh:339`). So
**every flight a human or an ATC session creates is never reconciled** — fuel is decorative
and a landed flight's environment leaks a port, a worktree and a backend deployment
indefinitely.

**Strongest evidence.** `[a8a8 d3 §R2]` watched the failure directly and stated it best:

```
$ curl -s http://127.0.0.1:3961/   # dev server still serving, after the flight landed
$ ls -d …/worktrees/probe-a8a8-alpha   # worktree still there
$ wt.sh status → 1 probe-a8a8-alpha 3961 ready yes 1 1/1
# and the board, at the same moment:
Flights   No flights open.
```

*"A dashboard whose entire purpose is 'what is actually running right now' was reporting
nothing running while a worktree, a process and a port lease were all live."*
`[46a6 d3 §2]` reproduced the same and confirmed nothing anywhere was going to notice.
`[032d d3 §5]` found the mirror image in production: the one real open flight has been
`holding` since 2026-07-24 with a 90-day fuel tank *and its environment down* — the contract
says holding means env up; it isn't; noticing is somebody else's job and that somebody was
never written.

**The change.** `wt.sh reconcile [--dry-run]`. For every claim under `.claims/`: fetch
`flight.mjs status <slug>`; **fail safe** (any error, null, or unparseable answer → skip,
never tear down); `enroute` → leave; `holding` with fuel remaining → leave; `holding` past
deadline → report, act only with an explicit flag (divert with reason, then down); closed
statuses with a live env → report by default, tear down with `--yes`; no row → unregistered,
report, never act. Then make it discoverable: name it in the `atc` skill as a duty, and have
`wt.sh status` hint when it finds a claim whose flight has closed.

Three properties are non-negotiable, and all five runs converged on them independently:
**report-first** (mutate only behind a flag), **fail-safe on error**, and **claims-only
scope** (the driver already refuses to touch what it didn't record, which is what makes a
pre-cutover env safe from it).

**Sequencing.** Needs 0.4 first — a crashed run leaves a dirty tree and today `--force` can't
run headless, which is exactly why the live consumer's own sweep logs "down FAILED" instead
of finishing. Needs 0.1 first for a different reason, well argued by `[46a6]`: *a reconciler
is only safe when the registry state it reads is trustworthy* — one that met the two-open-rows
state would see a diverted row beside a live enroute row for the same slug, and "tear down the
closed flight's env" would have been the wrong answer.

**Trade-offs.** A tool that tears things down is scarier than one that reports; hence
report-first and `--dry-run` in the first release. It also moves a policy decision into the
framework — which is the right place for it, since the framework already owns fuel.
Consumers with an existing loop get two reconcilers; give the shipped one a `--claims-only`
scope so a consumer can delegate the flight half and keep its pipeline half.

**On form:** bash verb, not `reconcile.mjs`. See **Conflicts §C3**.

---

### 1.4 — A write path for loose ends

**Convergence: 7/8** (all but `170e`) · **Effort: S** (half a day) · **Verdict: DO**

Loose ends are a schema table, a full third of the board with count and age display, a
masthead mention, and a standing ATC duty — `atc/SKILL.md:40`: *"small follow-ups that belong
to no flight live on the board's loose-ends list; keep it honest (they're stored in the
registry)."* Nothing in the shipped system can write one.

Verified: `convex/looseEnds.ts`'s `add`/`resolve` are the only public mutations in the
backend, and they have **zero callers**. No HTTP route exposes them (`http.ts` routes report,
projects and the six flight verbs). No payload script or skill calls them — the only match
across `payload/`, `scripts/` and `src/` is the one prose mention in the ATC skill. The board
contains zero `useMutation` calls. So the duty the ATC skill assigns is physically impossible
to perform.

Predictably, the feature is dying on the vine. `[032d d4 §2]` notes the two live entries were
evidently written through the Convex dashboard by hand and their `source` fields disagree with
each other — one `atc`, one `ATC`.

**The change.** Two HTTP routes on the existing `mutationRoute` boilerplate, plus a CLI verb
group mirroring the flight verbs: `flight.mjs note add "<text>" [--source …]`,
`note list`, `note resolve <id-prefix>` (list prints an id prefix so resolve is typeable).
Default `source` to the flight slug when run from a worktree and `atc` otherwise — the script
can already tell, since `loadConfig` resolves its own root. Normalize `source` on write. One
line in the `atc` skill so the duty comes with its verb, and one in `flight.scrub` (abandoning
work is the natural moment to leave a note).

**Trade-offs.** The board-side resolve checkbox would be the board's first write, which is a
real architectural line. Ship the CLI alone first; it delivers most of the value for an
agent-operated system and keeps the read-only posture until the credential split (see 2.7).
`[a8a8]` draws the right boundary for later: registry-only actions (resolve a note, extend
fuel, resume) are facts about *intent* and are safe from a browser; anything implying a
machine change stays CLI-only.

---

### 1.5 — Close the `down --pr` → holding gap

**Convergence: 1/8** (`274f`) · **Effort: S–M** (half a day + one design decision) ·
**Verdict: DO — this is the most under-noticed finding in the corpus**

**What.** The lifecycle's central rule is that only `holding` flights auto-close from PR state,
and `holding` is entered exclusively via `flight.mjs hold`. **The driver never calls it.**

Verified. `grep -n hold payload/scripts/wt.sh payload/scripts/wt/lib.sh` returns exactly one
substantive hit — a *comment* at `wt/lib.sh:200-201` saying "Landing clearance is declared with
`flight.mjs hold`; merges then land the flight server-side." Meanwhile `wt.sh down --pr` — the
canonical "finish the work, open the PR, tear down" path, documented in the usage banner and in
mission-control's runbook — pushes the branch, runs `gh pr create`, captures the URL into the
claim… and then records a **divert** (`wt.sh:186-190`). The PR number is never sent to the
registry, and the `prUrl` is discarded when the claim is released.

**Why the flight is then stranded permanently.** The 2.2.1 diverted-correction can't rescue it:
a diverted flight matches only its own `clearancePr ?? report.prNumber` (`report.ts:160-168`),
never a branch fallback. `clearancePr` is unset (nothing called `hold`). `report.prNumber` comes
from `report.mjs:278`, populated only by a report that ran *while the worktree existed* and
found the PR — but the PR is born during teardown, after the last such report, and
`fr_registry_report` fires only after `fr_claim_release`. So the flight parks as delayed,
forever, and the most common finish path can never auto-land.

**Corroborating evidence I found while verifying.** mission-control had to build the missing
verb itself — `scripts/bug-env.sh:24` exposes `bug-env.sh hold <slug> [--pr N] [--fuel-hours H]`
as a consumer-side wrapper. The one real consumer worked around the gap rather than reporting it.

**Also verified as a separate defect in the same area** (`[60d7 d3 §R1]`, sibling item):
un-park (`flights.ts:82-91`) clears `heldAt`, `fuelDeadline`, `divertedAt` and `divertReason` —
but **not `clearancePr` and not `report`**. `resume` (`:180-184`) has the same omission. So a
second-leg flight inherits the first leg's clearance PR. `[60d7]`'s stated mechanism is slightly
off (the observer skips `enroute`, so it can't fire immediately), but the bug is real: the
moment that second leg is *held* without an explicit `--pr`, `hold` at `flights.ts:146` falls
back to the stale `flight.clearancePr` and the observer will land the second leg on the first
leg's already-merged PR. Clear both fields in the un-park and resume patches. Two lines.

**The design decision** (`[274f]` frames it correctly and the project should pick explicitly):

- **Option A — `wt.sh hold <slug> [--pr]` as a first-class verb** that pushes, opens the PR and
  records the hold *without* tearing down. "Finish and circle" becomes the default finish verb;
  `down` demotes to "park it, I'm out of time." Matches the vocabulary exactly.
- **Option B — record hold-then-divert at teardown**, so the clearance PR is registered even
  though the env is gone. Nearly free, but leaves "holding" describing flights whose env is
  down, weakening a vocabulary the whole board is built on.

**My verdict: Option A**, with `274f`'s reasoning — the metaphor is the product here, and a
`hold` subcommand is the verb users already reach for (mission-control built it). It also gives
the reconciler something coherent to act on. Whichever ships, fix the contract too:
`lifecycle-contract.md`'s driver section describes `up`, `down`, `prune` and `reap` and never
mentions `--pr` at all, which is how the most common finish path came to be unspecified.

---

### 1.6 — Tests on the Convex layer, and any CI at all

**Convergence: 6/8** · **Effort: M** (1–2 days) · **Verdict: DO**

Test coverage is inverted relative to risk. Verified: one test file
(`payload/scripts/__tests__/wt-driver.test.ts`), covering the bash driver thoroughly and well
— scratch bare origin, real worktrees, real claims, fake hooks, a stubbed `gh`, a six-way
concurrent slot race, the self-deletion fallback, and the vocabulary "deletion test." It is the
best-tested part of the system and the part with the *best* failure characteristics
(best-effort, resumable, interactively confirmable).

Everything in `convex/` has zero tests — and that is where the bugs actually are. `[46a6 d3 §6]`
has the numbers: of the five bug-fix commits in v2, three are in report/observer ingestion; the
schema needed a live migration within five days of birth; three incidents were repaired by
hand-run one-shot mutations against live data. **Every defect in Tier 0 above lives in that
untested file.** Verified: there is no `.github/` — no CI at all, so even the driver suite runs
only when someone remembers.

**The change.** Add `convex-test` and work through the verb/state matrix in
`lifecycle-contract.md:47-54` — several runs noticed it is already a ready-made test spec,
one test per cell. Then the observer as a matrix of (flight status) × (PR state) × (clearance
resolution path), including the two asymmetries the code deliberately encodes (no branch
fallback for diverted; never auto-scrub a diverted flight). Then the invariants from Tier 0:
"ingest never creates a flight," "PR fields can be cleared," "identity fields are never
cleared." A tiny CI workflow: install, `tsc --noEmit`, `vitest run`, plus `shellcheck` on the
driver. While there, fix the vitest teardown hang ("close timed out after 10000ms" on every
run) — CI will pay for it on every push.

**Trade-offs.** `[a8a8]` is honest that test infrastructure is real weight for a solo project.
The counter is specific rather than general: this system's job is to be *trusted about state*,
and it is currently trusted on the basis of manual shakedowns. Two of the three defects
reproduced by that run had already reached the live installation.

---

### 1.7 — Unify the auth seam (but not yet the split)

**Convergence: 8/8 for the credentials item; this is its cheap, now-shaped half** ·
**Effort: S** (~10 lines) · **Verdict: DO the unification; DEFER the split**

`convex/lib/secret.ts:1-2` promises: *"Every public query and mutation calls this; swapping in
real auth later should only touch this file."* Verified — that promise is already broken. The
set of public functions is `board.get`, `looseEnds.add` and `looseEnds.resolve` (two of which
have no caller). **All eleven HTTP routes**, carrying every lifecycle write and the entire
report ingest, go through a second, independent implementation (`http.ts:9-16`). Replacing
`secret.ts` today would leave the write boundary untouched.

`[60d7 d3 §R3]` states it most precisely: *"'Swapping in real auth only touches this file' was
already untrue the day the second enforcement point was written."*

**Do now:** make `authorized()` delegate to the same helper, with a constant-time compare. Ten
lines, restores the property the plan actually claims, and makes the eventual swap cost what
the plan budgeted.

**Defer:** the read/write token split, per-project scoping, and getting the secret out of the
browser bundle. See **Conflicts §C7** for why I'm splitting the difference here rather than
ranking the whole item third (`60d7`) or eighth (everyone else).

---

## Tier 2 — real, sequenced behind the above.

### 2.1 — Payload provenance: manifest, drift detection, and skew on the board
**Convergence: 8/8** · **Effort: M** (1–1.5 days) · **Verdict: DO**

Verified, and the verification is the whole argument: mission-control's `.flight-rules/VERSION`
reads `2.2.0` against a source of `2.2.1`, while `diff -r` of both `scripts/` and `skills/`
against `payload/` returns **empty**. The one number a consumer has is a guaranteed false
positive (2.2.1 changed only `convex/`), and it is equally incapable of catching a true
positive — hand-editing a vendored script leaves VERSION untouched and is undetectable.

Also verified, and worse: the install is additive and never prunes. mission-control's
`.flight-rules/` carries v1 and v2 side by side — 23 v1 slash commands, `doc-templates/`,
`prompts/`, a v1 `AGENTS.md`, and a `manifest.json` reading `"version": "0.15.3",
"deployedAt": "2026-02-17"`. Three version stamps, two of them five months stale, and the v1
remnant is load-bearing (see 1.1). `[46a6 d3 §5]` notes the phase-3 exit bar requires "v1
remnants deleted per manifest" — and the manifest that exists is an eight-line v1 provenance
stamp with no file inventory, so the gate as written cannot be met.

**The change** (converged across all eight): write a real manifest — relative path + content
hash per file, plus payload version, source commit and a `contractVersion` bumped only when
the contract's semantics change. Drive the copy *from* the manifest rather than the hardcoded
`["skills","scripts"]` list — which is also why `payload/doctrine.md` isn't installed despite
declaring itself installer-owned, and why phase 3's embed mechanism has no implementation. On
upgrade: diff against the previous manifest, warn on local edits and require `--force`, delete
files the old manifest claimed and the new one doesn't (conservatively — only paths the
manifest claims), stage in a temp dir and swap atomically, add `--dry-run` and `--check`.
Report `payloadVersion`/`contentHash` in the reporter snapshot and show skew on the board's
tower band, so the board becomes the upgrade dashboard for every consumer at once.

**Trade-offs.** More release ceremony in a repo whose releases are pleasantly informal.
`[46a6]` is right that a content hash should be **diagnostic, not enforcing** — `doctor`
reports "differs from source," it does not refuse to run. `[60d7 d3 §R4]` goes further and
wants a consumer-side `upgrade.mjs` pulling a published tarball so no framework checkout is
needed; that's the right eventual shape but revisits "npm distribution is a later step." Do
the manifest now; the distribution question arrives with consumer #2.

### 2.2 — Bound `board.get`; split home from project
**Convergence: 8/8** · **Effort: M** (1 day) · **Verdict: DO — but after Tier 1, and see §C6**

Verified: `convex/board.ts:10-45` collects every flight, every PR and every loose end for
every project on every reactive update; only events is bounded (`take(50)`). The client filters
to open flights (`board.tsx:109`), the detail route filters the global result client-side
(`p.$name.tsx:57`), and resolved loose ends are fetched then dropped in JS (`board.ts:41`).
Any write to any table of any project re-computes and re-pushes the whole board to every client.

Ship in this order, each independently useful: (a) `by_project_status` — already Tier 0 §0.9;
(b) `board.getProject(name)` filtered server-side to open flights, open PRs and unresolved
loose ends plus a capped recently-closed window; (c) a light `board.home` aggregate for the
index route; (d) `by_project_resolved` on loose ends. `[274f d3 §A8]` adds a sharp one nobody
else caught: ingest patches every PR row unconditionally with no dirty check
(`report.ts:121`), so *each reporter run invalidates every open board* even when nothing
changed. Compare `updatedAt` before writing — but keep the merged-transition detector outside
the skip.

**Trade-offs.** This gives up the design's genuine virtue: one subscription, zero client
state, every type derived from `FunctionReturnType<typeof api.board.get>`. Two queries mean
two return types, a duplicated masthead tally, and a loading state on home↔project navigation
the current design never shows. Real costs. Do (a) now and (b)–(d) when a second heavy project
lands.

### 2.3 — Observer reads stored PRs; make the 50-PR window visible
**Convergence: 3/8** (`46a6`, `47a1`, `60d7`) · **Effort: S** · **Verdict: DO**

Verified. `lifecycle-contract.md:77-79` promises the observer is "driven by current state, not
transitions, so a missed snapshot can't strand a flight." But the observer resolves clearance
against `args.prs` — the incoming snapshot — and `report.mjs:164-175` fetches
`gh pr list --state all --limit 50`. A holding flight whose clearance PR falls outside the
newest 50 is **never closed, ever**; on a busy repo that is a matter of days.
`[46a6 d3 §3a]` has the fix: resolve from the stored `prs` table via the existing
`by_project_number` index. The table is already maintained; reading it instead of the snapshot
makes the documented property actually true and costs one query. Raise the limit and log when
truncated regardless — ten minutes of insurance.

### 2.4 — Bound every outbound registry call
**Convergence: 2/8** (`274f`, `60d7`) · **Effort: S** (~1 hour) · **Verdict: DO**

Verified: `config.mjs:72-80` has no timeout, and `wt/lib.sh:180` waits on node synchronously.
The contract promises registry calls "never block environment work" — true for errors, false
for hangs. `[274f d3 §A4]` names the cascade: a black-holed TCP connection hangs `down` in the
middle of teardown *while holding the git lock every other flight contends on*, and the
120-second lock timeout then stalls every concurrent flight. `[60d7 d4 §U7]` adds that only
`git fetch` carries a timeout (15s); `gh pr list`, the other git calls and `lsof` have none,
and the reporter runs inside teardown. Add `AbortSignal.timeout` (8s, env-overridable) in
`registryClient`, apply the existing 15s pattern to `gh`/`git`/`lsof`, and wrap `report.mjs`'s
two unguarded registry calls (lines 83, 293) so an outage prints one line instead of an
unhandled-rejection stack — that being the first thing an ATC session runs at startup.

### 2.5 — Board display coherence bundle
**Convergence: 3/8 freshness, 3/8 fuel, 2/8 row transitions** · **Effort: S** (hours) ·
**Verdict: DO — batch as one PR**

All verified:

- **Freshness has two implementations.** `board.tsx:65-67` defines aging 10m / stale 30m /
  dormant 24h; `index.tsx:199-206` re-derives the same three words from inline 1h/24h literals,
  and `p.$name.tsx:460` hardcodes a third 10-minute check. A 45-minute-old report reads "stale"
  on the project board and "fresh" on home. `[46a6 d3 §9]` found that the index even
  contradicts *itself* — its fleet tally comes from `projectStats`, which uses `STALE_MS`, so at
  35 minutes one row prints "1 stale" beside an unstyled "35m ago." And aligning the numbers
  alone wouldn't fix it, because the index tiers on `freshest`; it should tier on the oldest
  relevant report.
- **`formatFuel` stops at hours** (`board.tsx:93-98`), so the live board reads "2125h fuel."
  Roll up past 48h to days.
- **`useRowTransitions` (`board.tsx:184-207`)** has a `useEffect` with no dependency array that
  early-returns on `undefined` and then returns `shown ?? next` — so navigating to a
  nonexistent project renders the *previous* project's flights under the wrong heading, and the
  "No project named X" branch (`p.$name.tsx:77`) is unreachable after any successful render.
- **`branchUrl` percent-encodes the branch** (`board.tsx:51`), so `feat/foo` yields
  `/tree/feat%2Ffoo`, which GitHub does not resolve.

One constants module owning the tiers and one `reportTier()`; both pages consume it; delete the
inline literals.

### 2.6 — Board failure and connection states
**Convergence: 3/8** (`274f`, `60d7`, `170e` partial) · **Effort: S–M** (half a day) · **Verdict: DO**

The board's *empty* and *stale* states are genuinely thorough — a distinct, well-worded message
for no projects, no flights, no loose ends, no events, never-reported tower, dormant project.
The *failure* axis has nothing. Three different conditions render the identical "Connecting…":
SSR before hydration, a query in flight, and a dropped socket. `[274f d4 §U4]` verified there is
no `errorComponent`, no `defaultErrorComponent` and no React error boundary anywhere in `src/`,
so a wrong `VITE_FLIGHT_RULES_SECRET` throws during render and yields a framework error screen;
and a missing `VITE_CONVEX_URL` yields a blank page, because both routes call `useBoard()`
unconditionally before any guard (the code checks `hasSecret` with care and never checks the URL).

Add a root `errorComponent` naming the three likely causes and the host it tried; mirror
`hasSecret` with `hasConvexUrl`; read Convex's connection state so "everything is fine, nothing
has changed in 20 minutes" and "I have not heard anything in 20 minutes" stop looking identical
— which for a coordination surface is the one confusion that must never happen.

### 2.7 — Split read from write credentials
**Convergence: 8/8** · **Effort: S–M** (half a day for the split; 1 day for per-project tokens) ·
**Verdict: CONSIDER — trigger-scheduled, not now**

Verified: one shared secret authorizes everything; the board inlines it into the client bundle
(`board.tsx:19`, a `VITE_`-prefixed var); it travels as a Convex *query argument*
(`board.ts:7`), so it lands in the deployment's function logs on every board read; both
comparisons are plain `===`. Anyone who can load the board holds a token that can scrub any
flight in any project, and the write API is on a public `*.convex.site` URL.

This is an explicitly documented phase-1 posture (`docs/plan.md:129-137`, "not real auth;
deliberately minimal") and the board is localhost-only, so present exposure is small. The
reasons to schedule rather than ignore: the registry is no longer single-project; there is no
rotation story across N `.env.local` files; and the confinement bet has already half-failed
(fixed cheaply in 1.7).

`[a8a8 d3 §R10]` has the cheapest first move: two env vars, `assertSecret` accepts either,
`authorized()` accepts only the write one, and fall back to the write secret when the read
secret is unset — backward compatible, nothing breaks on upgrade. Do that when the board
leaves localhost, a second person joins, or board-side writes ship — **whichever comes first**.

### 2.8 — Project archive
**Convergence: 3/8** (`032d`, `0d90`, `47a1`) · **Effort: S** · **Verdict: DO the archive; skip delete**

Verified: nothing can be removed from the registry — no delete mutation, no HTTP route, no
`archived` flag. Every experiment, spike and retired repo accretes a home-page row and a slice
of the all-projects query forever. An `archivedAt` field + `POST /projects/archive` (+unarchive),
`board.get` skips archived, home folds them behind a count. Keep the data; this is display
retirement.

Note the severity evidence is weaker than `[032d d3 §3]` presents it — see **Discarded**.

### 2.9 — Kill the silent-failure class in the driver
**Convergence: 2/8** (`60d7`, `46a6` adjacent) · **Effort: S** (hours) · **Verdict: DO**

Verified: `wt.sh:23` sets `set -euo pipefail`, and the `copyEnvFiles` loop
(`wt/lib.sh:267-272`) is the last command of `fr_worktree_add`. With no `.env*` in the main
checkout the glob doesn't expand, `[[ -f $f ]]` is false, the `&&` chain returns 1, and errexit
kills the run after "Preparing worktree" — worktree created, claim stuck at `claimed`, registry
row absent, exit 1, no diagnostic. `[60d7 d4 §U2]` calls this the worst failure mode in its
whole run and notes the driver's own test config sets `copyEnvFiles: false`, so the suite never
exercises the path. `shopt -s nullglob` plus an explicit `return 0`, or an explicit `fr_die`
naming the condition. Pairs with the relative-`worktreesRoot` canonicalization in 0.5.

### 2.10 — Typed events and one shared close helper
**Convergence: 3/8 events** (`170e`, `47a1`, `274f`) **/ 1 for the helper** (`170e`) ·
**Effort: M** (half a day each) · **Verdict: CONSIDER**

`events.kind` is a bare string and `payload` is `v.any()` (`schema.ts:117-122`), so five call
sites hand-build payloads and the board re-validates every field defensively, falling back to
`JSON.stringify(p).slice(0, 80)`. It works; every new kind is a three-place change with no
compiler help, and a typo'd kind renders as raw JSON in production with no other symptom.
Separately, the observer re-implements landing and scrubbing inline (`report.ts:170-192`)
rather than sharing code with the `land`/`scrub` mutations — and 2.2.x proved lifecycle
semantics are exactly what changes here.

Worth doing, but it is refactoring with no user-visible payoff, and 1.6's tests are the
higher-leverage version of the same insurance. Cheapest form: keep the stored field `v.any()`
and validate at an `emitEvent()` boundary only. Nice side effect both runs noticed: typing the
union forces a decision on the `release` kind, which the contract declares, the board renders,
and **nothing anywhere emits**.

### 2.11 — Small-fix bundle
**Effort: ~4 hours total** · **Verdict: DO — batch into one housekeeping PR**

Each verified, each cited by 1–3 runs:

| Fix | Evidence |
|---|---|
| `seed.mjs --fuel-hours` | `projects.fuelHours` is contract-documented and settable only by a hand-rolled HTTP call; every project silently uses the 8h fallback `[032d, 60d7]` |
| Resolve `towers.prodVersion` | Rendered in three places across both routes, **never written** by `report.mjs`; `undefined` on every live tower. Either teach the reporter a `prodVersionCommand` or delete it and its renderers — a plausible-looking feature that can never fire is worse than none `[032d, a8a8]` |
| Dependency preflight in `fr_init` | Without `jq`: `lib.sh: line 17: jq: command not found`, exit 127, no guidance. Only `node` is checked, and only inside `fr_registry` `[032d]` |
| Deduplicate `parseEnvFile` | `seed.mjs:36-48` reimplements the function `config.mjs` exports and `install.mjs` imports two files away; the copies already differ in comment handling `[032d]` |
| Fuel validation | `hold` accepts `fuelHours` unvalidated; the live board shows 2125h. Reject outside ~0.25–168h, naming the value received — this catches unit confusion at the boundary `[a8a8]` |
| `--pr` means two things | Boolean "open a PR" on `wt.sh down` vs. a PR number on `flight.mjs land`/`hold` `[60d7]` |
| Ship `lifecycle-contract.md` into installs | `wt.sh:21` and `flight.mjs:5` both point at a file consumers don't have `[60d7, 032d]` |
| README | `README.md:29` says "Phase 0 (scaffold) is done" at 2.2.1, and its env-var list names `FLIGHT_RULES_SECRET` where the board reads `VITE_FLIGHT_RULES_SECRET`. Following it produces a permanently blank board `[032d]` |
| Suppress reporter stderr noise | `fatal: no upstream configured for branch 'main'` and raw `gh` GraphQL errors leak ahead of the friendly warnings `[170e]` |
| `convex/migrations.ts` / `convex/README.md` | A spent one-off whose own comment says run-once, and unmodified Convex boilerplate `[a8a8]` |

### 2.12 — Deferred but named
Each of these is real, single-run, and correctly deferred by its own author:

- **Terminal rendering of the board** — `flight.mjs board [--json]` / `list` (`[46a6 d4 §5]`,
  `[47a1 d4 §F4]`, `[170e d4 §U4]`, 3/8). The board is the product and an agent cannot see it;
  a diverted flight has no claim, so the system's own "parked, resumable" state is invisible
  exactly where you'd resume it. Good idea; wants 2.5's shared derivation module first so the
  two renderings can't drift.
- **Copy-the-command affordances on board rows** (4/8). Zero mutation risk, keeps the
  read-only posture, removes the last recall step. The board already stores `repoPath` and
  `worktreePath` so it can compose commands precisely.
- **Recent-landings strip** (2/8) — a landed flight vanishes instantly; the data is already in
  the browser. Cheap once 2.2(b) exists.
- **Display names for machine slugs + feed grouping** (2/8) — the live feed is 100% pipeline
  churn, with a 40-char `fix-bug-qd7…` slug printed twice per row (slug and branch are
  identical) and truncated in both.
- **Event retention** (3/8), **unobserved-flight tier** (`[a8a8 d4 §F7]`, 1/8), **capacity /
  slots view** (`[a8a8 d4 §F8]`, 1/8), **server-stamped event times** (`[60d7 d3 §R8]`, 1/8),
  **slug/branch decoupling** (`[46a6 d4 §9]`, 1/8), **board a11y + dark mode**
  (`[274f d4 §U9]`, 1/8), **splitting the 1,140-line route file** (2/8), **push-based PR sync**
  (`[47a1 d3 §R7]`, 1/8), **per-flight reports / standalone observer** (`[a8a8 d3 §R9]`, 1/8),
  **decoupling the board from the framework dev server** (`[170e d3 §R6]`, 1/8).

---

# Conflicts adjudicated

**C1 — Widen the ingest match, or delete the insert branch?**
`[60d7]` and `[170e]` propose a three-line fix: include `diverted` in the existence check.
`[032d]`, `[46a6]`, `[274f]` and `[a8a8]` want the insert branch gone. `[0d90]` wants
patch-only for any slug with history.
**Resolved: both, and the second is the load-bearing half.** Widening alone fixes the
duplicate-open-row case but not the resurrection of *closed* flights — and closed-with-live-
worktree is the 2.2.0 happy path (observer lands a holding flight, env stays up for review), so
it is the case actually biting production. `[032d]`'s live evidence — a row created five
minutes after landing — is a `landed` row, not a `diverted` one. Do both.

**C2 — Keep auto-discovery of unregistered worktrees?**
`[032d]` deletes it and surfaces an "unregistered environments" strip from a field on the tower
row. `[46a6]` and `[274f]` keep discovery but mark it (a `discovered: true` field or an
`observed` status). `[a8a8]` gates insert behind an `allowAdopt` flag.
**Resolved: `[032d]`'s.** The tower row is already replaced wholesale every report, so it needs
no new lifecycle, no schema migration and no new flight status. It also produces a *better*
signal than any of the alternatives: "an env exists that nobody declared" is distinguishable
from "a declared flight is running," which is exactly what a reconciler needs and cannot get
today. Adoption, if wanted later, belongs at an explicit `POST /flights/adopt`, not as a side
effect of observing.

**C3 — `wt.sh reconcile` or `payload/scripts/reconcile.mjs`?**
`[46a6]` and `[a8a8]` want the bash verb; `[0d90]`, `[47a1]` and `[032d]` want the node script.
**Resolved: the bash verb.** It needs the claim files, the local env facts and `wt.sh down`;
a node script would shell straight back to `wt.sh` for the only thing that matters. The verb
keeps teardown authority in the one place that already refuses to touch what it didn't record,
and it inherits the existing scratch-repo test harness — which already knows how to fake
claims, hooks and a registry — for free. It still shells to `flight.mjs status` per claim,
exactly as the driver already shells to its sibling payload scripts.

**C4 — How should a non-interactive caller confirm destruction?**
Five spellings across five runs: `--confirm <slug>` (`46a6`, `a8a8`), `FR_FORCE_CONFIRM=<slug>`
(`0d90`), `--force-slug <slug>` (`170e`), `--i-know-this-discards=<slug>` (`032d`),
`--discard-dirty` (`60d7`).
**Resolved: `--confirm <slug>`.** A flag beats an env var — env vars get exported once and
persist invisibly across a whole session, while a flag lands in the transcript and the log as an
audit trail. Slug-valued beats a bare boolean (`60d7`'s `--discard-dirty` is the one option that
loses the "you named what you're destroying" property, which is the entire point of the guard).
`032d`'s deliberately-ugly spelling has real merit — a short flag gets copy-pasted into
scripts — but the slug requirement already prevents the dangerous version of that, since a
loop cannot hardcode every slug it might destroy.

**C5 — Is the `prune` guard safe to ship?**
Not on its own. `[032d]` flags this correctly: guarding `prune` removes today's only working
non-interactive teardown before the sanctioned replacement exists.
**Resolved: one PR, both changes.**

**C6 — How urgent is bounding the board query?**
`[60d7 d3 §R2]` rates it **High**, second only to the corruption fix, arguing Convex's ~16k
document read ceiling makes this "an outage, not a slow page" — the board goes down all at once
when history crosses it. Everyone else rates it Medium and explicitly says "a ceiling, not a
problem yet"; `[170e]` deliberately lists it last as "the only recommendation that should wait
for evidence."
**Resolved: `60d7` is right about the shape and wrong about the timeline.** It is a cliff, not
a slope, and that deserves respect. But mission-control accumulated ~25 flight rows and ~44 PR
rows in a week of its heaviest use; 16k documents is years away for one project, and it is a
cheap change *whenever* you make it. What I'm promoting to Tier 0 instead is `[46a6 d3 §3b]`'s
narrower point, which nobody framed as urgent and which is urgent-ish: the *observer* scans
every flight row **inside a write transaction**, making the OCC conflict surface the project's
entire history. That's a 3-line index. The client-facing query split stays Tier 2.

**C7 — When to split read and write credentials?**
`[60d7]` ranks it third and calls it High; `[274f]` says "high if the board ever leaves
localhost"; the other six rank it 7th–10th and trigger-schedule it.
**Resolved: split the item, not the difference.** `[60d7]`'s strongest argument isn't about
threat model at all — it's that the plan's mitigation *has already half-failed*, because
enforcement lives in two independent places. I verified that, and it is a ten-line fix that
restores a property the codebase claims in a comment. Do that now (1.7). The actual token
split, per-project scoping and getting the secret out of the bundle stay deferred behind an
explicit trigger, because the majority is right that today's blast radius is one laptop and
key-management ceremony has a real cost for a single operator.

**C8 — Should the board be able to write?**
`[a8a8 d4 §F5]` and `[032d d4 §6]` argue yes for a narrow set; `[0d90]`, `[47a1]` and
`[274f]` argue the read-only posture is a genuine design line and want at most a loose-ends
resolve checkbox; `[a8a8]` also flags that board writes make the bundled secret's write
authority *meaningful rather than incidental*.
**Resolved: not yet, and `a8a8`'s own caveat is why.** Ship the loose-ends CLI (1.4) first;
it delivers most of the value for an agent-operated system. Revisit board writes only after
2.7, and then only for registry-only actions (resolve a note, extend fuel, resume) — the line
`a8a8` draws between "a fact about intent" and "a fact about the machine" is the right one.

**C9 — Does the observer's clearance resolution need fixing?**
`[46a6]` says the observer must read the stored `prs` table because the snapshot is bounded at
50 PRs; `[47a1]` proposes a GitHub webhook instead and defers it; `[60d7]` just wants the
truncation logged.
**Resolved: `[46a6]`'s.** It makes a property the contract already *claims* actually true, costs
one indexed query against a table that is already maintained, and needs no new inbound
infrastructure. `47a1`'s webhook is a latency optimization, correctly deferred by its own author
(it would add the first public-inbound surface to a system that deliberately has none). Log the
truncation regardless — that part is ten minutes.

**C10 — Should the driver supervise processes?**
`[46a6 d3 §4]` proposes `fr_supervise` after reproducing a destructive orphan cascade;
`[a8a8]` and `[274f]` both independently praise the current boundary (`wt.sh:78`: "the tool
never kills what it did not record") as one of the driver's genuinely disciplined properties.
**Resolved: split it.** `46a6` concedes the pid bookkeeping fault was its own hook's — and that
concession is more telling than it treats it as. Skip `fr_supervise`; a supervision primitive
moves the driver toward being a process manager, which the project deliberately avoided and
which `a8a8` shows the hook contract already absorbs (a five-line node server needed no driver
changes). **Keep the three cheap parts:** verify teardown's post-condition (if the leased port
is still bound after `pre-remove`, warn loudly and don't print a clean `done` — one call to the
existing `fr_port_busy`); don't burn a slot on a failed conflict check; and have `status` flag
disagreement between recorded pids and port liveness. Those catch the cascade without the
architecture change. Ship a correct `pre-remove` *stub* (1.2) as the real fix for hook authors.

---

# Discarded

Nothing here silently disappears; each is dropped with its reason.

- **`[60d7 d3 §R1]`: "un-park lets the first leg's merged PR close the second leg."** Mechanism
  misread — the observer only examines `holding` and `diverted` rows, and un-park sets
  `enroute`, so it cannot fire directly. **The underlying bug is real and kept** (1.5): un-park
  and `resume` both fail to clear `clearancePr`, and `hold` at `flights.ts:146` falls back to
  it, so the second leg inherits stale clearance the moment it's held. Fix retained, framing
  corrected.
- **`[032d d3 §3]`: "the live board is 75% junk projects."** True as observed and misattributed.
  The junk rows are `probe-47a1-sandbox` and `probe-7be5-sandbox` — artifacts of *this
  experiment*, created by sibling analysis runs against a shared dev registry (both runs'
  notes say so). The underlying gap — no archive path, one-way door — is real and kept as 2.8,
  but the severity evidence is self-inflicted, so this drops from `032d`'s #3 to Tier 2.
- **`[60d7 d3 §R2]`: "row growth runs at machine pace" toward a whole-board outage.** The
  outage mode is real; the timeline is overstated. Index kept (0.9), query split kept but
  deferred (2.2). See §C6.
- **`[46a6 d3 §4]`: `fr_supervise` process supervision.** Skipped. Scope creep into a
  responsibility the project deliberately declined; the reproduced cascade was hook-authored.
  Post-condition check and slot-burn fix retained. See §C10.
- **`[a8a8 d3 §R3]`: a spool/outbox for failed registry writes.** Real gap, correctly
  identified (`fr_registry` is genuinely fire-and-forget — verified — and "never block" has
  quietly become "never retry"). Downgraded to **consider**: it adds durable local state and a
  replay path to a system whose ethos is that stored state changes only when infrastructure
  changes, and replaying a stale `divert` after an outage could close a flight someone
  legitimately re-opened. `a8a8` proposes timestamp guards for exactly this, which is a lot of
  machinery for the frequency. **The cheap 80% is 0.8** — one loud closing line telling the
  human the write didn't land and that re-running `up` records it retroactively. Revisit if
  registry blips turn out to be common.
- **`[032d d3 §3]`: `POST /projects/delete` and `POST /flights/delete`.** Superseded by
  archive-only (2.8). `032d` itself concedes archive "would solve the observed problem at half
  the risk"; cascading deletes behind a shared secret is a foot-gun that argues for 2.7 first.
- **`[46a6 d4 §10]`: collapse the takeoff choreography.** The measured complaint it rests on
  ("bring-up is 43s but takeoff feels like ten minutes") is real, but the proposed fixes are
  micro-optimizations of a cost that is mostly 1.1's problem: the choreography *is* the skills.
  Fixing the skills removes most of it. The one worth keeping is skipping the post-takeoff
  network refresh — the PR list cannot have changed because of a takeoff. Folded into 2.11.
- **`[274f d3 §A9]`: extract the board's derived-state layer / split the 1,140-line route.**
  Kept as 2.12, dropped from any near-term tier by its author's own reasoning: it is the most
  invasive item on any list and fixes nothing a user reports. Do it when the next board feature
  lands. The two correctness bugs it would incidentally fix (`useRowTransitions`, PR matching
  without an `OPEN` guard) are pulled forward into 2.5 without the refactor.
- **`[170e d3 §R6]`: decouple the board from the framework dev server.** Real operational
  dependency, but the practical half of it (the board URL being wrong) is 0.6 for minutes of
  work. A resident built server trades away "the board is whatever main is," which is worth
  something to a solo author. Revisit at a second machine.
- **Rejected outright by multiple runs, and I agree:** rewriting the driver in a managed
  language; hosting the board; a heartbeat/watcher daemon; a registry-side cron for fuel
  expiry (it would break the cleanest invariant in the system — stored state changes only when
  real infrastructure changes, observed by something that can see it); a second flight
  archetype; notifications; historical/throughput views; multi-machine support.

---

# Top 3 — what I'd do first

### 1. One PR against `convex/report.ts`: stop the registry corrupting itself
Three verified defects in one file, each small, none with a design decision attached.

- Export `OPEN_STATUSES` from `convex/schema.ts`; import it in `flights.ts`, `report.ts` and
  `src/lib/board.tsx`. Three literal copies, one drifted — that drift *is* the resurrection bug.
- Match any open row in ingest; on a `diverted` match patch report + identifiers only, never
  status. **Delete the insert branch.** Add an `unregistered` array to the snapshot, store it
  on the tower row, render a small "N worktrees aren't registered flights" strip.
- `ctx.db.replace(existing._id, { projectId, ...pr })` for PR rows — one word, and it stops the
  board asserting "go-around required" on a flight that is green.
- Build the ingest patch with `patchDefined()` so the reporter can't clear `port` or
  `deploymentName` it never observed.
- Clear `clearancePr` and `report` in the un-park and `resume` patches (`flights.ts:82-91`,
  `:180-184`).
- Add `by_project_status` and use it in the observer and `holdingList` — the observer's scan
  runs inside a write transaction.
- One regression test each (this is also the natural seed for 1.6): divert a flight, ingest with
  the worktree present, assert exactly one row and zero new takeoff events.
- Follow with a one-off migration deleting rows where `closedAt < createdAt` — a precise
  signature for the phantoms already in the production registry.

**Effort: under a day.** 7/8 convergence, reproduced by five runs in sandboxes and by one run in
live production data.

### 2. One PR against `payload/scripts/`: make the driver usable by the thing that drives it
- `--confirm <slug>` on `down --force` and `reap`; `status --prune-stale`.
- `prune` refuses when the worktree is present (ship in the same PR, never after).
- Containment check before `rm -rf` in `fr_worktree_remove`.
- `realpathSync` both sides of the reporter's path filter and in `seed.mjs`; `pwd -P` for
  `FR_WT_ROOT`/`FR_MAIN_PATH`; **warn by name when worktrees exist but none match.**
- Replace `awk '{print $2}'` at `wt/lib.sh:33` with a slice.
- `shopt -s nullglob` on the `copyEnvFiles` loop.
- `boardUrl` through the config chain.
- Count registry failures in `fr_registry`; print one closing line after READY naming the
  missing value and the safe retry.

**Effort: about a day.** This is the PR that unblocks every headless caller — including the
reconciler that comes next — and turns the corpus's two loudest silent failures into sentences.

### 3. Rewrite the five skills, and add the drift test that keeps them honest
Unanimous across all eight runs; named top pick by five. `grep -rniE
'holding|divert|resume|enroute|wt\.sh' payload/skills/` returns zero matches today, which
means the headline feature of the current release does not exist for the agents it was built
for, and `flight.takeoff` actively instructs them to bypass the atomic port lease.

Rewrite `flight.takeoff` around `wt.sh up`; rewrite `flight.land` around the passive
observer-driven reality; add `flight.hold` covering hold/resume/divert/un-park; extend `atc`
with fuel and the reconciler duty; ship `lifecycle-contract.md` into installs. Then the part
that makes it last: a CI check, in the spirit of the driver's existing deletion test, asserting
every `flight.mjs` verb appears in some SKILL.md and no skill names a command that doesn't
exist. Without it this drifts again within a release — it already did, twice, in five days.

**Effort: a day of writing plus an hour of test.** No code risk, and it is the highest
value-per-hour item in the entire corpus.

---

*Sequencing note: Top 3 in this order, then `doctor` + install scaffold (1.2), then the
reconciler (1.3) — which needs #2's `--confirm` and #1's trustworthy registry state before it
is safe to point at anything.*
