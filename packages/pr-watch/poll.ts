/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/** Poll GitHub for open PRs; create/reuse a `pr<N>` review worktree and launch a pi review agent. */

import { execFile, spawn } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import { IGNORED_BOT_LOGINS, slug, worktreePathFor, reviewTargets, type PrWatchConfig, type RepoConfig, type ReviewTarget } from "./config.ts";
import {
	acquireLock,
	loadState,
	saveState,
	stateFile,
	stateKey,
	logsDir,
	type HandledEntry,
} from "./state.ts";
import { buildReviewPrompt, shellQuote, type PrInfo } from "./prompt.ts";
import { resolvePiBin } from "./units.ts";

const execFileAsync = promisify(execFile);

export interface RunResult { stdout: string; stderr: string }
export type Run = (command: string, args: string[], opts?: { cwd?: string; timeout?: number }) => Promise<RunResult>;

export const defaultRun: Run = async (command, args, opts = {}) => {
	const { stdout, stderr } = await execFileAsync(command, args, {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		cwd: opts.cwd,
		timeout: opts.timeout ?? 60_000,
	});
	return { stdout: stdout ?? "", stderr: stderr ?? "" };
};

/** Runtime dependencies; the default hits the real systemd/tmux/Rex environment. */
export interface PollRuntime {
	run: Run;
	env: NodeJS.ProcessEnv;
	/** Detached `pi -p` launcher (headless mode). Defaults to spawn + unref with output to logFile. */
	spawnHeadless: (piBin: string, args: string[], opts: { cwd: string; logFile: string; env: NodeJS.ProcessEnv }) => void;
	piBin: string;
	now: () => number;
}

export async function defaultRuntime(): Promise<PollRuntime> {
	return {
		run: defaultRun,
		env: process.env,
		spawnHeadless: (piBin, args, { cwd, logFile, env }) => {
			fs.mkdirSync(path.dirname(logFile), { recursive: true });
			const out = fs.openSync(logFile, "a");
			const child = spawn(piBin, args, { cwd, detached: true, stdio: ["ignore", out, out], env });
			child.unref();
		},
		// Headless mode resolves pi lazily-ish: an empty piBin fails only if actually needed.
		piBin: await resolvePiBin().catch(() => ""),
		now: () => Date.now(),
	};
}

export interface PollOutcome {
	launched: Array<{ pr: number; sha: string; where: string; alias?: string; model?: string }>;
	/** PRs intentionally skipped by the ignore rules (bots, WIP/draft, ignored labels). Nothing is recorded for them, so they are picked up once un-ignored. */
	ignored: Array<{ pr: number; reason: string }>;
	skipped: number;
	errors: string[];
}

