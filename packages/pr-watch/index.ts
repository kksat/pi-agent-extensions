/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/**
 * pi PR Watch — poll GitHub repos for newly opened (or updated) PRs and start a
 * pi review agent per PR, optionally on a systemd user timer.
 *
 * Commands (`/pr-watch` with no arguments shows `list`):
 *   /pr-watch list             - configured repos, timer state, handled PRs
 *   /pr-watch install [name]   - write + enable the per-repo systemd --user timer (all enabled repos when omitted)
 *   /pr-watch uninstall [name] - disable + remove the per-repo timer
 *   /pr-watch poll [name]      - run one poll cycle now (this is what the timer invokes)
 *   /pr-watch add [repo] [name] - add the repo of the current session (worktrees resolve to the primary checkout)
 *   /pr-watch model [repo]     - interactively add a review model (from scoped models) with an alias
 *   /pr-watch unmodel [repo] [alias] - interactively remove a review model from a repo
 *   /pr-watch help             - command help
 *
 * Configuration: `<agentDir>/pr-watch.json` — see config.ts for the schema.
 * State: `<stateDir>/state-<name>.json` (default `~/.local/state/pi-pr-watch/`).
 */

import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import { getAgentDir } from "@earendil-works/pi-coding-agent";
import * as fs from "node:fs";
import * as path from "node:path";
import { isValidRepoSpec, parseGitHubRepoUrl, planAdd, planAddModel, planRemoveModel, resolveMainCheckout, resolveRemote, sanitizeName, scopedModelCandidates } from "./add.ts";
import { isValidName } from "./config.ts";
import { loadPrWatchConfig, type PrWatchConfig, type RepoConfig } from "./config.ts";
import { createPr, mergePr, parseMergeArgs, parsePrNumber, rebaseOnDefault, setDraft, PR_HELP } from "./pr.ts";
import { defaultRuntime, defaultRun, pollRepo } from "./poll.ts";
import { loadState, stateFile } from "./state.ts";
import { enableLinger, installTimer, resolvePiBin, timerState, uninstallTimer, timerUnitName } from "./units.ts";

async function handlePrRebase(ctx: ExtensionCommandContext, pi: ExtensionAPI): Promise<void> {
	const root = ctx.cwd;
	const outcome = await rebaseOnDefault(root, defaultRun);
	if (outcome.status === "up-to-date") {
		say(ctx, outcome.detail);
		return;
	}
	if (outcome.status === "rebased") {
		say(ctx, outcome.detail);
		return;
	}
	const root2 = await defaultRun("git", ["-C", root, "rev-parse", "--show-toplevel"]).then((r) => r.stdout.trim(), () => root);
	const commits = await defaultRun("git", ["-C", root2, "log", "--oneline", `${outcome.autoOnto}..HEAD`]).then((r) => r.stdout.trim(), () => "");
	const message = [
		`${outcome.detail}`,
		`Checkout (the rebase is PAUSED here): ${root2}`,
		"Conflicted files:",
		...(outcome.conflicts ?? []).map((f) => `- ${f}`),
		`Branch: ${outcome.branch ?? "(current)"}  Onto: ${outcome.autoOnto}`,
		"Commits being replayed:",
		commits || "(unknown)",
		"",
		"Instructions:",
		"1. Resolve each conflicted file semantically: understand what both sides are doing and keep both intents; do not blindly pick ours or theirs.",
		"2. git add the resolved files.",
		"3. Continue the rebase: GIT_EDITOR=true git rebase --continue (repeat for further conflicts until it finishes).",
		"4. Verify: git status (clean), git log --oneline " + outcome.autoOnto + "..HEAD",
		"Report what you resolved and how; flag anything ambiguous. Do not push.",
	].join("\n");
	if (typeof pi.sendUserMessage === "function") {
		pi.sendUserMessage(message, { deliverAs: "followUp" });
		say(ctx, `Rebase paused on ${outcome.conflicts?.length ?? "?"} conflict(s); the agent will resolve them.`);
	} else {
		say(ctx, message, "warning");
	}
}

function say(ctx: ExtensionCommandContext, message: string, level: "info" | "warning" | "error" = "info"): void {
	if (ctx.mode === "tui" || ctx.mode === "rpc") ctx.ui.notify(message, level);
	else if (level === "error") console.error(message);
	else console.log(message);
}

