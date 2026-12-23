/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/**
 * `/pr` command: thin, deterministic wrappers over `gh` and `git` for the everyday
 * pull-request lifecycle from the current branch.
 *
 *   /pr create [title...]   push the current branch and open a PR (--fill; optional title override)
 *   /pr merge [number] [method] [flags...]  merge the PR (auto-detects squash/rebase/merge from repo settings)
 *   /pr wip [number]        convert the PR to draft
 *   /pr ready [number]      mark the PR ready for review
 *   /pr rebase              rebase the current branch onto the remote default branch (agent resolves conflicts)
 *   /pr help                this help
 *
 * Everything is non-interactive: no editors, no confirm prompts. Conflict resolution during
 * `/pr rebase` is the one thing handed to the agent — semantically, with the current model.
 */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";

const execFileAsync = promisify(execFile);

export interface RunResult { stdout: string; stderr: string }
export type Run = (command: string, args: string[], opts?: { cwd?: string; timeout?: number; env?: NodeJS.ProcessEnv }) => Promise<RunResult>;

export const defaultRun: Run = async (command, args, opts = {}) => {
	const { stdout, stderr } = await execFileAsync(command, args, {
		encoding: "utf8",
		maxBuffer: 32 * 1024 * 1024,
		cwd: opts.cwd,
		timeout: opts.timeout ?? 60_000,
		env: opts.env ? { ...process.env, ...opts.env } : undefined,
	});
	return { stdout: stdout ?? "", stderr: stderr ?? "" };
};

async function gitRoot(cwd: string, run: Run): Promise<string> {
	const top = await run("git", ["-C", cwd, "rev-parse", "--show-toplevel"]).then((r) => r.stdout.trim(), () => "");
	if (!top) throw new Error(`Not inside a git repository: ${cwd}`);
	return top;
}

async function currentBranch(cwd: string, run: Run): Promise<string> {
	const branch = (await run("git", ["-C", cwd, "rev-parse", "--abbrev-ref", "HEAD"])).stdout.trim();
	if (!branch || branch === "HEAD") throw new Error("Detached HEAD; check out a branch first.");
	return branch;
}

