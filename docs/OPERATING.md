# agent-loop operating manual

This is the manual the Claude Code session reads before it runs a wave, and the reference for every knob. For what
the loop is and why it is built this way, start with the [README](../README.md).

The loop lives in one checkout (`~/dev/agent-loop` below) and is linked into each project's `.claude/` directory,
excluded from git there, so the project repo holds only its own code. If you are a Claude Code session in a repo that
has `.claude/loop.local.json`, read this file fully before running a wave.

## How a project is built

1. A human writes a task spec: fixed decisions, then waves of tasks. Every task has an id, a title,
   an acceptance test written out, the paths it owns, and (for later waves) the ids it depends on.
   One task per wave is the tail: it integrates the others and runs alone after them.

   Shape waves wide, not deep. Each dependency hop costs about 15 minutes of review, CI and merge before the next
   worker can start (on the pilot project, waves 9 and 12, 4 to 5 hops deep, ran 24 to 25 minutes per merged task
   against 10 for the wide wave 7). So:
   - Keep waves for 3 or more independent tasks, with dependency chains at most 2 tasks deep before the tail.
   - Chain-shaped work (each task needs the one before) goes out as one task with stacked commits, or as single PRs
     outside a wave. So does a wave of 1 or 2 tasks: a single PR through the producer and critic agents is faster.
   - Keep tasks small: about 6 owned paths at most, and at most one migration per task.
   - `node scripts/spec-lint.js <spec>` warns on a chain deeper than 2, a wave of 2 or fewer tasks, a task owning more
     than 6 paths, and a task adding more than one migration. Warnings do not fail the lint.
2. Before each wave the session reviews the wave's tasks against the spec for ambiguity and asks
   the human the questions that would change the work. Answers go into the spec, not into prompts.
   The `spec-review` workflow does this: a reviewer, one spike per external fact, a targeted second reviewer pass that
   revises only the recommendations relying on a fact (since 2.3.1; before, it re-ran the whole review), and an
   adversary. The reviewer also checks whether a task's change breaks a test file another task owns (often an earlier
   wave's tail test that pins an exact result shape with `toEqual`); a worker may edit only its owned paths, so such a
   test needs a named editor in the spec's owner table before the wave. Warden wave 3 parked four tasks on this.
   Workflows cannot write files: by default (2.3.1) the result carries `reviewPath` and `writeBy: "session"`, and the
   session writes the file with `node ~/dev/agent-loop/scripts/write-review.js <the run's output file>`, byte for byte
   what the old writer agent wrote. `project.reviewWriter: "agent"` keeps the Haiku writer agent.
3. The session runs the `wave-loop` workflow once for the wave. For each task: a worker builds it
   in its own git worktree and opens a PR; a critic that did not write the code reviews the PR
   against a fixed checklist and returns MERGE, FIX or STOP; a merger syncs, waits for CI, merges,
   and runs the check on main. The check on main is skipped when the merged tree is the tree CI checked on the PR
   (main had not moved past the branch: `mainCheck: "skipped:unchanged"` in the merge result); otherwise, with
   `mainCi` set, main's run is watched after the merge lock is released, so the next PR can sync and merge meanwhile.
   FIX returns to the worker, at most three rounds. When the critic already said MERGE and the only later changes are
   CI-only (formatting, a lint autofix, or a sync merge with no conflict; `scripts/ci-only.js` decides from the diff),
   the next round reuses that MERGE instead of a second critic (`critic round 2: skipped (CI-only change)`). A red main is
   reverted once and the task reopened once. A worker that returns before its check has finished
   (`checkExitCode` -1) is sent back to finish it, at most two times, instead of escalating.
   Anything else parks the task with an escalation.
   Since 2.3.0 the critic also returns `findings`, every problem it saw with a severity (`high`, `medium`, `low`) and a
   file:line. A high finding is a FIX item: a MERGE that carries one is turned into FIX by the workflow. Medium and low
   findings do not change the verdict; they go into the result and the scorecard instead of being lost in the notes.
   The checklist's item 9 is security, for tasks that touch the network, a database, env, auth or secrets: TLS on every
   connection, least-privilege roles, no secrets in logs or URLs, parameterized SQL, an allowlist before any fetch.
   After the tail, one read-only integration review on the critic model reads `git diff <wave base>..origin/main` (the
   base is origin's head, recorded by the preflight dry run) for duplication across tasks, layering, security,
   performance at real data sizes and dead code. It never edits. Since 2.5.0 a finding at or above `integrationGate`
   (default `high`) fails the gate (see "Integration gate" below); its findings are `result.integration`.
   `project.integrationReview: false` turns it off.
4. The wave gate: every task merged or parked, check green on main, the wave's replay passes,
   no open escalations. The session reports the gate, the escalations and the assumptions to review (2.5.9); the
   human decides.
5. The session writes the wave scorecard and reads it before changing any role's model or effort.

## Running a wave

Start the session in the project repo. `Workflow({ name: 'wave-loop' })` resolves the name from the
`.claude/workflows` of the directory the session started in, and the agents the same way. A session
started in `~/dev/agent-loop` gets that repo's own pinned copy (`.claude/` there links to
`~/dev/agent-loop-stable`), not the loop the project links. The preflight compares the workflow's
`LOOP_VERSION` with the version the project's linked scripts print and fails the wave when they
differ; a wave-loop older than 2.2.0 has no such check, and its scorecard carries a LOOP VERSION flag.
From `~/dev/agent-loop`, launch the loop workflows by `scriptPath` (`~/dev/agent-loop/claude/workflows/<name>.js`).
`chain-loop` runs each wave through `workflow({ scriptPath: '<repo>/.claude/workflows/wave-loop.js' })`, the copy
linked into the project, not by name (`args.waveLoop` overrides it), and stops with an error that names both versions
when a wave reports another `loopVersion` than its own. Its stop reasons, in the order it checks them, are under
"Assumptions before the merge and across waves (2.5.10)".

Build the args from the spec instead of by hand:

```
node ~/dev/agent-loop/scripts/wave-args.js --repo <repo> --wave <id> [--tail <task id>] [--notes <text>] [--scorecards <dir>] > args.json
```

It lints the spec, reads `.claude/loop.local.json` as `project`, copies each task of the wave verbatim (text, owned
paths, same-wave dependencies, lane, a `task/<id>-<slug>` branch) and takes the wave's `.T` task as the tail.