function pickRepos(config: PrWatchConfig, name: string | undefined, { enabledOnly }: { enabledOnly: boolean }): RepoConfig[] {
	if (name) {
		const repo = config.repos.find((r) => r.name.toLowerCase() === name.toLowerCase());
		if (!repo) throw new Error(`No repo named "${name}" in pr-watch.json (have: ${config.repos.map((r) => r.name).join(", ") || "none"}).`);
		return [repo];
	}
	return config.repos.filter((r) => !enabledOnly || r.enabled);
}

async function checkGitCheckout(repo: RepoConfig, run: (cmd: string, args: string[]) => Promise<{ stdout: string; stderr: string }>): Promise<void> {
	if (!fs.existsSync(repo.path)) throw new Error(`${repo.path} does not exist.`);
	try {
		const top = await run("git", ["-C", repo.path, "rev-parse", "--show-toplevel"]);
		if (!top.stdout.trim()) throw new Error("not a git checkout");
	} catch (error) {
		throw new Error(`${repo.path} is not a git checkout: ${(error as Error).message.split("\n")[0]}`);
	}
}

const HELP_TEXT = [
	"👀 PR Watch commands:",
	"",
	"/pr-watch                       Show this list of repos, timers and handled PRs",
	"/pr-watch list                  Configured repos, timer state, handled PRs, last poll result",
	"/pr-watch install [name]        Write + enable the per-repo systemd --user timer",
	"                                (all enabled repos when [name] is omitted). Idempotent.",
	"/pr-watch uninstall [name]      Disable + remove the per-repo timer (all configured repos when omitted)",
	"/pr-watch poll [name]           Run one poll cycle now: fetch open PRs, create/reuse pr<N> worktrees,",
	"                                launch the configured review agent (all enabled repos when omitted).",
	"                                This is what the timer invokes; safe to run by hand.",
	"/pr-watch add [owner/repo] [name]   Add the repo of the current session (a worktree session adds its",
	"                                primary checkout). Infers owner/repo from origin, else the sole remote.",
	"                                Optional [owner/repo] overrides detection; [name] overrides the id.",
	"/pr-watch model [repo]          Add a review model to a repo, picked from the scoped models; you",
	"                                choose the alias (worktree suffix pr<N>-<alias>).",
	"/pr-watch unmodel [repo] [alias]  Remove a review model from a repo (refuses to remove the last one)",
	"/pr-watch help                  Show this help",
	"",
	"Configuration: <agentDir>/pr-watch.json (repos[] with repo, path, interval, mode,",
	"post, enabled, rexSession, ignoreBots, ignoreWip, ignoreLabels, onlyAuthors, models;",
	"top-level defaults and stateDir; no bare 'model' — reviewers live in 'models').",
	"See packages/pr-watch/README.md.",
	"",
	"Each newly seen PR head SHA gets one review agent per configured model (rex tab | tmux window |",
	"detached headless pi -p). With `models`, each alias gets worktree pr<N>-<alias>.",
	"Dependabot/renovate, draft and WIP PRs, PRs outside onlyAuthors, and PRs carrying ignoreLabels are",
	"skipped (nothing recorded, so they become eligible once un-ignored).",
	"Reviews arrive as the agent's reply (headless: captured in <stateDir>/logs/). A head SHA equal to the",
	"HEAD of the PR's review worktree is never re-reviewed (no loops when iterating from it).",
	"post: true publishes via gh pr review.",
].join("\n");