/** Non-interactive default branch detection: gh first, then origin/HEAD, then "main". */
export async function defaultBranch(cwd: string, run: Run): Promise<string> {
	try {
		const { stdout } = await run("gh", ["repo", "view", "--json", "defaultBranchRef"], { timeout: 20_000 });
		const name = (JSON.parse(stdout) as { defaultBranchRef?: { name?: string } }).defaultBranchRef?.name;
		if (name) return name;
	} catch { /* fall through */ }
	try {
		const ref = (await run("git", ["-C", cwd, "symbolic-ref", "refs/remotes/origin/HEAD", "--short"])).stdout.trim();
		const name = ref.replace(/^origin\//, "");
		if (name) return name;
	} catch { /* fall through */ }
	return "main";
}

/** Parsed representation of a PR used across these commands. */
export interface PrInfo {
	number: number;
	title: string;
	state: string;
	isDraft: boolean;
	url: string;
	headRefName: string;
}

async function currentBranchPr(cwd: string, run: Run): Promise<PrInfo | undefined> {
	try {
		const { stdout } = await run("gh", ["pr", "view", "--json", "number,title,state,isDraft,url,headRefName"], { cwd, timeout: 20_000 });
		return JSON.parse(stdout) as PrInfo;
	} catch {
		return undefined;
	}
}

/** Resolve the target PR: the explicit number, or the current branch's PR. */
export async function resolvePr(cwd: string, run: Run, numberArg?: number): Promise<PrInfo> {
	if (numberArg !== undefined) {
		const { stdout } = await run("gh", ["pr", "view", String(numberArg), "--json", "number,title,state,isDraft,url,headRefName"], { cwd, timeout: 20_000 });
		return JSON.parse(stdout) as PrInfo;
	}
	const current = await currentBranchPr(cwd, run);
	if (!current) throw new Error("No PR for the current branch; pass a PR number explicitly.");
	return current;
}

const PR_NUMBER_RE = /^#?(\d+)$/;
export function parsePrNumber(arg: string | undefined): number | undefined {
	if (!arg) return undefined;
	const m = arg.trim().match(PR_NUMBER_RE);
	if (!m) throw new Error(`"${arg}" is not a PR number.`);
	const n = Number.parseInt(m[1], 10);
	if (!Number.isSafeInteger(n) || n <= 0) throw new Error(`"${arg}" is not a valid PR number.`);
	return n;
}

export type MergeMethod = "squash" | "rebase" | "merge";

export interface MergeArgs {
	number?: number;
	method?: MergeMethod;
	auto: boolean;
	deleteBranch: boolean;
}

/** Parse `/pr merge` arguments: [number|#number] [squash|rebase|merge] [--auto] [--delete-branch]. */
export function parseMergeArgs(args: string): MergeArgs {
	const result: MergeArgs = { auto: false, deleteBranch: false };
	for (const raw of args.split(/\s+/).filter(Boolean)) {
		const token = raw.toLowerCase();
		const method = token.replace(/^--/, "");
		if (method === "squash" || method === "rebase" || method === "merge") {
			if (result.method) throw new Error(`Multiple merge methods given: ${result.method} and ${method}.`);
			result.method = method;
			continue;
		}
		if (method === "auto") { result.auto = true; continue; }
		if (method === "delete-branch") { result.deleteBranch = true; continue; }
		try {
			const number = parsePrNumber(token);
			if (number !== undefined) {
				if (result.number !== undefined) throw new Error(`Multiple PR numbers given: ${result.number} and ${number}.`);
				result.number = number;
				continue;
			}
		} catch (error) {
			if ((error as Error).message.startsWith("Multiple PR numbers")) throw error;
		}
		throw new Error(`Unrecognized argument "${raw}"; expected a PR number, squash|rebase|merge, --auto, --delete-branch.`);
	}
	return result;
}

/** Pick the merge method from repo settings; requested always wins. squash > rebase > merge preference. */
export function chooseMergeMethod(
	allowed: { squashMergeAllowed?: boolean | null; rebaseMergeAllowed?: boolean | null; mergeCommitAllowed?: boolean | null },
	requested?: MergeMethod,
): MergeMethod {
	if (requested) return requested;
	if (allowed.squashMergeAllowed) return "squash";
	if (allowed.rebaseMergeAllowed) return "rebase";
	if (allowed.mergeCommitAllowed) return "merge";
	throw new Error("GitHub repo allows none of squash/rebase/merge merging; pass a method explicitly or check the repo settings.");
}

export interface RepoMergeSettings {
	squashMergeAllowed?: boolean | null;
	rebaseMergeAllowed?: boolean | null;
	mergeCommitAllowed?: boolean | null;
}

export async function repoMergeSettings(cwd: string, run: Run): Promise<RepoMergeSettings> {
	const { stdout } = await run("gh", ["repo", "view", "--json", "squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed"], { cwd, timeout: 20_000 });
	return JSON.parse(stdout) as RepoMergeSettings;
}

export interface CreatePrResult {
	url?: string;
	alreadyExists?: PrInfo;
}

/** Push the current branch (never --force) and open a PR; idempotent when a PR already exists. */
export async function createPr(cwd: string, run: Run, title?: string): Promise<CreatePrResult> {
	const root = await gitRoot(cwd, run);
	const branch = await currentBranch(root, run);
	const def = await defaultBranch(root, run);
	if (branch === def) throw new Error(`You are on the default branch "${def}"; create a topic branch first.`);
	const dirty = (await run("git", ["-C", root, "status", "--porcelain"])).stdout.trim();
	if (dirty) throw new Error(`Working tree is dirty; commit or stash first:\n${dirty.split("\n").slice(0, 10).join("\n")}`);

	// Push: use the branch's upstream when set, else origin, else the sole remote.
	const upstream = await run("git", ["-C", root, "rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"]).then((r) => r.stdout.trim(), () => "");
	if (upstream) {
		await run("git", ["-C", root, "push"]);
	} else {
		const remotes = (await run("git", ["-C", root, "remote"])).stdout.trim().split("\n").map((s) => s.trim()).filter(Boolean);
		const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : remotes[0];
		if (!remote) throw new Error("No git remotes configured; add one and push the branch first.");
		await run("git", ["-C", root, "push", "-u", remote, branch], { timeout: 120_000 });
	}

	// Idempotency: a PR for this branch may already exist.
	try {
		const { stdout } = await run("gh", ["pr", "list", "--head", branch, "--state", "open", "--json", "number,title,state,isDraft,url,headRefName", "--limit", "1"], { cwd: root, timeout: 20_000 });
		const existing = JSON.parse(stdout) as PrInfo[];
		if (existing.length > 0) return { alreadyExists: existing[0] };
	} catch { /* proceed to create */ }

	const args = ["pr", "create", "--fill"];
	if (title && title.trim()) args.push("--title", title.trim());
	const { stdout } = await run("gh", args, { cwd: root, timeout: 120_000 });
	const url = stdout.trim().split("\n").filter((l) => l.trim().startsWith("https://")).pop();
	return { url };
}

export interface RunPr {
	(command: string, args: string[], opts?: { cwd?: string }): Promise<RunResult>;
}

export interface MergeResult {
	merged: boolean;
	method: MergeMethod;
	repoMessage?: string;
}

export async function mergePr(cwd: string, run: Run, parsed: MergeArgs): Promise<MergeResult> {
	const root = await gitRoot(cwd, run);
	const pr = await resolvePr(root, run, parsed.number);
	if (pr.state !== "OPEN") throw new Error(`PR #${pr.number} is ${pr.state.toLowerCase()}, not open.`);
	if (pr.isDraft) throw new Error(`PR #${pr.number} is a draft; run /pr ready ${pr.number} first.`);

	const allowed = parsed.method ? {} : await repoMergeSettings(root, run);
	const method = chooseMergeMethod(allowed, parsed.method);

	const args = ["pr", "merge", String(pr.number), method === "squash" ? "--squash" : method === "rebase" ? "--rebase" : "--merge"];
	if (parsed.auto) args.push("--auto");
	if (parsed.deleteBranch) args.push("--delete-branch");
	const { stdout, stderr } = await run("gh", args, { cwd: root, timeout: 120_000 });
	return { merged: true, method, repoMessage: [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || undefined };
}

/** Convert the PR to draft (wip) or back to ready. */
export async function setDraft(cwd: string, run: Run, numberArg: number | undefined, draft: boolean): Promise<{ pr: PrInfo; message: string }> {
	const root = await gitRoot(cwd, run);
	const pr = await resolvePr(root, run, numberArg);
	const args = ["pr", "ready", String(pr.number)];
	if (draft) args.push("--undo");
	const { stdout, stderr } = await run("gh", args, { cwd: root, timeout: 60_000 });
	const message = [stdout.trim(), stderr.trim()].filter(Boolean).join("\n") || (draft ? "converted to draft" : "marked ready");
	return { pr, message };
}

export interface RebaseOutcome {
	status: "up-to-date" | "rebased" | "conflicts";
	detail: string;
	conflicts?: string[];
	autoOnto?: string;
	branch?: string;
}

/**
 * Rebase the current branch onto the remote default branch, mechanically. On conflicts the
 * rebase is left paused and control returns to the caller (which should hand off to the agent).
 */
export async function rebaseOnDefault(cwd: string, run: Run): Promise<RebaseOutcome> {
	const root = await gitRoot(cwd, run);
	const branch = await currentBranch(root, run);
	const def = await defaultBranch(root, run);
	if (branch === def) throw new Error(`You are on the default branch "${def}"; nothing to rebase.`);
	const gitDir = (await run("git", ["-C", root, "rev-parse", "--absolute-git-dir"])).stdout.trim();
	if (fs.existsSync(path.join(gitDir, "rebase-merge")) || fs.existsSync(path.join(gitDir, "rebase-apply")) || fs.existsSync(path.join(gitDir, "MERGE_HEAD"))) {
		throw new Error("A rebase or merge is already in progress; finish or abort it first.");
	}
	const dirty = (await run("git", ["-C", root, "status", "--porcelain"])).stdout.trim();
	if (dirty) throw new Error(`Working tree is dirty; commit or stash first:\n${dirty.split("\n").slice(0, 10).join("\n")}`);

	const fetch = await run("git", ["-C", root, "fetch", "origin", def], { timeout: 120_000 }).catch(() => undefined);
	if (!fetch) throw new Error(`Failed to fetch origin/${def}; cannot rebase onto it.`);

	const onto = `origin/${def}`;
	const result = await run("git", ["-C", root, "rebase", onto], { timeout: 120_000, env: { GIT_EDITOR: "true", GIT_SEQUENCE_EDITOR: "true" } })
		.then((r) => ({ ok: true as const, ...r }))
		.catch((e: { stdout?: string; stderr?: string; message?: string }) => ({ ok: false as const, stdout: e.stdout ?? "", stderr: e.stderr ?? "" }));

	if (result.ok) {
		const text = `${result.stdout}${result.stderr}`;
		if (/up to date|already up to date/i.test(text)) {
			return { status: "up-to-date", detail: `Already up to date with ${onto}.`, autoOnto: onto, branch };
		}
		return { status: "rebased", detail: text.trim() || `Rebased onto ${onto}.`, autoOnto: onto, branch };
	}

	const conflicts = (await run("git", ["-C", root, "diff", "--name-only", "--diff-filter=U"])).stdout.trim().split("\n").map((s) => s.trim()).filter(Boolean);
	if (conflicts.length === 0) {
		throw new Error(`Rebase failed without conflicted files:\n${(result.stderr || result.stdout).trim()}`);
	}
	const commits = (await run("git", ["-C", root, "log", "--oneline", `${onto}..HEAD`])).stdout.trim();
	return {
		status: "conflicts",
		conflicts,
		detail: `Rebase of ${branch} onto ${onto} is paused on conflicts in ${conflicts.length} file(s).`,
		autoOnto: onto,
		branch,
	};
}

export const PR_HELP = [
	"🔀 /pr — pull requests from the current branch, non-interactive (gh + git):",
	"",
	"/pr create [title...]     Push the current branch and open a PR (gh pr create --fill; an argument overrides the title). Idempotent: reports the existing PR instead of creating a duplicate.",
	"/pr merge [number] [method] [flags]  Merge the PR. Without a number, the current branch's PR is used. Method: squash|rebase|merge — auto-detected from repo settings (squash > rebase > merge).",
	"                          Flags: --auto (merge once requirements pass), --delete-branch (delete the head branch after merge). Never uses --admin.",
	"/pr wip [number]          Convert the PR to draft (gh pr ready --undo). Without a number, the current branch's PR is used.",
	"/pr ready [number]        Mark the PR ready for review (gh pr ready).",
	"/pr rebase                Rebase the current branch onto origin/<default-branch>. Refuses on a dirty tree or an in-progress rebase/merge; conflicts pause the rebase and are handed to the agent for semantic resolution.",
	"/pr help                  Show this help",
	"",
	"All commands are non-interactive and never force-push. Destructive history rewrites (the rebase itself) require a clean tree and your say-so to run.",
].join("\n");