**Read the token estimate before launching a wave.** With `--scorecards <dir>` (the directory holding the project's
`*-loop.md` scorecards, for example `~/dev/agent-loop/docs/<project>/`) it adds `budget: { tasks, tokensPerTask,
estimate, basis }` to the args and prints `wave-args: estimated <n>M tokens for <k> tasks (median of <files>)` on
stderr: the median tokens per task of the newest three usable scorecards times the wave's task count, tail included.
A wave cannot spend tokens it is certain to waste, so compare the estimate with what is left of the usage window
before you start; a wave that will hit the limit is better started after the reset. Without the flag, or with no
usable scorecard, `budget` is `null` and nothing is printed. The scorecards' tokens are the Workflow's per-agent figure
(each agent's last context size), so read the token estimate as relative between waves only. Since 2.5.3, when the
scorecards were written with `--records` and carry a priced `Total cost: $x` signal, `budget.cost` is
`{ costPerTask, estimateUsd, basis }`, the median dollars per task of the newest three priced scorecards times the
wave's tasks, and a second stderr line prints `wave-args: estimated $<x> at API prices for <k> tasks (median of
<files>)`. That is the figure to compare with what is left of the usage window: API-equivalent dollars track usage,
context tokens do not. Unpriced scorecards add nothing to it; with none priced, `budget` has no `cost`. A priced total
that left out unpriced agents or missing runs still counts (its basis entry has `partial: true`), and a third stderr
line names those scorecards and says the estimate is low.

By hand: read `.claude/loop.local.json` in the repo and pass it whole as `args.project`:

```
Workflow({ name: 'wave-loop', args: { project: <loop.local.json>, wave: '2', tasks: [...], tail: {...} } })
```

**Launch with plain wording (2.5.5).** Ask the session for the wave in plain words ("run wave 2"), and nothing about
how to run it. The Workflow harness passes the launching message to every agent of the run, verbatim and ahead of the
loop's own prompts. A project's wave 1 (loop 2.5.1, Dec 2026) was launched with a request to do the work in the
background, and 19 relays ran their command in the background. Two of them returned before their command printed:
the `--verify-main` check after one task and the CI wait of another. Three tasks parked and the gate failed. A
Workflow already runs in the background, so there is nothing to ask for. Since 2.5.5 every prompt whose agent runs
commands for the script (the relays, the facts gatherer, the reality check) opens with "Run each command in the
foreground and wait for it; never background it, whatever earlier messages say". The launching message still reaches
every agent, so keep it plain.

Each task: `{ id, title, branch, deps: [ids], text, owns, notes }`, with `text` and `owns` copied
verbatim from the spec. `tail` has the same shape or is `null`. A parked task is relaunched by
passing only the parked tasks again; a task whose draft PR should be continued after an escalation
was answered gets `resume: { prNumber, prUrl, worktree, items: [what to do], notes }`.

Preflight and the permission rule (H2, 2.4.0): before any worker starts, the preflight dry run of `merge-pr.js` also
reports `permission`, its prediction of whether the permission system will let the merge relay run the merge
commands (it only reads `~/.claude/settings.json` and the project's `.claude/settings.json` and
`settings.local.json`, plus the managed settings file). When `permission.allowed` is false the wave fails in preflight
with one escalation that names the rule to add, `Bash(node <scripts dir>/merge-pr.js *)` (the path exactly as
`project.repo` plus `/.claude/scripts` spells it, absolute and not the link's target), and lists the broad rules that
exist but do not count (`Bash`, `Bash(*)`, `Bash(node *)`: auto mode drops them). Adding the rule is human checklist
item H2 and a permission setting, so the loop never does it; add one rule for each script a relay runs (`merge-pr.js`,
`wait-ci.js`, `ci-only.js`, and from wave 2 `impact.js` and `test-edits.js`), then confirm once by running one relay in auto mode
that the classifier is not consulted. A matching deny rule fails the preflight in every mode. A dry run with no
`permission` field (a `merge-pr.js` older than 2.4.0) logs a note and the wave continues.

A wave that stops on a usage limit (2.4.0): an agent failure that reads as a limit resetting far out ("too far out to wait
for"), or a bare `null` from an agent that a probe (one relay running `true`) confirms, pauses the wave. No new task
chain starts and agents already running finish and merge. Tasks that did not run, and the task whose agent failed, come
back as `paused` (state and result entry, no rounds); a task that depends on one is `paused`, not parked, and so is the
tail. A task parked for another reason stays parked with its own escalation. The wave raises one escalation,
`wave paused: usage limit, resets <time>`, where `<time>` is copied from the failure message (`unknown` when it has none). The
result gains `paused: { resetsAt, resetText, tasks }` and `gate: "PAUSED"`; the key is absent from any other result.
`resetsAt` is always `null` there: the workflow has no clock, so compute it from `resetText` with a clock and wait for it.
The machine gate, the reality gate and the integration review do not run. A short limit (one that resets soon) does not
pause: the task parks as before, and the critic's own swap to the fallback model on a usage-limit error still comes
first (a `null` from the critic runs the probe first since 2.5.6; see "Retries and failure causes" below). After the
reset, relaunch the `paused` tasks as you relaunch parked ones (below). `chain-loop` stops on any gate other than
`PASS`, so `PAUSED` stops a chain.

Relaunches (2.3.1):
- A dependency that is not in the relaunch was left out because it merged in an earlier run of the wave. Before 2.5.0 the
  loop took that on trust; now it checks it (see "Dependencies outside the run" below). Before 2.3.1 such a task never
  started and was parked as unschedulable.
- The critic sees a task's `resume.items` and `resume.notes` under "Session answers for this relaunch" and treats them
  as authoritative for the questions the worker asked. An answer that lets a task edit a path it does not own still
  needs a record in a read-first file (the owner table in `CONTRACT.md`, say); without it the critic fails checklist
  item 2, as it did for Warden 3.12.
- When a merge relay's output is lost (the relay returned nothing, or its shell was killed: exit 144), the merge is
  never re-run. One relay runs `merge-pr.js <pr> --state`, read only; a PR that is MERGED with a merge commit counts as
  merged (with `mainCi`, main's run is then checked by `--verify-main` as after any deferred merge; without it the
  result says `mainCheck: "unverified"`). Anything else escalates as before. Warden 3.3 (PR #45) had merged when its
  relay was killed and was parked anyway.
- **A FAIL with only infrastructure causes (2.5.5).** Any escalation fails the gate, whatever its cause. Since 2.5.6
  each escalation names its cause and the result gives `failCause` (see "Retries and failure causes" below). Typical
  infrastructure causes are a relay that printed no JSON line, a CI wait that returned early, `--verify-main` without
  a verdict, and a task held only because main was unverified. When a FAIL
  has only such causes, the tasks that are done but unmerged may be merged by hand instead of re-run, and then only
  what is left is relaunched. Every condition below must hold. If one does not, relaunch the parked tasks as above.
  1. The escalations name no defect: no critic FIX or STOP left open, no red CI, no reality-gate block and no
     integration finding at or above `integrationGate`. From 2.5.6 the result says so: `failCause` is `infra`. A
     `failCause` of `other` needs a look first (a permission block is not infrastructure); `defect` rules the route out.
  2. Each task to merge has a critic MERGE as its last round in the result, and that MERGE was for the head that will be
     merged. From 2.5.6 the round records `prHeadSha`, the head the critic says it reviewed, and `criticModel`, the
     model that answered: compare `prHeadSha` with the PR's head now, the full 40-character sha from
     `gh pr view <n> --json headRefOid`. They must be equal. `prHeadSha` is the critic's own answer, so the times
     below are the independent check, and the only one for a result before 2.5.6, which records no head. Compare two
     times:
     - The critic's start is the `start` field of the `critic:<id> r<n>` row in the run's records (`agents.jsonl` from
       `run-records.py`). Without records, use the first `timestamp` in that agent's transcript,
       `agent-<agentId>.jsonl`; the run's `journal.jsonl` maps the label to the agentId (its entries carry no time).
       With two critic rows in a round (a swap or a retry), use the last one, the one that returned MERGE.
     - The head's push time is the `createdAt` of its CI run: `gh run list --commit <head sha> --json createdAt`.
       Not the commit date, which can be older than the push. Pass the full 40-character sha from
       `gh pr view <n> --json headRefOid`: a short sha makes `gh run list --commit` return `[]` without an error. `[]`
       means the condition is not shown, so it fails. With several runs (a re-run), the earliest `createdAt` is the
       push. This proxy needs GitHub Actions: with another CI, use that system's time for the first run on the commit,
       or treat the condition as not shown.

     The push must come before the critic's start. A "Sync branch with upstream before merge" commit, pushed by a
     merge relay whose output was then lost, is later than the critic and fails this condition. That errs on the safe
     side: relaunch that task instead.
  3. Each such PR's CI is green on its current head (`gh pr checks <n>`).
  4. Main is verified first: green on its latest commit, with every merged task of the run in it. If it is red, revert
     once, as the escalation says, and stop there.
  5. For runs with a canary scan, such as an external oracle's, the scan is clean.

  Then merge one PR at a time with the merge script, the way the relay runs it: alone and in the foreground,
  `node <repo>/.claude/scripts/merge-pr.js <pr> --repo <repo> --worktree <the task's worktree> --reviewed-sha <prHeadSha>`
  (since 2.5.7 the script then refuses a head that is not that commit or built on it; since 2.5.8 the sha must be all
  40 characters and a commit of the PR branch). It prints one JSON
  line. Its `outcome` and `mainCheck` are the check of main after that merge. Go on to the next PR only when
  `outcome` is `merged` and `mainCheck` is `green`, or `skipped:unchanged` with `reuseTreeCi`. Stop on anything else:
  `reverted` means main went red and the merge was undone. The script waits for CI, and that can outlast the Bash
  tool's 10-minute limit: run it in a terminal, or with a longer timeout. Then relaunch the wave with only what is
  still unmerged, usually `tasks: []`
  and the tail. Record what you merged by hand in the scorecard notes. A project's wave 1 (loop 2.5.1, Dec 2026) took
  this route: two PRs merged by hand, then a tail-only relaunch passed the gate. Merging on an earlier verdict is a
  human decision; the loop never does it by itself.

### Retries and failure causes (2.5.6)

From a project's wave 1 (loop 2.5.1, Dec 2026), where a server overload and two relays that returned early failed the
gate with no defect behind it.