/** `/pr-watch model [repo]` — interactively add a review model (picked from scoped models) with an alias. */
async function handleModel(ctx: ExtensionCommandContext, repoArg: string | undefined): Promise<void> {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
		throw new Error("/pr-watch model needs an interactive session; use the JSON config directly otherwise.");
	}
	const agentDir = getAgentDir();
	const configPath = path.join(agentDir, "pr-watch.json");
	const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;

	let repoName = repoArg;
	if (!repoName) {
		let names: string[] = [];
		try {
			names = loadPrWatchConfig(agentDir).repos.map((r) => r.name);
		} catch (error) {
			throw new Error((error as Error).message);
		}
		if (names.length === 0) throw new Error("No repos configured; run /pr-watch add first.");
		if (names.length === 1) repoName = names[0];
		else {
			const picked = await ctx.ui.select("Add the model reviewer to which repo?", names);
			if (!picked) { say(ctx, "Cancelled."); return; }
			repoName = picked;
		}
	}

	const candidates = scopedModelCandidates(agentDir, ctx.scopedModels);
	if (candidates.length === 0) {
		throw new Error("No scoped models configured (enabledModels in settings.json is empty and the session has no scoped models).");
	}
	const choice = await ctx.ui.select(`Add a review model to ${repoName}:`, candidates);
	if (!choice) { say(ctx, "Cancelled."); return; }

	const defaultAlias = sanitizeName(choice.split("/").pop()?.split(":")[0] ?? choice);
	let alias: string | undefined;
	for (let attempt = 0; attempt < 3; attempt++) {
		const input = await ctx.ui.input(`Alias for "${choice}" (worktree suffix pr<N>-<alias>):`, defaultAlias);
		if (input === undefined) { say(ctx, "Cancelled."); return; }
		alias = input.trim();
		if (!isValidName(alias)) {
			ctx.ui.notify(`Invalid alias "${alias}"; use [a-zA-Z0-9][a-zA-Z0-9_-]{0,63}.`, "warning");
			continue;
		}
		break;
	}
	if (!alias) throw new Error("No valid alias provided.");

	const plan = planAddModel({ configText: raw, repo: repoName, model: choice, alias });
	fs.writeFileSync(configPath, plan.text);

	say(ctx, [
		`Added "${plan.added.alias}" (${plan.added.model}) to ${repoName}:`,
		`  reviewers now: ${plan.targets.map((t) => `${t.alias}=${t.model}`).join(", ")}`,
		`  worktrees: pr<N>-${plan.added.alias}`,
		"The new target gets its own state key, so it reviews current PR heads on the next poll.",
	].join("\n"));
}

/** `/pr-watch unmodel [repo] [alias]` — remove a model from a repo's `models` list (refuses to remove the last one). */
async function handleUnmodel(ctx: ExtensionCommandContext, repoArg: string | undefined, aliasArg: string | undefined): Promise<void> {
	if (ctx.mode !== "tui" && ctx.mode !== "rpc") {
		throw new Error("/pr-watch unmodel needs an interactive session; edit pr-watch.json directly otherwise.");
	}
	const agentDir = getAgentDir();
	const configPath = path.join(agentDir, "pr-watch.json");
	const raw = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;

	let repoName = repoArg;
	if (!repoName) {
		let names: string[] = [];
		try {
			names = loadPrWatchConfig(agentDir).repos.map((r) => r.name);
		} catch (error) {
			throw new Error((error as Error).message);
		}
		if (names.length === 0) throw new Error("No repos configured; run /pr-watch add first.");
		if (names.length === 1) repoName = names[0];
		else {
			const picked = await ctx.ui.select("Remove a model from which repo?", names);
			if (!picked) { say(ctx, "Cancelled."); return; }
			repoName = picked;
		}
	}

	// Resolve the current models of that repo for the alias picker.
	let currentModels: Array<{ alias: string; model: string }> = [];
	try {
		const parsed = JSON.parse(raw ?? "{}") as { repos?: Array<Record<string, unknown>> };
		const entry = (parsed.repos ?? []).find((r) => String(r.name ?? "").toLowerCase() === repoName!.toLowerCase());
		if (!entry) throw new Error(`No repo named "${repoName}" in pr-watch.json.`);
		currentModels = Array.isArray(entry.models) ? (entry.models as Array<{ alias: string; model: string }>).map((m) => ({ alias: String(m.alias ?? ""), model: String(m.model ?? "") })) : [];
	} catch (error) {
		throw new Error((error as Error).message);
	}
	if (currentModels.length === 0) throw new Error(`Repo "${repoName}" has no models configured.`);

	let alias = aliasArg?.trim();
	if (!alias) {
		const picked = await ctx.ui.select(`Remove which model from ${repoName}?`, currentModels.map((m) => `${m.alias} — ${m.model}`));
		if (!picked) { say(ctx, "Cancelled."); return; }
		alias = picked.split(" ")[0];
	}

	const plan = planRemoveModel({ configText: raw, repo: repoName, alias });
	fs.writeFileSync(configPath, plan.text);
	say(ctx, [
		`Removed "${plan.removed.alias}" (${plan.removed.model}) from ${plan.repo}:`,
		`  reviewers now: ${plan.targets.map((t) => `${t.alias}=${t.model}`).join(", ")}`,
		"Its worktree and review log are kept on disk; remove with git worktree remove when you want them gone.",
	].join("\n"));
}

