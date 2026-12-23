# pi-extension-pr-watch

Two command families over GitHub PRs:

- **`/pr-watch`** — poll GitHub repos for newly opened (or updated) PRs and start a [pi](https://pi.dev) review agent for each one — optionally on a systemd user timer, so no daemon has to stay running.
- **`/pr`** — non-interactive, deterministic PR helpers for the current branch (`gh` + `git`): create, merge, wip, ready, rebase.

Every newly seen PR head SHA gets exactly one review agent. Re-pushes (new head SHA) trigger a fresh review; a PR whose head never moves is never relaunched.

Dependabot and renovate PRs, draft PRs, WIP-titled PRs, PRs carrying configured `ignoreLabels`, and PRs whose authors are outside `onlyAuthors` (when set) are skipped and never recorded. Pushes whose head SHA is the HEAD of the review worktree pr-watch created for the PR are also skipped (see “Avoiding review loops” below) — so a PR that stops being ignored (un-drafted, re-labeled) is picked up on the next poll.

## How it works

```
systemd --user timer (per repo, e.g. every 10min)
  └─ pi -p --no-session "/pr-watch poll <name>"
       ├─ gh pr list --repo <owner/name> --state open …
       ├─ for each unseen number@headSha:
       │    git fetch origin +refs/pull/<N>/head:refs/pr-watch/pr<N>
       │    git worktree add --detach <checkout>-pr<N> refs/pr-watch/pr<N>
       └─ launch pi review agent (mode: rex | tmux | headless)
```

- State lives in `~/.local/state/pi-pr-watch/state-<name>.json` (override with `stateDir`); headless review output goes to `logs/`.
- Worktrees are **detached** at the PR head. No local branches are created or moved, so delivery branches (`pr<N>`) are never clobbered. Inspect one with `git -C <checkout>-pr<N> status`, remove it with `git worktree remove <checkout>-pr<N>`.
- An existing `<checkout>-pr<N>` worktree is reused as-is (never force-moved); the review prompt points at `gh pr diff` as the full change for reference.
- The review agent treats the PR as trusted (pr-watch only watches repos you added) and replies with the review as markdown: summary, findings, questions, a “complexity vs. value” recommendation, and a verdict. If the repository ships a `pr-review` skill (e.g. `.agents/skills/pr-review` or `.pi/skills/pr-review`), the agent is told to use it; user-level/global `pr-review` skills are ignored. Headless reviews land in `logs/<name>-pr<N>.log`; in rex/tmux the review is printed in the tab.

## Install

```bash
pi install /absolute/path/to/pi-agent-extensions/packages/pr-watch
```

Or reference it from `settings.json` `packages` like the other local packages.

## Configuration

`<agentDir>/pr-watch.json` (edits apply on the next command or timer run; no reload needed):

```json
{
  "stateDir": "/home/you/.local/state/pi-pr-watch",
  "defaults": {
    "interval": "10min",
    "mode": "rex",
    "models": [{ "alias": "gemini-4-neon", "model": "google-vertex/gemini-4-neon" }],
    "post": false,
    "ignoreBots": true,
    "ignoreWip": true,
    "ignoreLabels": ["skip-review"]
  },
  "repos": [
    {
      "name": "sap_operations",
      "repo": "SAPonRHEL/sap_operations",
      "path": "/home/you/dev/sap_operations",
      "interval": "10min",
      "model": "google-vertex/gemini-4-neon",
      "mode": "rex",
      "post": false,
      "enabled": true
    }
  ]
}
```

| Field | Meaning |
|---|---|
| `stateDir` | Top-level, optional. State/locks/logs. Default `$XDG_STATE_HOME/pi-pr-watch` or `~/.local/state/pi-pr-watch`. |
| `defaults` | Top-level, optional. Per-field fallbacks for every repo. |
| `repos[].name` | Stable identifier used for unit names (`pi-pr-watch-<name>.timer`), state files, and the worktree base. Defaults to the repo name. `[a-zA-Z0-9_-]{1,64}`. |
| `repos[].repo` | `owner/name` as passed to `gh --repo`. |
| `repos[].path` | Absolute path of the main checkout. Review worktrees are created as siblings: `<dir>/<checkout>-pr<N>`. |
| `repos[].interval` | systemd time span for `OnUnitActiveSec`, e.g. `5min`, `1h`, `1d`. |
| `repos[].models` | Array of `{ "alias", "model" }` — one review agent per entry, worktrees named `pr<N>-<alias>`. See “Multiple review models”. Also available in `defaults`. Defaults to `gemini-4-neon` when neither the repo nor `defaults` sets it. |
| `repos[].mode` | `rex` (interactive pi in a Rex tab, default), `tmux` (interactive pi in tmux), or `headless` (detached `pi -p`, output to `logs/<name>-pr<N>[-<alias>].log`). |
| `repos[].post` | `true` = the review agent publishes its review via `gh pr review <N> --comment --body-file …`. `false` (default) = the review is returned as the agent's reply for a human to read and act on; nothing is posted. |
| `repos[].enabled` | `false` skips polling and is excluded from `install` without a name argument. |
| `repos[].rexSession` | Rex session to open review tabs in (e.g. `session:01…`). Defaults to `$REX_SESSION` when set, else a dedicated `pi-pr-watch-<name>` Rex session is reused or created. Also available in `defaults`. |
| `repos[].ignoreBots` | `true` (default) skips dependabot and renovate PRs (`dependabot[bot]`, `app/renovate`, … — matched case-insensitively on the base login). Also available in `defaults`. |
| `repos[].ignoreWip` | `true` (default) skips draft PRs and PRs whose title is marked WIP (`[WIP]`, `WIP:`, `wip - …`). Also available in `defaults`. |
| `repos[].ignoreLabels` | Array of labels; any PR carrying at least one is skipped. Case-insensitive. Also available in `defaults`. Example: `["skip-review", "no-ai"]`. |
| `repos[].onlyAuthors` | Array of GitHub logins; when non-empty, only PRs authored by these users are reviewed. Case-insensitive. Absent/empty = review everyone. Also available in `defaults`. Example: `["kksat"]`. |
| `repos[].reReviewFromReviewWorktree` | `false` (default): a head SHA equal to the HEAD of the review worktree for the PR is ignored — pushes made from that worktree never re-trigger a review. `true`: those pushes launch a fresh review too. Also available in `defaults`. |

Unknown fields are rejected, like `worktree.json`.

## Commands

| Command | Description |
|---|---|
| `/pr-watch` | Same as `/pr-watch list`. |
| `/pr-watch list` | Configured repos, timer state (`installed/enabled/active`), handled-PR counts, last poll result. |
| `/pr-watch install [name]` | Write `~/.config/systemd/user/pi-pr-watch-<name>.{service,timer}`, `daemon-reload`, `enable --now`. Omit `name` to install every enabled repo. Also enables loginctl linger for your user when possible. |
| `/pr-watch uninstall [name]` | `disable --now` and remove the unit files. |
| `/pr-watch poll [name]` | Run one poll cycle now. This is what the timer invokes; safe to run by hand. |
| `/pr-watch add [owner/repo] [name]` | Add the repo of the current session to pr-watch.json. A session inside a linked worktree adds its **primary checkout** (via `git worktree list`). Infers `owner/repo` from `origin`, else the sole remote; pass `owner/repo` (or `host/owner/repo` for GHE) to override. Optional `[name]` overrides the id (defaults to the sanitized repo name, de-duplicated with `-2`, `-3`, …). Interval/models/mode come from `defaults`. Idempotent: re-adding an existing repo reports it and changes nothing. |
| `/pr-watch model [repo]` | Interactively add a review model to a repo: shown a picker of the scoped models (`enabledModels` from settings.json, falling back to the session's scoped models), then asked for an alias (worktree suffix `pr<N>-<alias>`). Interactive sessions only. Duplicate aliases/models and invalid aliases are rejected. |
| `/pr-watch unmodel [repo] [alias]` | Interactively remove a review model from a repo (alias can be picked from the configured models). Refuses to remove the last one — disable the repo instead. |
| `/pr-watch help` | Command help. |

The generated service runs `pi -p --no-session "/pr-watch poll <name>"` with your interactive `PATH` captured at install time (so `gh`, `pi`, `rex`, tmux are found). Re-run `install` after moving those binaries.

## /pr commands

Operate on the current branch (or an explicit PR number) from the current checkout. Everything is non-interactive; nothing force-pushes and `--admin` is never used.

| Command | Description |
|---|---|
| `/pr create [title...]` | Push the current branch (uses its upstream when set, else `origin`/sole remote) and open a PR with `gh pr create --fill`; an argument overrides the title. Idempotent: if a PR for the branch already exists, prints it instead of creating a duplicate. Refuses on a dirty tree or the default branch. |
| `/pr merge [number] [method] [flags]` | Merge the PR (current branch's PR when no number). Method `squash`/`rebase`/`merge` auto-detected from repo settings (squash > rebase > merge). Flags: `--auto` (merge once requirements pass), `--delete-branch`. Refuses on closed/merged or draft PRs. Never uses `--admin`. |
| `/pr wip [number]` | Convert the PR to draft (`gh pr ready --undo`). Without a number, the current branch's PR. |
| `/pr ready [number]` | Mark the PR ready for review (`gh pr ready`). |
| `/pr rebase` | Rebase the current branch onto `origin/<default-branch>` (default branch via `gh repo view`). Refuses on a dirty tree or an in-progress rebase/merge. A clean rebase is mechanical; conflicts pause the rebase and are handed to the agent (followUp message) for semantic resolution with the current model. |
| `/pr help` | Command help. |

## Notes and caveats

- This workflow requires `gh` (authenticated) and network access. Reviews from fork PRs (`isCrossRepository`) work the same — the diff is fetched fresh from GitHub.
- Re-running `/pr-watch poll` while one is in flight is refused via a lock file (stale after 60 minutes).
- Ignored PRs are reported as `PR #N ignored (<reason>)` and are not written to state — un-drafting or re-labeling a PR makes it eligible again. To silence a permanently ignored class of PRs, set `ignoreBots`/`ignoreWip` to `false` or add `ignoreLabels` per repo or in `defaults`.

## Multiple review models

Add a `models` array to review each PR with several models — one review agent (and one worktree) per entry:

```json
{
  "repos": [
    {
      "name": "sap_operations",
      "repo": "SAPonRHEL/sap_operations",
      "path": "/home/you/dev/sap_operations",
      "models": [
        { "alias": "neon", "model": "google-vertex/gemini-4-neon" },
        { "alias": "glm",  "model": "enmaas/rits/zai-org/glm-5-3" },
        { "alias": "astra", "model": "azure/gpt-6.3-astra" }
      ]
    }
  ]
}
```

- Worktrees are `<checkout>-pr<N>-<alias>` (`sap_operations-pr173-neon`, `…-pr173-glm`, …); Rex/tmux tabs are `wt:pr<N>-<alias>`; headless logs are `logs/<name>-pr<N>-<alias>.log`.
- Every reviewer is an alias in `models`; there is no bare single-model mode. When neither the repo nor `defaults` configures `models`, the fallback is `gemini-4-neon` (alias `gemini-4-neon`).
- `models` can also be set in `defaults`.
- State is keyed per `number@headSha@alias`; the same push re-launches nothing for models that already reviewed that SHA, and each model re-reviews independently. Existing state written by the old bare-`model` releases (`number@headSha`) is not migrated — those PRs are reviewed once more under the aliased keys, then dedupe normally.
- The worktree-push skip applies per alias: a push made from `…-pr173-glm` does not re-trigger the glm review, while neon still re-reviews it.
- All targets share `mode`, `post`, `rexSession`, `onlyAuthors`, `ignoreLabels`, `ignoreBots`, `ignoreWip`. Per-model modes/posts are intentionally not a thing — keep models as plain reviewers.
- Aliases: `[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}`, unique per repo/defaults entry (case-insensitive).

## Avoiding review loops

Each new head SHA triggers exactly one review — and the review worktree (`<checkout>-pr<N>`) is detached precisely so it never clobbers delivery branches. But if you iterate on review findings **from inside the review worktree**, every fix commit is a new head SHA, and without a guard pr-watch would launch a fresh review for each one. To prevent that loop, pr-watch never re-reviews an update whose head SHA equals the HEAD of the PR's review worktree (pr-watch never moves that HEAD — equality means you committed and pushed from there). Those pushes are reported as `ignored (updated from its review worktree)` and never recorded.

- Pushes made from any other checkout (including your normal delivery worktree) still re-trigger a review, as expected.
- To re-review after a push made from the review worktree: set `reReviewFromReviewWorktree: true` per repo or in `defaults`, or push the same commits from another checkout. The review prompt stays anchored to `gh pr diff`, so a re-review always sees the current diff.
- Existing review tabs are left alone — pr-watch never closes them.
- Worktrees are intentionally detached; nothing ever force-pushes, resets, or deletes branches. The state file is the only mutable record.
- PR worktrees do not appear in `/worktree list` (the extension manages none of its checkouts); remove them with plain `git worktree remove`.
- `post: true` posts a public review comment from your account. Keep it `false` until you trust the model's output.
- Rex tabs land in `rexSession` when set. Without it, a dedicated `pi-pr-watch-<name>` session accumulates the review tabs, which keeps them out of your working session.
- `/pr-watch add`, `/pr-watch model` and `/pr-watch unmodel` read and rewrite `pr-watch.json` faithfully, but only after it parses as JSON — a broken config is reported, never clobbered.
- `/pr-watch model` picks from `enabledModels` in `settings.json` (resolved patterns exactly as `pi --model` accepts them, including `:thinking` suffixes); if that list is empty it falls back to the session's scoped models.
- Migrate a bare `model` in an older config by hand: move it into `models` as `{ "alias": "<short-name>", "model": "<its value>" }`, then delete the `model` key (it is rejected as an unknown option now). Your live config at `~/.pi/agent/pr-watch.json` was migrated automatically.
- systemd timers with `Persistent=true` catch up after sleep/downtime; `RandomizedDelaySec=20` smears the load.

## Tests

```bash
node --experimental-strip-types --test packages/pr-watch/test.ts
```