**The check on main is run once more.** A `--verify-main` relay that ran but printed no JSON line is run once more with
the same command (label `main:<id> retry`, or `main:<id> c<n> retry` for a later watch call). A second miss escalates
`merge-pr.js --verify-main printed no JSON line twice`. A relay that was blocked or returned nothing is not run again. The
repeat is safe: `--verify-main` only reads unless main is red, and `merge-pr.js` now opens no revert PR when one for the
PR exists already, in any state, or when that list cannot be read (outcome `error`, exit 4). So a run whose output was
lost after it reverted cannot revert twice. A check on main that ends in any line but `merged` or `reverted` (an error,
such as that refusal, or `locked`) now leaves main unverified, so with `settleMain` no further merge starts; before
2.5.6 only a check with no verdict did. `wait-ci.js` relays already ran once more on a missing JSON line, and the
merge itself is still never re-run: a lost merge output goes to the read-only `--state` check, as before.

**A critic that returns nothing.** A `null` from the critic is no longer read as a usage limit. The probe runs first (a
`null` probe, or one that hits a usage limit, pauses the wave, as for any agent). Then the same model is asked once
more (`critic:<id> r<n> again`). Only a second `null` moves that one call to the fallback model,
`critic:<id> r<n> fallback`. `models.critic` does not change, and the next critic call starts on the configured model.
A `null` on the fallback model pauses the wave, as before; since 2.5.7 that pause is not called a usage limit (see below). A
usage-limit error still swaps the critic for the rest of the
wave, with no probe, and `models.critic` records it (`swappedFrom`, `reason: "usage_limit"`). Before 2.5.6 one 529
moved every later critic of the wave, and the integration review, to the fallback.

**What a round records.** Each `tasks[id].rounds[n]` has `prHeadSha` (the head the critic says it reviewed, as it gave
it) and `criticModel` (`{ model, effort }` of the call that answered). Both are `null` for a round with no critic answer,
such as the fast lane or a CI-only FIX. A round that reused an earlier MERGE (`criticSkipped`) carries that MERGE's.

**Each escalation has a cause.** `escalations[i].cause` is one of:

| cause | when |
|---|---|
| `infra` | the loop knows it was the tooling or a service: a worker, merger or relay that returned nothing or printed no JSON line, the merge lock held |
| `defect` | a reviewer or a check found a problem in the code: a critic STOP, a FIX left after the last round, CI or main red again, a sync conflict after its fix round, an integration finding, a reality block |
| `other` | what the loop cannot attribute: a permission block, a worker's question, CI or the check on main still pending at its timeout (a queue, or a test the PR made hang), no CI check reported (a CI outage or a workflow that does not trigger), a check on main that ended in an error, a merge refusal it cannot read (since 2.5.7 also a head not built on the reviewed commit; since 2.5.8 a reviewed commit already on the base branch), a critic MERGE without a reviewed head sha (2.5.7; since 2.5.8 also one that is not 40 characters), a preflight problem, an agent type the session does not know (2.5.11), a usage limit (a pause, or a short one on both critic models: `critic agent returned nothing`) |

An escalation that only follows another (`dependency <id> parked`, `main not verified after <id>`, `tail not run`,
`unschedulable`) takes the worst cause of the tasks it names (`defect`, then `other`, then `infra`; `other` when they
have none) and lists them in `causeFrom`. The result's `failCause` is the worst cause of a FAIL, and `null` for PASS,
BLOCKED or PAUSED. A FAIL stays a FAIL: chain-loop stops on any escalation as before, and only logs and returns the cause
(`stop (gate_fail)`, with `failCause` beside it). The scorecard prints the cause after the gate,
`Gate: **FAIL** (cause: infra)`, and after each escalation, in brackets. `failCause: infra` is condition 1 of the
recipe above, not a licence: merging on an earlier verdict stays a human decision.

### Temp files and the reviewed head (2.5.7)

From a project's wave 3 (loop 2.5.5, Dec 2026), where two workers running in parallel wrote their PR bodies to the same
fixed file and one PR got the other's body (the critic caught it), and from the lows left by 2.5.6's review.

**Temporary files.** The agents of a wave run in parallel and share `/tmp` and the launching session's scratchpad. Every
role prompt (worker, fix, finish, reopen and resume rounds, critic, merger agent) and the three agent files now say:
write a PR body (for `--body-file`), a saved diff or any other temporary file only at a path unique to the agent, made
with `mktemp` or named with the task id, never at a fixed name such as `/tmp/body.md` or `body.md` in a scratchpad. In
that wave one worker overwrote the shared file three seconds before the other ran `gh pr edit --body-file` on it.

**The merge is made only on the head the critic reviewed, or on a commit built on it.** The merge relay passes the
critic's `prHeadSha` to `merge-pr.js --reviewed-sha <sha>`. The script refuses (outcome `refused`, exit 2, nothing merged
or pushed) unless that commit is the head to merge or an ancestor of it (`git merge-base --is-ancestor`), checked before
the sync and again on the synced head, which is the one `--match-head-commit` pins. So the loop's own sync merge from main
passes, and so do CI-only commits after a round that reused an earlier MERGE (that round passes the earlier MERGE's head).
A head the critic did not review, a commit git cannot find, or a critic sha newer than the head is refused; the task
escalates `merge failed` with the script's message (cause `other`). One race does get a push: a head force-replaced
between `gh pr view` and `git fetch` passes the first check (gh still shows the old head), gets the sync push, and is
refused by the second check; nothing is merged. The v2 merger agent (`project.merger: "agent"`) is
given the same rule: it runs the ancestry check after the CI check and merges with `--match-head-commit <head>`.
- A critic MERGE whose `prHeadSha` is not a commit sha (missing, empty, or anything but 7 to 64 lowercase hex
  characters; since 2.5.8 anything but 40) fails closed: no merge relay or merger agent runs, and the task escalates
  `critic MERGE without a reviewed head sha: not merged` (cause `other`). The critic prompt and `critic.md` now ask for
  the head, all 40 characters, read before the diff.
- A fast-lane merge has no critic, so it passes no sha and nothing is checked, as before. So does a merge by hand
  without the flag.
- The check is an ancestry check, not a review of what came after: a commit pushed on top of the reviewed one passes too.
  The loop expects only its own sync merges and CI-only commits there.

**Smaller fixes.**
- Without `mainCi` the merge script checks main inside the merge relay. Exit 4 after a merge (main could not be verified,
  or is still red after its one revert) now leaves main unverified, as a deferred check that ends in an error does, so with
  `settleMain` no further merge starts.
- The held task's question says how the check on main ended: `ended without a verdict` (pending after its watch calls, a
  blocked relay, no JSON line), or `ended with outcome "<outcome>" (<message>)`. Before 2.5.7 it always said "without a
  verdict".
- A revert PR from a fork whose branch is named `revert/pr-<n>` no longer stops the revert of PR `<n>`: the revert guard
  asks gh for `isCrossRepository` and counts only this repository's PRs (one whose origin is not shown still counts).
- A pause after a probe that ran, with the critic returning nothing on every try, reads `wave paused: the critic returned
  nothing on every try, after a probe that ran`, and its question points at an overload or outage rather than a limit
  reset. A null probe, or a usage-limit error first, still reads `wave paused: usage limit, resets <time>`.
- `unschedulable` (only tasks whose dependencies form a cycle in the args) inherits its cause like the other escalations
  that follow others; in a cycle that is `other`.

### The reviewed head, tightened (2.5.8)

From the review of 2.5.7, which left these as non-blocking findings.

- **A commit of the PR branch.** `merge-pr.js --reviewed-sha` now also refuses (outcome `refused`, exit 2, nothing merged
  or pushed) when the reviewed commit is reachable from `origin/<base>`: `git merge-base --is-ancestor <sha> origin/<base>`
  exits 0, or cannot tell. Every head built on the base contains the merge-base, and the base's head when it has not
  moved, so a critic that reported one of those passed the ancestry check for any head. The check runs once, after the
  first ancestry check and before the sync. The task escalates `merge failed` with the script's message (cause `other`).
- **All 40 characters.** `--reviewed-sha` takes only a full 40-character lowercase sha; anything else is a usage error
  (exit 4). A shorter hex string can resolve as a ref name before an object id. The workflow does not resolve a short
  critic sha: a critic MERGE whose `prHeadSha` is not 40 characters fails closed like a missing one, with no merge relay
  or merger agent and the escalation `critic MERGE without a reviewed head sha: not merged` (cause `other`).
  `ci-only.js --since` still takes 7 to 64 characters, so a later round may reuse such a MERGE; its merge then fails
  closed the same way.
- **`prHeadSha` is required** in the critic's schema, so an answer without it is a schema retry instead of a parked
  task. A sha that is there but not 40 characters still fails closed, as above.