/** `/pr-watch add [owner/repo] [name]` — register the repo of the current session (a worktree resolves to its primary checkout). */
async function handleAdd(ctx: ExtensionCommandContext, repoArg: string | undefined, nameArg: string | undefined): Promise<void> {
	const gitRoot = await defaultRun("git", ["-C", ctx.cwd, "rev-parse", "--show-toplevel"]).then((r) => r.stdout.trim(), () => "");
	if (!gitRoot) throw new Error(`Not inside a git repository: ${ctx.cwd}`);
	const mainCheckout = await resolveMainCheckout(gitRoot, defaultRun);

	let repo = repoArg;
	let remoteNote = "";
	if (repo === undefined) {
		const remote = await resolveRemote(mainCheckout, defaultRun);
		if (!remote) {
			throw new Error("Cannot determine the GitHub remote (need `origin` or exactly one remote). Pass it explicitly: /pr-watch add owner/repo");
		}
		const parsed = parseGitHubRepoUrl(remote.url);
		if (!parsed) {
			throw new Error(`Cannot parse a GitHub repository from ${remote.name} (${remote.url}). Pass it explicitly: /pr-watch add owner/repo`);
		}
		repo = parsed;
		remoteNote = ` (from ${remote.name}: ${remote.url})`;
	} else if (!isValidRepoSpec(repo)) {
		throw new Error(`Invalid repo "${repo}"; expected owner/repo or host/owner/repo.`);
	}

	const configPath = path.join(getAgentDir(), "pr-watch.json");
	const configText = fs.existsSync(configPath) ? fs.readFileSync(configPath, "utf8") : undefined;
	const plan = planAdd({ configText, path: mainCheckout, repo, name: nameArg });
	if (plan.kind === "exists") {
		say(ctx, `Already configured as "${plan.name}" (${plan.repo}) at ${plan.path}.`);
		return;
	}
	fs.writeFileSync(configPath, plan.text);
	say(ctx, [
		`Added "${plan.name}" to ${configPath}:`,
		`  repo: ${plan.repo}${remoteNote}`,
		`  path: ${plan.path}`,
		"Interval, model, mode and the rest come from defaults (or built-in defaults); see /pr-watch help.",
		`Timer not installed yet; run /pr-watch install ${plan.name}.`,
	].join("\n"));
}

async function handleList(ctx: ExtensionCommandContext, config: PrWatchConfig): Promise<void> {
	const lines: string[] = [`Config: ${getAgentDir()}/pr-watch.json`, `State:  ${config.stateDir}`, ""];
	if (config.repos.length === 0) {
		lines.push("No repos configured. Add a \"repos\" array to pr-watch.json.");
		say(ctx, lines.join("\n"));
		return;
	}
	for (const repo of config.repos) {
		const timer = await timerState(repo.name).catch(() => ({ installed: false as const }));
		let handled = 0;
		let lastPoll = "never";
		try {
			const state = loadState(stateFile(config.stateDir, repo.name));
			handled = Object.keys(state.handled).length;
			if (state.lastPoll) {
				const status = state.lastPoll.ok ? "ok" : "failed";
				lastPoll = `${new Date(state.lastPoll.at).toISOString()} (${status}${state.lastPoll.message ? `: ${state.lastPoll.message}` : ""})`;
			}
		} catch { /* state unreadable; shown as never */ }
		lines.push(
			`${repo.name}${repo.enabled ? "" : " (disabled)"}`,
			`  repo: ${repo.repo}`,
			`  path: ${repo.path}`,
			`  every: ${repo.interval}   mode: ${repo.mode}   post: ${repo.post}${repo.rexSession ? `   rex: ${repo.rexSession}` : ""}${repo.onlyAuthors?.length ? `   onlyAuthors: ${repo.onlyAuthors.join(",")}` : ""}`,
			`  models: ${repo.models.map((m) => `${m.alias}=${m.model}`).join(", ")}`,
			timer.installed
				? `  timer: ${timerUnitName(repo.name)} — enabled ${timer.enabled}, active ${timer.active}`
				: `  timer: not installed (run /pr-watch install ${repo.name})`,
			`  handled PRs: ${handled}   last poll: ${lastPoll}`,
		);
	}
	say(ctx, lines.join("\n"));
}

