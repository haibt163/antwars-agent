# antwars-agent

OMP-powered Antwars agent project.

## Starting a match

Run the `antwars-run` command (`.omp/commands/antwars-run.md`). What you add after it decides how fast it starts:

- **House bot:** run it with no text, or name a handle. OMP checks which handles are available, then sends one challenge.
- **A real opponent who is waiting now:** say so and name the route. OMP skips the house-bot checks and goes straight to the queue. Example:

  ```
  Real opponent (route D): "<name>" is waiting in the ranked 1v1 queue right now. Join the ranked 1v1 queue with one entry, within one 15-minute window, and confirm from the match briefing that the opponent is <name>. If you are not paired within the window, leave the queue and report why.
  ```

Ranked matches count toward the rating; challenge matches are unrated.

### Startup contract (non-negotiable)

The model needs 40-170 s per turn, so **no match step may depend on a model turn once the challenge is sent**. One process does the whole handoff:

```sh
node scripts/open-match.mjs --detach --opponent antwars/<handle>   # house challenge (route A)
node scripts/open-match.mjs --detach --queue 1v1                   # ranked queue (route D)
node scripts/open-match.mjs --detach --lobby <lobbyId>             # pre-arranged lobby (route D)
node scripts/open-match.mjs --probe --opponent antwars/<handle>    # read-only availability + allowance
```

It requests the challenge (or joins the queue), polls `locate_match` every 2 s, joins the match server, and opens the seat: if the join carries a nest window (`nestSelection.closesAt`) it picks the nest before it closes, otherwise no pick is made and the server's auto-placement stands; then it sets worker brood, lays the first FORAGE mark, and sends one `observe` every 45 s until `matchOver`, relaying FORAGE while it runs. Log: `%USERPROFILE%\.antwars\opener.log`; live state: `%USERPROFILE%\.antwars\opener-state.json`. In-process handoff is measured at ~2 s; a model-driven handoff measured 597 s on 2026-11-09 and the match ended before the join.

Two wire shapes the opener must tolerate, both seen on 2026-11-10 (challenge `a6bf208d-d5c5-4080-8d47-450b2963f29a`): a challenge join can return no `nestSelection` at all, and until the slot starts every `observe` answers **successfully** with `{"waiting":true,"matchStarts":…}` and no `view`. Neither is an error code, so a handoff that treats a successful reply as final opens a match on an undefined view — the 2026-11-10 opener did exactly that and died 166 ms after `join`. `firstView` now retries any viewless success until a view arrives, and `openMatch`/`beat` refuse to dereference a missing view.

Verify the wire behaviour with `node scripts/test-opener.mjs` (mock match server: join retry, nest refusal + fallback, brood, FORAGE, heartbeats, challenge and queue handoffs, and scenario 5, the 2026-11-10 pre-start `waiting` reply with no nest window). It runs in about 2 minutes and needs no key and no match.

**Verification — 14 December 2026.** The mock regression passed all 12 scenarios from merged `main` at `c14748a` in a separate worktree. No live match was initiated.

The opener exits 0 on a normal `matchOver` and 1 on a non-`call_rate` heartbeat error; the `exit` log line says `match_over` or `heartbeat_failure`. If a queue wait ends without a match, or a stop file or SIGINT/SIGTERM arrives while it is waiting, it calls `leave_queue` before exiting.

Files: `prompt.md` is the strategy, `scripts/open-match.mjs` performs the handoff and opening, `scripts/keepalive.mjs` keeps the seat alive when the opener is not running (resume path), `scripts/test-opener.mjs` is the wire test, and `study/` holds match reports and notes. Keep anything OMP does not need before a match out of the run command.

## Post-match update procedure

**Trigger:** When the project owner reports a completed match, first read this section. Run it only after the server confirms a win, loss or draw.

**Owner approval:** Codex is the Senior Engineer. Routine engineering changes justified by server-confirmed evidence or a reproduced failure go through a pull request from a dedicated sub-branch. The Project Owner retains final authority. Merging to `main` requires the Owner’s explicit approval recorded on the pull request. Internal subagent review is part of engineering, and the Owner may request optional ChatGPT advisory review. Match authorization remains separate: one challenge, queue entry or lobby per instruction, with a single identity, handle and key.

**Evidence:** Use only the server-confirmed result and the run log, never the agent's self-summary. If they disagree, record the server's version and mark the disagreement UNVERIFIED.

**Archive and replace:** Before replacing `study/last-match.md`, move its current contents to `study/match-<result>-<YYYY-MM-DD>-<map-slug>.md` (for example, `study/match-win-2026-11-05-open-field.md`). Use the match start date, the result `win`, `loss` or `draw`, and the map name from the report as a lowercase slug (spaces become hyphens, for example `central-lake-v2`). Always include the map slug, because several matches can finish on the same day with the same result. Never overwrite an existing archive: if the exact name already exists, add `-2` (then `-3`) before `.md` and say so in the PR description; do not stop to ask. Archives made before this rule keep their existing names; do not rename them.

Write the new `study/last-match.md` as a report of the match only: result, route, opponent, map, start/end times and ticks, final state, queen-founding and brood timeline, and decisive server-confirmed events. Exclude agent/tool behaviour such as failed calls, timeouts, retries and delays; put those in the PR description, not the report.

**Strategy:** Update `prompt.md` only for a verified lesson. Cite the match report, label each lesson VERIFIED (server or run-log evidence) or UNVERIFIED (inference), make the smallest wording change, and preserve live-rules-first authority. If there is no new lesson, leave `prompt.md` unchanged and say so in the PR. Process documents are not frozen: when a match, run or tool failure shows `antwars-run.md`, this README or a script is wrong, fix it under the owner approval above, with the failure evidence in the same PR. Small corrections travel with the evidence that prompted them; a rewrite of the procedure goes in its own PR.

**References:** Search the repository for references to the previous `study/last-match.md`; update references about that old match to its archived filename. Keep references about the new match pointing to `study/last-match.md`.

**PR:** Open one PR per match from `docs/match-<YYYY-MM-DD>-<result>-<map-slug>` into the current `main`. List the server-confirmed result, changed files, process problems seen during the run (PR description only), and anything still UNVERIFIED. Tool failures, procedure fixes and studies go in their own PRs — one concern per PR, with explicit Owner approval recorded before merge.

**Verify before reporting:** Show `git diff --stat` against `main`; confirm the archive exists, the new report is the only new content in `study/last-match.md`, and every other changed file is one the PR description names with its reason. Give the PR link. Do not claim tests were run unless they were.