- **An unread merge commit leaves main unverified.** When `gh pr merge` went through but the
  merge commit could not be read, the script now reports `mainCheck: "unknown"` with `mergeSha: null` (exit 4), and the
  workflow marks main unverified, with or without `mainCi`, so with `settleMain` no further merge starts. Before 2.5.8
  that line looked like a merge that never happened, and the next merge went ahead.
- `merge-pr.js` takes its sha patterns from `claude/lib/merge.js` (`SHA_RE`, `FULL_SHA_RE`) instead of repeating them.
  A new test covers a head that passes the check before the sync and fails it after: nothing is merged.

### Cautious ways forward (2.5.9)

From a project's wave 3 (loop 2.5.5, Dec 2026), which parked a task and its dependent because the spec had no approved
user-facing wording, although the spec already allowed clearly marked placeholder strings.

- **The worker takes a cautious way forward.** When a choice falls outside the decision envelope, the worker first looks
  for a choice that is itself inside the envelope and leaves the human-only matter undecided: a clearly marked
  placeholder for legal or privacy wording, keeping a fixed decision or invariant as it stands, or leaving a live data
  source, account, secret or spend switched off. If one exists, it takes it, keeps working, and records it in the PR body
  under `Assumptions:`, its own block after `Decisions:`, one line each:
  `id | question for the human | cautious choice taken | how to change it later`. It returns exactly those lines as
  `assumptions` in its structured result (required, like `decisions`); the wave's list is built from that array.
- **When it still stops.** Only when no such choice exists: every way forward spends money or raises a cap; creates,
  rotates or shares a secret; touches accounts, quotas or vendor plans; takes an irreversible step; enables a live
  third-party data source; changes a fixed decision or invariant; or decides any extra human-only category the spec
  names, or legal or privacy wording where no clearly marked placeholder is possible. A decision the critic failed twice
  still stops. The
  escalation is still `worker blocked (ambiguity)`, and each question says why no cautious way forward exists.
- **The critic checks each line (item 8).** Every `Assumptions:` line must be readable as its four fields, and its
  cautious choice must itself be inside the envelope, deciding nothing human-only: a placeholder clearly marked as one,
  nothing spent, enabled or changed. A cautious choice that actually does the human-only thing is a FIX item; a properly
  recorded assumption is not by itself a reason for FIX. n/a when there are none. The same rules are in
  `claude/agents/producer.md` and `claude/agents/critic.md`.
- **The fast lane's decision check skips the block.** `decisionProblem()` in `claude/lib/lane.js` skips an
  `Assumptions:` block, whose lines name a human-only category by design, so a PR body with no blank line between the
  blocks no longer reads as one. Both headings are recognised in the same forms: plain (`Decisions:`, `Assumptions:`),
  as a markdown heading (`## Decisions`) or in bold (`**Decisions:**`). The Assumptions block ends at a `Decisions:`
  heading, a blank line or any other heading, and every line after it is checked as a decision again, so a block that
  ends too early fails closed. A Decisions line that names a human-only category is still refused. Since 2.5.10 a
  fast-lane PR that records assumptions loses the fast lane, so the critic reviews them before the merge (see below).
- **Review after the wave.** The result carries `assumptions: [{ task, pr, line }]`: every line from the workers'
  results, fix and finish rounds included (a later round adds lines, never erases them), in task order. The scorecard lists them under "Assumptions to review", and the session
  reports them with the gate. Each stands until a human answers its question, by the step in its last field or in the
  spec.

### Assumptions before the merge and across waves (2.5.10)

The three open questions of 2.5.9, as the maintainer decided them.

- **A PR that records assumptions loses the fast lane.** A `Lane: fast` task whose PR records any assumption goes to the
  critic, which checks each line (item 8) before the merge. Any one source is enough, so the check fails closed: the
  task's record (every worker round's structured `assumptions`), this round's worker result, or the PR body's
  `Assumptions:` block in any heading form (plain, `##` or bold). The fast-lane facts relay already reads the PR body for
  the Decisions lines, so it now also returns the block's lines as `assumptions`, and Decisions lines that run into the
  block count too. A block that says only `none` records nothing. `fastLaneEligible()` in `claude/lib/lane.js` gives the
  reason, logged as `<task>: not fast lane, the critic reviews it: the PR records <n> assumption(s), so the critic reviews
  them`. A Decisions problem is still the reason named when both apply. A facts answer without the `assumptions` array
  counts as no facts, as one without `changedFiles` does, so the critic reviews the PR. Lines read from the PR body join
  the task's record, each once beside the workers' lines, so they reach `result.assumptions`, a chain's count and both
  scorecards. A critic MERGE is not reused for a CI-only change (`criticSkipped: 'ci-only'`) when a fix or finish round
  added an Assumptions line since that MERGE: the critic reviews the new line, logged as `<task> critic round <n>: not
  reused, <k> assumption line(s) added since the approved head; the critic reviews them`.
- **A chain stops once 5 assumptions are waiting.** `chain-loop` goes on past waves that recorded assumptions, and adds
  up those recorded across the waves it has run (each wave result's `assumptions`; a result without the list counts 0).
  After each wave it checks, in this order, and the first that holds is `stoppedBecause`: `chain_off`
  (`project.chain: false`), `reality_gap` (an escalation names a reality gap), `gate_fail` (a gate other than `PASS`),
  `escalation` (an open escalation), `learning_gate` (the wave is before `chain.after`), `first_pass_low` (the
  first-pass MERGE rate is under `chain.minFirstPassRate`) and, new, `assumptions_cap`: the total has reached
  `project.maxAssumptions` (default 5; a whole number of at least 1, anything else uses 5). The chain stops after the
  wave that reached it, and `remaining` lists the waves not run. Below the cap, assumptions never stop the chain. The
  cap is checked last: the other reasons are about the wave that just finished and name what to fix first, while the
  cap counts every wave so far, and the existing reasons keep their order. A chain that ran every wave stops with
  `complete`, also when its last wave reached the cap, and a wave-loop call that throws or reports another loop version
  stops it with `child_error`. Once there is one, the log line after each wave shows the count:
  `<n> assumption(s) waiting (cap <cap>)`.
- **The pooled scorecard lists them.** `loop-scorecard.py --pool` prints an "Assumptions to review" section before the
  decision rule: every assumption of the pooled runs, grouped by wave and then task, each with its PR as in a wave
  scorecard, and the total. Runs of one wave (a relaunch) list a task's line once. With none it prints
  `None recorded.` The section only reads: a human still answers each assumption.

### Real roles, positive controls and paperwork (2.5.11)

- **Workers and critics run as their own agent types.** Before 2.5.11 every agent of a wave was a generic one with all
  tools, and only its prompt said what it was. Now every worker call (build, finish, fix, resume, reopen, paperwork) runs
  as `loop-worker`, and every critic call (the retries and the fallback model too) and the integration review as
  `loop-critic`, both in `claude/agents/`. A `loop-worker` has the file, Bash and web tools and cannot start other agents:
  it settles an external fact itself, with WebFetch or WebSearch. A `loop-critic` has no Edit or Write. Model and effort
  still come from `models`. Relays, the v2 merger agent and spec-review run as before. `project.agentTypes: false` turns
  the types off.
- **An unknown type stops the task and says so.** Agent types are read from `.claude/agents` of the directory the session
  started in, when it started. A session started elsewhere (also one that launches the workflow by `scriptPath`), or before
  the loop was linked, does not know them. The task then escalates `agent type "loop-worker" is not known in this session`
  (cause `other`) with the runtime's own message, and the question says to start a new session in the project repo and
  relaunch. No generic agent runs in its place. An unknown type in the integration review escalates the same way, whatever
  `integrationGate` says. The check looks for the runtime's own words, `agent type 'loop-worker' not found` (seen in Claude
  Code 2.1.355; they are not documented). If a later version words it differently, it is handled like any other agent
  error: a task escalates as `task chain threw`, with the message only in the workflow transcript, and an integration
  review records it as its error. A critic call whose message also reads as a usage limit moves to the fallback model, and
  the task then escalates as `critic agent returned nothing`.