async function handleInstall(ctx: ExtensionCommandContext, config: PrWatchConfig, name: string | undefined): Promise<void> {
	const targets = pickRepos(config, name, { enabledOnly: !name });
	if (targets.length === 0) {
		say(ctx, "Nothing to install: no enabled repos in pr-watch.json.", "warning");
		return;
	}
	const piBin = await resolvePiBin();
	const lines: string[] = [];
	let failures = 0;
	for (const repo of targets) {
		try {
			await checkGitCheckout(repo, defaultRun);
			const result = await installTimer(repo, piBin);
			lines.push(`✓ ${result.repo}: ${result.detail}`);
		} catch (error) {
			failures++;
			lines.push(`✗ ${repo.repo}: ${(error as Error).message}`);
		}
	}
	lines.push(await enableLinger());
	say(ctx, lines.join("\n"), failures > 0 ? "error" : "info");
	if (failures > 0 && (ctx.mode === "print" || ctx.mode === "json")) process.exitCode = 1;
}

async function handleUninstall(ctx: ExtensionCommandContext, config: PrWatchConfig, name: string | undefined): Promise<void> {
	const targets = pickRepos(config, name, { enabledOnly: false });
	const lines: string[] = [];
	let failures = 0;
	for (const repo of targets) {
		try {
			const result = await uninstallTimer(repo);
			lines.push(`✓ ${result.repo}: ${result.detail}`);
		} catch (error) {
			failures++;
			lines.push(`✗ ${repo.repo}: ${(error as Error).message}`);
		}
	}
	say(ctx, lines.join("\n"), failures > 0 ? "error" : "info");
	if (failures > 0 && (ctx.mode === "print" || ctx.mode === "json")) process.exitCode = 1;
}

async function handlePoll(ctx: ExtensionCommandContext, config: PrWatchConfig, name: string | undefined): Promise<void> {
	const targets = pickRepos(config, name, { enabledOnly: !name });
	if (targets.length === 0) {
		say(ctx, "Nothing to poll: no enabled repos in pr-watch.json.", "warning");
		return;
	}
	const runtime = await defaultRuntime();
	const lines: string[] = [];
	let failures = 0;
	for (const repo of targets) {
		const outcome = await pollRepo(repo, config, runtime);
		for (const launched of outcome.launched) {
			const tag = launched.alias ? ` [${launched.alias}]` : "";
			lines.push(`✓ ${repo.name}: PR #${launched.pr} (${launched.sha})${tag} review started — ${launched.where}`);
		}
		for (const ignored of outcome.ignored) {
			lines.push(`– ${repo.name}: PR #${ignored.pr} ignored (${ignored.reason})`);
		}
		if (outcome.launched.length === 0 && outcome.errors.length === 0) {
			lines.push(`✓ ${repo.name}: no new PRs (${outcome.skipped} already handled, ${outcome.ignored.length} ignored)`);
		}
		for (const error of outcome.errors) {
			failures++;
			lines.push(`✗ ${repo.name}: ${error}`);
		}
	}
	say(ctx, lines.join("\n"), failures > 0 ? "error" : "info");
	if (failures > 0 && (ctx.mode === "print" || ctx.mode === "json")) process.exitCode = 1;
}