/** Normalize bot logins: "dependabot[bot]", "app/renovate" → "dependabot" / "renovate". */
export function isIgnoredBotAuthor(login: string): boolean {
	const normalized = login.trim().toLowerCase().replace(/^app\//, "").replace(/\[bot\]$/, "");
	return IGNORED_BOT_LOGINS.has(normalized);
}

const WIP_TITLE_RE = /(?:^|[\[(])\s*wip(?:\s*[\])]|\s*[:\-–—]|\s*$)/i;
export const isWipTitle = (title: string): boolean => WIP_TITLE_RE.test(title);

/**
 * Pushes made from the pr-watch-created review worktree itself must not re-trigger a review —
 * otherwise iterating on review findings from that checkout loops: every fix commit
 * opens a fresh review. The worktree's HEAD is never moved by pr-watch, so a head SHA
 * equal to the worktree's HEAD means the update originated there.
 */
export async function isPushFromReviewWorktree(repo: RepoConfig, pr: PrInfo, run: Run, alias?: string): Promise<boolean> {
	if (repo.reReviewFromReviewWorktree) return false;
	const worktreePath = worktreePathFor(repo.path, pr.number, alias);
	if (!fs.existsSync(worktreePath)) return false;
	const head = await run("git", ["-C", worktreePath, "rev-parse", "HEAD"]).then((r) => r.stdout.trim(), () => "");
	return head.length > 0 && head === pr.headRefOid;
}

/** Why this PR must not be reviewed right now, or undefined. */
export function prIgnoreReason(repo: RepoConfig, pr: PrInfo): string | undefined {
	if (repo.onlyAuthors && repo.onlyAuthors.length > 0 && !repo.onlyAuthors.includes(pr.author.trim().toLowerCase())) {
		return `author ${pr.author} is not in onlyAuthors`;
	}
	if (repo.ignoreBots && isIgnoredBotAuthor(pr.author)) return `bot author ${pr.author}`;
	if (repo.ignoreWip) {
		if (pr.isDraft) return "draft PR";
		if (isWipTitle(pr.title)) return "WIP title";
	}
	if (repo.ignoreLabels.length > 0) {
		const labels = pr.labels.map((l) => l.toLowerCase());
		const hit = repo.ignoreLabels.find((ignored) => labels.includes(ignored.toLowerCase()));
		if (hit) return `ignored label "${hit}"`;
	}
	return undefined;
}

async function listOpenPrs(repo: RepoConfig, run: Run): Promise<PrInfo[]> {
	const { stdout } = await run("gh", [
		"pr", "list", "--repo", repo.repo, "--state", "open", "--limit", "100",
		"--json", "number,title,url,headRefOid,headRefName,baseRefName,author,isCrossRepository,labels,isDraft",
	]);
	const raw = JSON.parse(stdout) as Array<Record<string, unknown>>;
	return raw.map((item) => {
		const author = item.author && typeof item.author === "object" ? String((item.author as { login?: unknown }).login ?? "unknown") : "unknown";
		const labels = Array.isArray(item.labels)
			? item.labels.map((l) => String((l as { name?: unknown })?.name ?? l)).filter(Boolean)
			: [];
		return {
			number: Number(item.number),
			title: String(item.title ?? ""),
			url: String(item.url ?? ""),
			headRefOid: String(item.headRefOid ?? ""),
			headRefName: String(item.headRefName ?? ""),
			baseRefName: String(item.baseRefName ?? ""),
			author,
			isCrossRepository: Boolean(item.isCrossRepository),
			labels,
			isDraft: Boolean(item.isDraft),
		};
	}).filter((pr) => pr.number > 0 && pr.headRefOid.length > 0);
}

async function ensureReviewWorktree(repo: RepoConfig, pr: PrInfo, run: Run, alias?: string): Promise<string> {
	const worktreePath = worktreePathFor(repo.path, pr.number, alias);
	// The PR ref is fetched regardless, so a reused checkout still gets a fresh refs/pr-watch/pr<N>.
	await run("git", ["-C", repo.path, "fetch", "--no-tags", "origin", `+refs/pull/${pr.number}/head:refs/pr-watch/pr${pr.number}`]);
	if (fs.existsSync(worktreePath)) {
		const inside = await run("git", ["-C", worktreePath, "rev-parse", "--is-inside-work-tree"]).then((r) => r.stdout.trim(), () => "");
		if (inside !== "true") {
			throw new Error(`${worktreePath} exists but is not a git worktree; inspect or remove it manually.`);
		}
		// Deliberately do not move HEAD: an agent may be reviewing in that checkout right now.
		return worktreePath;
	}
	await run("git", ["-C", repo.path, "worktree", "add", "--detach", worktreePath, `refs/pr-watch/pr${pr.number}`]);
	return worktreePath;
}

interface RexSessionList { sessions?: Array<{ session_id?: string; label?: string }> }

function normalizeSessions(parsed: unknown): Array<{ session_id?: string; label?: string }> {
	if (Array.isArray(parsed)) return parsed as Array<{ session_id?: string; label?: string }>;
	return (parsed as RexSessionList | null)?.sessions ?? [];
}

/**
 * Open the review tab in the configured Rex session when set (or $REX_SESSION),
 * otherwise reuse-or-create a dedicated `pi-pr-watch-<name>` session so review
 * tabs never land in an arbitrary "current" session.
 */
async function spawnRex(repo: RepoConfig, pr: PrInfo, worktreePath: string, prompt: string, run: Run, env: NodeJS.ProcessEnv, model: string, alias?: string): Promise<string> {
	const label = `wt:pr${pr.number}${alias ? `-${alias}` : ""}`;
	const piArgs = ["pi", "--model", model, "--name", label, prompt];
	const target = repo.rexSession ?? env.REX_SESSION;
	let base: string[];
	if (target) {
		base = ["window", "new", "-s", target, label, "--focus=false"];
	} else {
		const dedicated = `pi-pr-watch-${slug(repo.name)}`;
		let existing: string | undefined;
		try {
			const { stdout } = await run("rex", ["--autostart=false", "session", "list", "--json"], { timeout: 15_000 });
			existing = normalizeSessions(JSON.parse(stdout)).find((s) => s.label === dedicated && s.session_id)?.session_id;
		} catch {
			existing = undefined; // Fall through to creating a fresh session.
		}
		base = existing
			? ["window", "new", "-s", existing, label, "--focus=false"]
			: ["new", dedicated, "--window", label];
	}
	const { stdout: created } = await run("rex", ["--autostart=false", ...base, "-c", worktreePath, "--keep-open", "--json", "--", ...piArgs], { timeout: 20_000 });
	try {
		const parsed = JSON.parse(created) as { session_id?: string; window_id?: string };
		return parsed.session_id && parsed.window_id ? `Rex tab ${parsed.window_id} (session ${parsed.session_id})` : "Rex tab opened";
	} catch {
		return "Rex tab opened";
	}
}

async function spawnTmux(repo: RepoConfig, pr: PrInfo, worktreePath: string, prompt: string, run: Run, env: NodeJS.ProcessEnv, model: string, alias?: string): Promise<string> {
	const label = `pr${pr.number}${alias ? `-${alias}` : ""}`;
	const command = ["pi", "--model", model, "--name", `wt:${pr.number}${alias ? `-${alias}` : ""}`, prompt].map(shellQuote).join(" ");
	if (env.TMUX) {
		const { stdout } = await run("tmux", ["new-window", "-P", "-F", "#{window_id}", "-n", label, "-c", worktreePath, command]);
		return `tmux window ${stdout.trim() || label}`;
	}
	const sessions = (await run("tmux", ["list-sessions", "-F", "#{session_id}"]).then((r) => r.stdout, () => ""))
		.trim().split("\n").filter(Boolean);
	if (sessions.length > 0) {
		await run("tmux", ["new-window", "-t", sessions[0], "-n", label, "-c", worktreePath, command]);
		return `tmux window ${label} in ${sessions[0]}`;
	}
	await run("tmux", ["new-session", "-d", "-s", `pi-pr-watch-${slug(repo.name)}`, "-c", worktreePath, command]);
	return `detached tmux session pi-pr-watch-${slug(repo.name)}`;
}

function spawnHeadlessMode(runtime: PollRuntime, repo: RepoConfig, pr: PrInfo, worktreePath: string, prompt: string, logFilePath: string, model: string): string {
	if (!runtime.piBin) throw new Error("`pi` not found on PATH; cannot launch headless review (or set PI_BIN).");
	runtime.spawnHeadless(runtime.piBin, ["-p", "--no-session", "--model", model, prompt], {
		cwd: worktreePath,
		logFile: logFilePath,
		env: { ...runtime.env, PI_PR_WATCH: "1" },
	});
	return `headless pi -p (log ${logFilePath})`;
}

/** One poll cycle for a single repo. Never throws; failures land in `errors` (and on state.lastPoll). */
export async function pollRepo(repo: RepoConfig, config: PrWatchConfig, runtime: PollRuntime): Promise<PollOutcome> {
	const outcome: PollOutcome = { launched: [], ignored: [], skipped: 0, errors: [] };
	const statePath = stateFile(config.stateDir, repo.name);
	if (!repo.enabled) return outcome;

	let release: () => void;
	try {
		release = acquireLock(config.stateDir, repo.name, runtime.now());
	} catch (error) {
		return { launched: [], ignored: [], skipped: 0, errors: [(error as Error).message] };
	}
	const state = loadState(statePath);
	try {
		// Sanity-check the checkout once per poll.
		const top = await runtime.run("git", ["-C", repo.path, "rev-parse", "--show-toplevel"]);
		if (!top.stdout.trim()) throw new Error(`${repo.path} is not a git checkout.`);

		const prs = await listOpenPrs(repo, runtime.run);
		fs.mkdirSync(logsDir(config.stateDir), { recursive: true });
		for (const pr of prs) {
			const ignoreReason = prIgnoreReason(repo, pr);
			if (ignoreReason) {
				outcome.ignored.push({ pr: pr.number, reason: ignoreReason });
				continue;
			}
			for (const target of reviewTargets(repo)) {
				if (await isPushFromReviewWorktree(repo, pr, runtime.run, target.alias)) {
					outcome.ignored.push({ pr: pr.number, reason: `updated from its review worktree${target.alias ? ` (${target.alias})` : ""}` });
					continue;
				}
				const key = stateKey(pr.number, pr.headRefOid, target.alias);
				if (state.handled[key]) {
					outcome.skipped++;
					continue;
				}
				try {
					const worktreePath = await ensureReviewWorktree(repo, pr, runtime.run, target.alias);
					const where = await launchReview(repo, pr, config, runtime, target, worktreePath);
					const entry: HandledEntry = {
						pr: pr.number, sha: pr.headRefOid, at: runtime.now(),
						mode: repo.mode, worktree: worktreePath, url: pr.url, title: pr.title,
						alias: target.alias, model: target.model,
					};
					state.handled[key] = entry;
					saveState(statePath, state); // Progressive: survive a later failure.
					outcome.launched.push({ pr: pr.number, sha: pr.headRefOid.slice(0, 9), where, alias: target.alias, model: target.model });
				} catch (error) {
					const tag = target.alias ? ` (${target.alias})` : "";
					outcome.errors.push(`PR #${pr.number}${tag}: ${(error as Error).message}`);
				}
			}
		}
		state.lastPoll = outcome.errors.length === 0
			? { at: runtime.now(), ok: true, message: `${outcome.launched.length} launched, ${outcome.skipped} already handled, ${outcome.ignored.length} ignored` }
			: { at: runtime.now(), ok: false, message: outcome.errors.join("; ") };
		saveState(statePath, state);
	} catch (error) {
		const message = (error as Error).message;
		outcome.errors.push(message);
		state.lastPoll = { at: runtime.now(), ok: false, message };
		try { saveState(statePath, state); } catch { /* best effort */ }
	} finally {
		release();
	}
	return outcome;
}

async function launchReview(repo: RepoConfig, pr: PrInfo, config: PrWatchConfig, runtime: PollRuntime, target: ReviewTarget, worktreePath: string): Promise<string> {
	const prompt = buildReviewPrompt(repo, pr, worktreePath);
	const suffix = target.alias ? `-${target.alias}` : "";
	switch (repo.mode) {
		case "rex": return spawnRex(repo, pr, worktreePath, prompt, runtime.run, runtime.env, target.model, target.alias);
		case "tmux": return spawnTmux(repo, pr, worktreePath, prompt, runtime.run, runtime.env, target.model, target.alias);
		case "headless": return spawnHeadlessMode(runtime, repo, pr, worktreePath, prompt, path.join(logsDir(config.stateDir), `${slug(repo.name)}-pr${pr.number}${suffix}.log`), target.model);
	}
}