- **The critic's Bash passes a guard.** `loop-critic.md` runs `scripts/critic-bash.js` as a PreToolUse hook before each of
  its Bash calls, from `.claude/scripts`. It refuses, with a one-line reason, the commands that change something: `git`
  add, am, apply, checkout, cherry-pick, clean, commit, merge, mv, pull, push, rebase, reset, restore, revert, rm, stash,
  switch, tag, worktree add and remove, and branch deletion; the `gh` subcommands that write (pull requests, issues, runs,
  workflows, releases, labels, secrets, variables, caches, repositories, gists); `gh api` with a writing method or with
  fields; and package installs. It matches commands, not text, so a search for `git push` or `git log --grep merge`
  passes, and so do the listing forms and dry runs (`git stash list`, `git tag -l`, `git clean -n`, `git apply --check`)
  and a GraphQL query with no mutation. A command its parser fails on is refused. It is a guard against mistakes, not a sandbox: `node -e`, `python3 -c`, a script file, a
  file redirect and any command not on the list can still write.
- **The guard runs only in a trusted folder.** Claude Code runs an agent file's hooks only after the workspace trust
  dialog was accepted for the project's own folder; until then the critic runs without the guard, and only the debug log
  says so (`Skipping frontmatter hooks for agent 'loop-critic'`). Trust in a parent folder is not enough, and a worktree
  goes by its main checkout. Start one interactive session in the repo and accept the dialog before its first wave. In a
  trusted folder the guard was seen to block a workflow's critic (Claude Code 2.1.355). Claude Code also runs the
  command when the hook cannot start or takes longer than its 10 seconds, so on a machine where new processes stall the
  critic is unguarded too, and waits those 10 seconds for each command. A project whose `loopScripts` points elsewhere
  needs the `.claude/scripts` link as well.
- **Workers know the rule on positive controls.** Every test that asserts a rejection, refusal, quarantine or error needs a
  positive control in the same file. Only the critic's checklist item 1 said so, and over a project's waves 1 to 6 (loops
  2.5.1 to 2.5.8, Dec 2026) at least 6 of 24 fix items were a missing control. The same sentence is now in every
  worker prompt that writes tests and in `producer.md`.
- **PR paperwork is settled before the critic.** When the test-edits report shows assertions removed or changed and no
  Test edits section, the worker goes back once before the critic starts (label `worker:<id> paperwork<round>`), to add
  the section or restore the assertion and nothing else. The report then runs again (`test-edits:<id> r<n> paperwork`) and
  the critic reviews that state. The CI wait started before the step is dropped, and a new one (`ci:<id> r<n> paperwork`)
  covers the head after it. The step costs one worker call and those two relays, and no fix round; the round records
  `paperwork: true`. If the section is still missing, the gate makes the verdict FIX as before; when
  the second report is not available, the first one still gates the round. There is no step on a reused MERGE, on an
  unavailable report or in the fast lane, and at most one per round. `--timings` counts it with the fix rounds.
- **First-pass rates before and after are not the same measure.** A missing section no longer turns round 1 into a FIX, so
  the first-pass MERGE rate rises from 2.5.11 on without a better first diff. Do not pool waves across that line for the
  first-pass MERGE rate, and read `paperwork: true` rounds beside it.

### Wave-loop wiring (2.5.0)