export default function (pi: ExtensionAPI) {
	// Re-read on every invocation so edits to pr-watch.json apply without /reload.
	// Must never throw: pi does not catch completion errors and an exception kills the session.
	const tryConfig = (): PrWatchConfig | undefined => {
		try {
			return loadPrWatchConfig(getAgentDir());
		} catch {
			return undefined;
		}
	};
	// Throws the original loadPrWatchConfig error; the handler reports it verbatim.
	const getConfig = (): PrWatchConfig => loadPrWatchConfig(getAgentDir());

	pi.registerCommand("pr", {
		description: "Pull-request helpers for the current branch: create [title...] | merge [number] [method] [--auto] [--delete-branch] | wip [number] | ready [number] | rebase | help",
		getArgumentCompletions: async (prefix: string) => {
			const subcommands = ["create", "merge", "wip", "ready", "rebase", "help"];
			const tokens = prefix.trimStart().split(/\s+/);
			if (tokens.length <= 1) {
				const partial = (tokens[0] ?? "").toLowerCase();
				return subcommands.filter((s) => s.startsWith(partial)).map((s) => ({ value: s, label: s }));
			}
			const head = tokens[0].toLowerCase();
			if (head === "merge" && tokens.length === 2) {
				const partial = tokens[1].toLowerCase();
				return ["squash", "rebase", "merge", "--auto", "--delete-branch"]
					.filter((o) => o.startsWith(partial))
					.map((o) => ({ value: `merge ${o}`, label: o }));
			}
			return [];
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const [subRaw, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const sub = (subRaw ?? "help").toLowerCase();
			try {
				switch (sub) {
					case "create": {
						const title = rest.join(" ").trim() || undefined;
						const result = await createPr(ctx.cwd, defaultRun, title);
						if (result.alreadyExists) {
							say(ctx, `PR already exists for this branch: #${result.alreadyExists.number} ${result.alreadyExists.title} — ${result.alreadyExists.url}`);
						} else {
							say(ctx, `Created PR: ${result.url ?? "(see output above)"}`);
						}
						return;
					}
					case "merge": {
						const parsed = parseMergeArgs(rest.join(" "));
						const result = await mergePr(ctx.cwd, defaultRun, parsed);
						say(ctx, `Merged with ${result.method}${result.repoMessage ? `\n${result.repoMessage}` : ""}`);
						return;
					}
					case "wip": {
						const number = parsePrNumber(rest[0]);
						const { pr, message } = await setDraft(ctx.cwd, defaultRun, number, true);
						say(ctx, `PR #${pr.number} is now a draft. ${message}`.trim());
						return;
					}
					case "ready": {
						const number = parsePrNumber(rest[0]);
						const { pr, message } = await setDraft(ctx.cwd, defaultRun, number, false);
						say(ctx, `PR #${pr.number} is ready for review. ${message}`.trim());
						return;
					}
					case "rebase": {
						await handlePrRebase(ctx, pi);
						return;
					}
					case "help":
					case "--help":
					case "-h":
						say(ctx, PR_HELP);
						return;
					default:
						say(ctx, `Unknown /pr subcommand "${sub}".\n${PR_HELP}`, "error");
						if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
				}
			} catch (error) {
				say(ctx, (error as Error).message, "error");
				if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
			}
		},
	});

	pi.registerCommand("pr-watch", {
		description: "Watch GitHub repos for new PRs and start pi review agents: list | install [name] | uninstall [name] | poll [name] | add [owner/repo] [name] | model [repo] | unmodel [repo] [alias] | help",
		getArgumentCompletions: async (prefix: string) => {
			try {
				const tokens = prefix.trimStart().split(/\s+/);
				const subcommands = ["list", "install", "uninstall", "poll", "add", "model", "unmodel", "help"];
				const completeRepoName = (head: string) => {
					const cfg = tryConfig();
					if (!cfg) return [];
					const partial = (tokens[1] ?? "").toLowerCase();
					return cfg.repos
						.filter((repo) => repo.name.toLowerCase().startsWith(partial))
						.map((repo) => ({ value: `${head} ${repo.name}`, label: repo.name, description: repo.repo }));
				};
				if (tokens.length <= 1) {
					const partial = (tokens[0] ?? "").toLowerCase();
					return subcommands
						.filter((sub) => sub.startsWith(partial))
						.map((sub) => ({ value: sub, label: sub }));
				}
				const head = tokens[0].toLowerCase();
				if (head === "install" || head === "uninstall" || head === "poll" || head === "model" || head === "unmodel") return completeRepoName(head);
				return [];
			} catch {
				// Never propagate into pi's autocomplete pipeline.
				return [];
			}
		},
		handler: async (args: string, ctx: ExtensionCommandContext) => {
			const [subRaw, ...rest] = args.trim().split(/\s+/).filter(Boolean);
			const sub = (subRaw ?? "list").toLowerCase();
			const name = rest[0];
			let cfg: PrWatchConfig;
			try {
				cfg = getConfig();
			} catch (error) {
				say(ctx, (error as Error).message, "error");
				if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
				return;
			}
			try {
				switch (sub) {
					case "list":
						await handleList(ctx, cfg);
						return;
					case "install":
						await handleInstall(ctx, cfg, name);
						return;
					case "uninstall":
						await handleUninstall(ctx, cfg, name);
						return;
					case "poll":
						await handlePoll(ctx, cfg, name);
						return;
					case "add":
						await handleAdd(ctx, name, rest[1]);
						return;
					case "model":
						await handleModel(ctx, name);
						return;
					case "unmodel":
						await handleUnmodel(ctx, name, rest[1]);
						return;
					case "help":
					case "--help":
					case "-h":
						say(ctx, HELP_TEXT);
						return;
					default:
						say(ctx, `Unknown subcommand "${sub}". Usage: /pr-watch [list | install [name] | uninstall [name] | poll [name] | add [owner/repo] [name] | model [repo] | unmodel [repo] [alias] | help]`, "error");
						if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
				}
			} catch (error) {
				say(ctx, (error as Error).message, "error");
				if (ctx.mode === "print" || ctx.mode === "json") process.exitCode = 1;
			}
		},
	});
}