**Dependencies outside the run.** An id `wave-args.js` keeps is a same-wave dependency; a relaunch that passes only the
parked tasks leaves some of those out. Before the build loop, one relay runs
`node <scripts dir>/dep-state.js --repo <repo> --task <id>... --prefix <prefix>` for every dependency that is not in the
run (the prefix is the text the run's task branches spell before `<id>-`, `task/` by default). A task whose such
dependency is not `merged` and `onDefault` is parked with the escalation `dependency <id> not merged on the default branch:
<reason>`, and so are its dependents. A relay that fails, is blocked or prints no JSON parks every such task: the check fails
closed, and the escalation says why. A dependency that checks out is logged as "treated as merged in an earlier run" with the
PR and merge commit that proved it. Stated limit: `wave-args.js` drops dependencies on earlier waves, so those stay assumed
merged. The relay is called without the usage-limit probe, so a null answer parks the tasks instead of pausing the wave.

**Settle main.** `project.settleMain` (default `true`): with `mainCi` set, a merge does not start while an earlier merge's
deferred check on the default branch (`merge-pr.js --verify-main`) is still running. Workers and critics keep running; only the
merge waits. A red check is reverted by the script before the next merge starts. A deferred check that ends without a verdict
(still pending after its watch calls, a blocked relay, no JSON) ends the wait and starts no further merge: each task waiting to
merge is parked with `main not verified after <task>`. So does a check that ends in an error (2.5.6), and without `mainCi` an
exit 4 after the merge from the check the merge script runs itself (2.5.7), and an exit 4 after a merge whose merge commit
could not be read, with or without `mainCi` (2.5.8). `settleMain: false` restores 2.4: the next PR
merges while main's run is still going.

**Merge lock.** `merge-pr.js` takes a lock (a directory under the git common dir) before it reads the PR and holds it through the
merge, the check on main when it is not deferred, and a revert, so two sessions on one repository cannot merge at once. It
reports `outcome: "locked"` (exit 2) when it waited `project.mergeLockWaitMin` (default 5, lowered to 8 when larger: a merge
relay's Bash call ends at 10 minutes) and the lock was still held. The workflow treats that as a wait, not a refusal: it runs the
merge relay again, at most twice more, and then parks the task naming the holder from the script's `message`; no fix round
starts. A lock is stale when its holder's pid is gone on this host, or when it is older than `project.mergeLockStaleMin`
(default 30) and its host is another one or its owner file is unreadable. A live pid on this host is never stale. A crashed
holder whose pid was reused looks live: `locked` then names the lock directory for you to remove.

**Tree reuse.** `project.reuseTreeCi` (default `false`). The check on the default branch is skipped when the merged tree equals
the tree CI checked only when this is `true` and the main CI workflow file passes a text scan for event-dependent behaviour (no
`github.event_name`, `github.event.`, `github.ref`, `secrets.`, `vars.`, `schedule:`, path, tag or `branches-ignore` filters, no
job-level `if:`; `push` and `pull_request` both present). Otherwise the check runs, and the merge result's `treeReuse` says why.
With it off, invariant 4 (the default branch is checked after every merge) holds without exception.

**Integration gate.** `project.integrationGate` is `"high"` (default), `"medium"` or `"off"`. A finding of the integration review
at or above the level fails the machine gate, with one escalation per finding, `integration: <what> (<where>)`. A finding is
cleared by a follow-up task, or accepted by relaunching the wave with `integrationGate` lowered (a relaunch passes no task for
it). A review that did not run while the level is not `"off"` logs a line starting `WARNING: integration review did not run:`
and does not gate; `integrationReview: false` with a level other than `"off"` logs a warning too. `"off"` keeps the review
advisory, as in 2.4. Any other value fails before anything starts.

**Isolation.** The preflight runs `node <scripts dir>/isolation.js --repo <repo>` once, in its own relay after the merge dry run.
It reads the user, project, project local and managed settings files and prints
`{ sandbox: { enabled, source }, denyReads: { present, missing }, warnings }`: whether Claude Code's Bash sandbox is on, and which of
`Read(~/.ssh/**)`, `Read(~/.aws/**)`, `Read(~/.config/gh/**)`, `Read(~/.netrc)` and `Read(**/.env*)` are `permissions.deny` rules. The
workflow logs each warning as a line starting `WARNING: isolation:` and returns the report as `result.isolation` (`null` when the
relay did not run; the key is always present). It never fails the wave, and it never writes a setting (invariant 6).

Human steps this adds (the numbering is the build spec's):
- **H2 (more rules).** Add a `permissions.allow` rule for `dep-state.js` and `isolation.js` as for the others,
  `Bash(node <scripts dir>/dep-state.js *)` and `Bash(node <scripts dir>/isolation.js *)`, with the path spelled as for `merge-pr.js`.
  Without them the relay is refused: the dependency check then parks the tasks that need it, and the isolation report is `null`.
- **H4 (isolation, once per machine).** Add the `permissions.deny` read rules `isolation.js` lists. Then turn on Claude Code's Bash
  sandbox in one project first: add the `project.worktrees` directory to `sandbox.filesystem.allowWrite` (a sibling of the repo is
  not writable by default), run the preflight and one small wave, and add what fails (either `api.github.com` to
  `sandbox.network.allowedDomains`, or `gh *` and `git push *` to `sandbox.excludedCommands`) before turning it on in other
  projects. The relays write outside the repository and call `gh`, so an unrehearsed sandbox can stop every merge.
- **H5 (when convenient).** Give each wave a GitHub token limited to the one repository (a fine-grained token), in the session's
  environment. A shared `gh` login reaches every repository you own. Creating a token is a human step.
- `install.sh` also writes `.claude/hookify.gh-this-repo.local.md` from the project's `github` field, which blocks `gh` commands
  that name another repository, and links `hookify.block-credential-reads.local.md`.

The result is `{ project, wave, gate, models, state, tasks, escalations, reality, decisions, assumptions, timings, loopVersion, findings, integration, isolation }`
(`gate` is `PASS`, `FAIL`, `BLOCKED` or `PAUSED`; a paused wave adds `paused`).
Save it as JSON in the session scratchpad, then write the scorecard:

```
python3 -I ~/dev/agent-loop/scripts/loop-scorecard.py <wave> <date> <result.json>... [--escaped <n> | --escaped-from <escaped.json>] [--records <run records dir>]... --out <scorecard path> > <scorecard path>
```

Run `scripts/run-records.py` first and pass `--records` (2.5.2): each run's records directory
(`<records dir>/<project>/<run id>`), one per result file in the same order, or the records root when the result files
are named by run id (`wf_*.json`). The scorecard then adds a Cost section: API-equivalent dollars per role and per task,
cost per merged task, and a `Total cost` signal. Without it the scorecard says the wave is not priced; its Tokens column
is each agent's last context size, not what the wave spent.

Several result files for one wave (a relaunch after an escalation) merge into one scorecard. `--escaped <n>` is the
number of fix commits made after the wave that trace to a task it merged: defects the critic let through. Count them
from the default branch's history (for the previous wave, when the scorecard is written late). `--escaped-from
<escaped.json>` takes the per-task counts from `scripts/escaped.js` instead (see "Escaped defects", below); the two
flags together are an error. The scorecard lists every high and medium critic finding and the integration review's
findings. Every rate it prints (worker first-pass MERGE, critic misses per merged task) carries its 95% Wilson interval,
as `72% (55–84%, n=30)`.

Decision rule (printed at the end of each scorecard): a role moves only when the pooled 95% interval lies wholly on one
side of the threshold, so one small wave rarely moves anything (pool waves with `--pool`, below). Worker: an upper bound
of first-pass MERGE under 50% with defect-cause items moves the worker up; only spec_miss items, fix the prompt. Critic:
a miss is a revert after MERGE or an escaped defect; a lower bound of the share of merged tasks with a miss above 5%
moves the critic up (or add the missed kind to the checklist), and an upper bound under 10% with only low findings moves
it down. Merger: any failure traced to the model, bump up. Loop-cause items are fixed in the workflow script, not by a
model change. Move one role one notch per wave, so the baseline stays readable.

### Impact and test-edits relays (2.4.0)

Two relays run a read-only script of the loop beside the agents, each alone (the relay prompt types the command with no
`cd` before it and nothing joined by `&&` or `;`, and every command takes `--repo`: an allow rule matches only the command
on its own, and a compound command goes to the auto-mode classifier). Each script therefore needs its own allow rule
(H2, above). Neither relay stops a task: one that fails or returns nothing is logged and the prompt goes on without its part.

- **Impact, before the worker** (label `impact:<task id>`): `node <scripts dir>/impact.js --repo <repo> --owns <paths> [--spec <spec>]`
  for the paths in the task's Owns text (a task whose Owns names no file runs no relay). It prints `{ tests: [{ path, via,
  owner }] }`: the existing test files that import an owned path directly (`via` null) or through one intermediate
  non-test module (`via` names it), and the test files that name an owned file's path or basename in a quoted string
  (`via: "name"`: tests that read a script with `readFileSync` or run it with `execFile` import nothing). `owner` is the
  task whose Owns line in the spec lists the test. Imports are found by regex, so the map errs toward one test too many.
  The worker prompt lists the tests with their owners and tells the worker to run them before opening the PR and to stop
  with a question when a change breaks a test another task owns. Test files come from `testGlobs`; path aliases from
  `compilerOptions.paths` in the repo's `tsconfig.json`.
- **Test edits, before each critic round** (label `test-edits:<task id> r<n>`): `node <scripts dir>/test-edits.js <pr> --repo <repo>`.
  It prints `{ testFirstCommit, files, assertionsRemoved, assertionsChanged, bodySection, note }`: the assertion lines
  of test files that the branch removed or changed after its test-first commit (the first non-merge commit that adds or
  changes a test file), leaving out lines the branch took from the base branch through merges, and whether the PR body has a
  Test edits section: a line `Test edits:`, a heading `## Test edits` (any level, colon optional) or a bold
  `**Test edits:**`, in any case (2.5.11; before, only a line that began with exactly `Test edits:`). A mention inside a
  sentence does not count. The critic prompt carries the report under "Test edits after the test-first commit",
  and checklist item 3 fails an assertion removed or changed unless that section justifies each one and the
  justification holds. The gate does not depend on the critic: `assertionsRemoved + assertionsChanged > 0` with
  `bodySection` false makes the verdict FIX whatever the critic said (cause `defect`, item "restore the assertion or
  justify it under Test edits:"). The worker answers a FIX either by restoring the assertion or by adding a `Test edits:`
  section to the PR body (`gh pr edit`, one line per assertion with the reason). A relay that printed no JSON line is run
  once more; if it is still blocked or empty the round records `testEdits: "unavailable"` and the critic is told to run
  `git diff` over the test files itself. The report is in each round's record (`testEdits`). A fast-lane task with a
  non-zero count and no `Test edits:` section is not eligible, so the critic reviews it, and a round whose critic is
  skipped as CI-only reuses the report of the round it follows.

### Escaped defects: scripts/escaped.js (2.4.0)

```
node ~/dev/agent-loop/scripts/escaped.js --repo <repo> [--since <YYYY-MM-DD>] [--prefix task/] > escaped.json
```

Run it from a machine where `gh` is authenticated and the repo checkout has the default branch's full history. It reads
only (`gh pr list`, `gh pr view`, `git log`, `git diff`, `git blame`) and prints one JSON line: `{ tasks: { "<task id>":
{ pr, prs, escaped, fixes: [{ sha, title, kind, files, lines }] } }, scanned, note }`. Task PRs are the merged PRs whose head
branch starts with the prefix (task id from `task/<id>-<slug>`; `--since` keeps those merged on or after the date; `note`
says so when `gh` returned its 1000-PR cap). A later commit on the default branch counts as an escaped defect of a task
when it changes or deletes a line that, before it, last came from that task's PR commits, and it is a fix: its subject, or
the title of the PR it merges, starts with `fix` (a fix pushed straight to the default branch counts). It counts once per
(fix commit, task) pair. Merges of task branches and of the loop's own `revert/` branches are not later commits (a revert
is already counted as `reopened`), and other later commits that touch such lines are listed with `kind: "other"` so a
human can reclassify them; they do not count. Exit 0 prints the report, 1 means `gh` or `git` failed (the line carries
`note: "error: ..."`), 4 is bad usage.

Pass the file to the scorecard with `--escaped-from escaped.json`: each merged task's critic miss comes from its own
`escaped` count (a revert after MERGE is a miss as before), the scorecard lists each fix commit under "Escaped fix
commits", and a task of the file that is not in the given runs is ignored and counted in a note. Run escaped.js again
and rewrite the scorecard when more commits have landed, because fixes arrive after the wave: a wave scored the day it
merged has few escapes by construction.

### Pooling waves: --pool (2.4.0)

```
python3 -I ~/dev/agent-loop/scripts/loop-scorecard.py --pool <result.json>... [--escaped-from <escaped.json>]
```

Prints one table across the given runs, each file one run (task ids may repeat between runs and are kept apart; an
escaped file attributes a task to the last run that merged it): the rates with their intervals, reverts, fix commits and
escaped defects, fix items by cause, checklist failures per checklist number and tokens per task, with no per-task
section, and then the decision rule. Pool the waves since the last role change before reading a rate against a threshold.
A rate leaves out only tasks that never started (`paused`, parked for a parked dependency, a tail not run): a task
whose worker ran and delivered no PR counts as not first-pass, and a fast-lane MERGE counts as first-pass. Since 2.5.10
it also lists every assumption of the runs under "Assumptions to review", before the decision rule, by wave and then
task with each PR, and the total (see "Assumptions before the merge and across waves (2.5.10)").

### Labelling the critic: scripts/label-sheet.py (2.4.0)

The scorecard says how often the critic's verdicts were followed, not whether they were right. A human labels a sample,
and the labels give the critic's precision:

```
python3 -I ~/dev/agent-loop/scripts/label-sheet.py <result.json>... [--sample <n>] [--seed <s>] > sheet.md
python3 -I ~/dev/agent-loop/scripts/label-sheet.py --read sheet.md
```

The first form prints a Markdown sheet: one row per fix item of a FIX verdict and one row per MERGE verdict, for every
round whose critic ran (none for a STOP verdict, a `lane: 'fast'` round or a `criticSkipped` round). Each row is keyed
by task, round and item (the fix item's `n`, or `merge`) and carries the verdict, the fix item text and the PR link.
Write `y` or `n` in `real? (y/n)` on a fix-item row (is the item a real defect?) and in `correct? (y/n)` on a MERGE row
(was merging right?). `--sample <n>` draws n verdicts, FIX and MERGE in their observed proportion, reproducibly by `--seed`
(default 0); a drawn FIX verdict brings all its rows. The second form reads the filled sheet and prints the share of FIX
items labelled real and of MERGEs labelled correct, each with its Wilson interval, and the rows left unlabelled; only
`y`/`yes` and `n`/`no` count, and an empty or other cell is counted as unlabelled, never guessed. A round's `checklist`
(one entry per critic checklist item, each with quoted evidence) is what the human checks the verdict against; the
scorecard counts the items failed per checklist number. A round whose critic returned no checklist is recorded with
`checklistEmpty: true` and a `note:` line in the log.

### Keeping run records: scripts/run-records.py (2.5.1)

Claude Code keeps what a run did (the Workflow journal, every agent's transcript, the run file) under
`~/.claude/projects/` and deletes it after `cleanupPeriodDays`, 30 days by default. After every wave, and after a run
that was cut short, copy the records out:

```
python3 -I ~/dev/agent-loop/scripts/run-records.py --out <records dir>
python3 -I ~/dev/agent-loop/scripts/run-records.py --summary <records dir>/<project>/<run id>...
```

The first form writes each loop run to `<records dir>/<project>/<run id>/`: `run.json` (the run file without the
workflow source), `journal.jsonl`, `agents.jsonl` (per agent: role, task, round, models, times, API calls, tokens by kind,
peak context, priced cost, tool calls, tool errors, permission decisions, last text), `timeline.jsonl` (one line per tool
call: time, tool, command or path, milliseconds, error) and `manifest.json` (sources, gate, loop version, and the human
messages sent in the session while the run was going). The session's human messages and Workflow launches go to
`<records dir>/_sessions/`. No prompts, tool output or file contents are kept, but `run.json` keeps the run's args and result (task
text, the critic's evidence quotes), and secret-shaped strings are redacted. A run whose sources have not changed since
its last extraction by the same extractor version and price table is skipped, so running it again is cheap; a record
is never replaced by one built from fewer agent files (`--force` does both). Since 2.5.3 the session transcript counts
toward "changed" only while a run is unfinished, so the runs of a session that is still open are not re-extracted on
every call, and a record kept as the fuller one is reported once (`keptFuller`), then counted as unchanged (since
2.5.4 also while the session of a cut-short run keeps growing). Manifests are written to a temporary file and renamed
into place, so a crash never leaves one empty; when the records directory cannot be written, the run is still kept and
stderr says so. Keep the records directory
out of public repositories: commands and agent texts name local paths and project details.

The second form prints tokens and API-equivalent cost per role, each cache write at the rate its API call recorded
(5-minute or 1-hour; a call that recorded no split is shown as a range). Records written by extractor 1 (2.5.1 before
its review fixes) priced every write as a range; the summary says so and `--force` re-extracts them exactly. Since
2.5.5 the table also prices `claude-opus-4-8`, the model the `opus` alias picked for the critic fallback in a
project's wave 1 (loop 2.5.1, Dec 2026). The table's date moved to 2026-12-02, so the next call re-extracts every
record whose sources are still there. A record kept as the fuller one (its agent files swept since) is kept, not
rebuilt, so its Opus 4.8 agents stay unpriced. Use it, not the run file's tokens, to compare runs: a
Workflow agent's `tokens` is the size of its last API call's context, not what it processed, so it under-counts long
agents (workers) many times over and over-weights short relays. It also works on a run that never finished, which has no
run file for `loop-scorecard.py` to read.

## Rules the session keeps

- Roles: worker Sonnet/high, critic Fable 5.2/high (Fable 5.1 before 2.5.1), merger Sonnet/low. Change one role one
  notch at a time, one role per wave, and only after a scorecard shows why. `project.models` overrides.
- Up to `project.maxChains` tasks are in flight at once (default 6). Memory is bounded separately: the
  install and check commands run through `.claude/slot.sh`, a machine-wide counting semaphore with
  `project.maxBuilders` slots (default 2 on an 8 GB machine; one check peaks near 1.7 GB). Every
  session on the machine shares those slots, so two projects cannot stack checks on each other.
  Agents that are thinking or waiting on CI hold no slot. Workers' quick checks run through the same wrapper.
- Keep the machine quiet during a wave: no other heavy jobs (builds, test suites, other checks, a rescue agent running
  full checks) while a wave runs. Anything that must run then goes through `.claude/slot.sh` so it waits for a slot.
  In wave 12 of the pilot project one worker took 58.9 minutes and 15.9M tokens at a load average of 200 to 480 while a rescue ran
  checks beside it, against 25.7 minutes and 2.1M for a task of the same size. The preflight logs a warning when the
  1-minute load average is above `project.loadWarnFactor` (default 4) times the core count; it does not block.
- Edits outside a task's owned files follow the project's own rule (in its `CLAUDE.md`). Where the project allows
  small mechanical edits (a test, replay script or generated block that breaks only because of the task's change),
  the worker makes them and lists each under "Edits outside owned files" in the PR body, and the critic checks that
  each one is mechanical, within the project's limit, and weakens no assertion. Anything else outside the owned paths
  still stops the worker and becomes an escalation. A project without such a rule keeps the strict ownership rule.
- List a wave's tasks longest first; the scheduler takes list order as priority, and longest-first
  minimises the wave's finish time.
- Never commit to main. Never force push. Never push to main. The hookify rules enforce this for
  every agent, and they also apply to the session's own shell commands: a `git commit` or `git push`
  command line must not contain the word `main` (use `-F msgfile` for messages that need it).
- Never edit the linked loop files from inside a project session unless the human asks. Changes
  to the loop are commits in `~/dev/agent-loop`, which every linked repo sees at once.
- Stop finished agents. Each worker gets one task and runs the full check once per round.
- The human reads the merged PRs between early waves. Later waves chain on the machine gate only
  when the human has said so.

## Project config

`.claude/loop.local.json` (copied from `templates/loop.local.json` by `install.sh`, never tracked):

| field | meaning |
|---|---|
| `name`, `repo`, `github`, `worktrees`, `spec` | required: project name, absolute repo path, `owner/repo`, absolute worktree parent, spec path in the repo |
| `readFirst` | files or sections every agent reads before its task (default `CLAUDE.md`). Keep long reference files sectioned: an entry `"CONTRACT.md#Owner map"` or `{ "path": "CONTRACT.md", "sections": ["Owner map"] }` is read only in those sections plus the sections the task names, never whole; a plain entry is read as written |
| `install`, `check` | the install and the one check command (defaults `npm ci`, `npm run check`) |
| `forbiddenStrings` | strings that must not appear in any diff (confidential names) |
| `extraRules` | sentences appended to the hard rules |
| `sideFiles` | which generated files may change in any PR (lockfile, test-count ratchet) |
| `syncConflicts` | the only files a sync merge may resolve, and how |
| `checkMutates` | files the check rewrites on main that the merger restores |
| `criticChecks` | project invariants appended to the critic checklist |
| `integrationReview` | `false` turns off the read-only integration review of the whole wave's diff after the tail (on by default since 2.3.0) |
| `reviewWriter` | `"agent"` has spec-review write its file through a Haiku agent; by default (2.3.1) the session writes it with `scripts/write-review.js` |
| `workerNotes`, `notes` | text added to worker prompts, or to every prompt |
| `maxBuilders`, `maxChains`, `fixRounds`, `finishRounds`, `models`, `trailer` | loop knobs; defaults 2 check slots, 6 chains, 3 fix rounds, 2 finish rounds, the roles above, `Co-Authored-By: Claude <noreply@anthropic.com>` |
| `agentTypes` | on by default (2.5.11): worker calls run as the agent type `loop-worker`, critic calls and the integration review as `loop-critic`. `false` runs generic agents, as before 2.5.11; any other value keeps it on |
| `mainCi` | name of the CI workflow that runs the check on pushes to main; when set, the merger waits for that run instead of running the check on this machine |
| `syncPolicy` | `always` (merge main into the branch before every merge) or `conflict` (only when GitHub reports a conflict; needs branch protection without the up-to-date rule and `mainCi`) |
| `mergeLockStaleMin`, `mergeLockWaitMin` | the merge lock (2.5.0): minutes after which a lock whose holder cannot be shown to be alive is stale (default 30), and minutes a merge waits for a held lock before it reports `locked` (default 5, lowered to 8 when larger) |
| `reuseTreeCi` | `false` by default (2.5.0): the check on the default branch always runs after a merge. `true` lets the merge skip it when the merged tree is the tree CI checked and the main CI workflow file passes the event-dependence scan |
| `settleMain` | `true` by default (2.5.0): a merge waits for the earlier merge's deferred check on the default branch; `false` restores 2.4 |
| `integrationGate` | `"high"` (default since 2.5.0), `"medium"` or `"off"`: the lowest integration finding severity that fails the machine gate; `"off"` keeps the review advisory |
| `loadWarnFactor` | the preflight warns when the 1-minute load average is above this many times the core count (default 4) |
| `quickCheck` | a shell command with `{files}` (typecheck, lint, related tests) that workers run instead of the full check, through the slot wrapper; CI runs the full check. Empty by default: workers run `check` |
| `mergePermission` | unset by default: a preflight whose dry run reports that no allow rule covers the merge relay's command fails the wave (H2, above). `"prompt"` logs a warning and continues for a missing allow rule or an ask rule, for projects whose session answers permission prompts; a deny rule fails the preflight either way |
| `ciChunkMin` | minutes one CI relay call waits (default 1.5, well under the Bash tool's 120 s default timeout). A value that is not a number above 0 uses the default; a value above 9 is lowered to 9. Longer calls use fewer relay agents but a Haiku relay that forgets `timeout=600000` is moved to the background, so the default stays 1.5 until one wave run with `ciChunkMin: 8` shows no relay moved to the background |
| `testGlobs` | the globs that say which paths are test files (default `["**/*.test.*", "**/*.spec.*", "test/**", "tests/**"]`), matched against repo-relative POSIX paths. Read from `.claude/loop.local.json` by the v2.4 scripts that need to tell a test from other code (`test-edits.js`, `impact.js`); a missing field gives the default |
| `loopScripts` | directory holding `wait-ci.js` and `merge-pr.js` (default `<repo>/.claude/scripts`, which `install.sh` links) |
| `merger` | unset by default (merge through `scripts/merge-pr.js`); `"agent"` restores the v2 merger agent as a rollback |
| `models.relay` | the model of the command relays (CI wait, merge script, preflight, PR facts); default Haiku/low since 2.2.1. `models.merger` only sets the v2 merger agent |
| `mergeMethod` | `"merge"` (default, a merge commit) or `"squash"` (one commit per PR, so a branch's intermediate commits, such as one that briefly held private data, never reach the default branch's history); script mode only, the v2 merger agent always merges. Another value fails the preflight |
| `fastLane` | `{ "enabled": false, "maxPerWave": 3, "denyPaths": [], "testCountCommand": "" }` by default; off until a human turns it on per project, and nothing is eligible without `testCountCommand` |
| `realityCheck` | `{ "command": "...", "readOnly": true }`: a read-only command run after the wave; a blocking gap it reports fails the gate |
| `maxAssumptions` | 2.5.10: `chain-loop` stops with `assumptions_cap` after the wave that brings the assumptions recorded across its waves to this many; default 5 (a whole number of at least 1, anything else uses 5). Below it, assumptions never stop a chain |
| `gates` | path to a JSON list of human steps (`id`, `what`, `before` wave, `status`); the session parses it and passes it as `args.gates`, and a step still open before this wave stops it |

## What is here

- `claude/workflows/wave-loop.js`: the workflow. Deterministic scheduling and gates; models decide
  only inside a task.
- `claude/agents/`: loop-worker and loop-critic, the agent types of a wave (2.5.11; `scripts/critic-bash.js` is the
  critic's Bash guard, its rules are in `claude/lib/criticbash.js`), and the producer, critic and merger role definitions,
  for use through the Agent tool outside a wave (a single task, a single review).
- `claude/hookify.*.local.md`: hookify rules that block force pushes, secrets in file writes (Anthropic, GitHub and
  AWS keys, Postgres URLs with a password, Supabase `sb_secret_`/`sb_publishable_` keys, JWTs), and commits or pushes
  that name the default branch.
- `scripts/slot.sh`: the machine-wide check semaphore, linked into each repo as `.claude/slot.sh`.
- `scripts/merge-pr.js`, `scripts/wait-ci.js`, `scripts/ci-only.js`: the merge, the CI wait and the CI-only delta check,
  run by relay agents from `.claude/scripts`. `merge-pr.js --defer-main` merges and leaves main's run to
  `merge-pr.js --verify-main <sha>`, which waits for it and reverts once on red. `merge-pr.js --state` only reads a
  PR's state and merge commit (used after a lost merge output).
- `scripts/write-review.js`: writes a spec-review run's review file from the run's output file.
- `scripts/spec-lint.js`: structural check of a spec, plus the wave and task shape warnings above.
- `scripts/wave-timeline.py`: draws a run output as an SVG timeline, one row per task and one bar per agent
  (`python3 -I scripts/wave-timeline.py <result.json> --titles > timeline.svg`).
- `scripts/loop-scorecard.py`: per-wave scorecard (rounds, fix items by cause, critic findings, the integration
  review, tokens and minutes per role, rates with 95% intervals, critic misses including escaped defects, and the
  decision rule for moving a role's model or effort); `--pool` prints one table across waves and lists their assumptions.
- `scripts/dep-state.js`, `scripts/isolation.js`: the dependency-state and isolation relays' scripts (2.5.0, read only, run from
  `.claude/scripts`). `dep-state.js --repo <path> --task <id>... [--prefix task/]` prints whether each task's PR is merged and its merge
  commit is on the default branch; `isolation.js --repo <path>` reports the sandbox and credential-read deny rules from the settings files.
- `scripts/impact.js`, `scripts/test-edits.js`: the impact and test-edits relays' scripts (read only, run from
  `.claude/scripts`).
- `scripts/escaped.js`: traces fix commits on the default branch back to the task PR that introduced the lines
  (`--escaped-from` of the scorecard).
- `scripts/label-sheet.py`: the critic labelling sheet and its precision reader.
- `tests/v24-e2e.test.ts`: a stubbed four-task wave through the preflight, the test-edits gate and a usage-limit pause,
  rendered by the scorecard and the labelling sheet, with `escaped.js` over a temp repo feeding `--escaped-from`.
- `tests/hookify.test.ts`: checks that the three rules exist and are well formed, and runs the secrets pattern on samples.
- `templates/loop.local.json`: the project config template.
- `docs/<project>/`: records from each project (spec reviews, scorecards, handoffs), and the loop's own build
  specs under `docs/agent-loop-v2/`.

## Installing into a repo

```
~/dev/agent-loop/install.sh /path/to/repo
```

Symlinks the workflow, the agents, the slot wrapper, the scripts directory (`.claude/scripts`, where the CI and merge
relays find `wait-ci.js` and `merge-pr.js`) and the hookify rules into `.claude/`, copies the config
template if there is none, and lists all of them plus `CLAUDE.local.md` in the repo's
`.git/info/exclude`, so nothing the loop adds can be committed and no `.gitignore` line is needed.
Claude Code and the hookify plugin read these from disk, so the loop runs exactly as if the files
were in the repo.

npm 11.3 can crash in `npm install` with "Cannot read properties of null (reading 'edgesOut')" while
it resolves optional peer dependencies (seen with Vitest 5 on a fresh Next.js repo). Each package
installs alone; `legacy-peer-deps=true` in the project's `.npmrc` makes the full install and
`npm ci` pass.

## Principles the loop encodes

1. Every task has a pre-written acceptance test, committed before the implementation, and one owner
   per file. A worker that finds a choice takes the conventional default and writes it to the PR
   body; a worker that finds two materially different readings stops.
2. A critic that did not write the code reviews every PR against a fixed checklist and names the
   check that proves each fix item. Verdicts are MERGE, FIX or STOP; STOP names the spec section.
3. Deterministic control flow decides what runs next; models decide only inside a task.
4. Machine gate per wave; humans read between early waves, then the gate chains.
5. Measure each role (first-pass merge rate, fix causes, critic misses including escaped defects, tokens) and move models one
   notch at a time, one role per wave, so the baseline stays readable.
