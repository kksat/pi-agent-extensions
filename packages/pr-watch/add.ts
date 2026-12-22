/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/** `/pr-watch add` implementation: infer the repo of the current session (even inside a worktree) and register it in pr-watch.json. */

import * as fs from "node:fs";
import * as path from "node:path";
import { isValidName } from "./config.ts";

export interface RunResult { stdout: string; stderr: string }
export type Run = (command: string, args: string[], opts?: { cwd?: string; timeout?: number }) => Promise<RunResult>;

/** owner/name for github.com remotes, host/owner/name for GitHub Enterprise (gh accepts both as --repo). */
export function parseGitHubRepoUrl(url: string): string | undefined {
	const trimmed = url.trim();
	const scp = trimmed.match(/^[^/@\s]+@([^:/\s]+):([^\s]+)$/);
	let host: string;
	let pathPart: string;
	if (scp) {
		host = scp[1];
		pathPart = scp[2];
	} else {
		try {
			const parsed = new URL(trimmed);
			if (parsed.protocol !== "https:" && parsed.protocol !== "http:" && parsed.protocol !== "ssh:" && parsed.protocol !== "git:") return undefined;
			host = parsed.hostname;
			pathPart = parsed.pathname.replace(/^\//, "");
		} catch {
			return undefined;
		}
	}
	const parts = pathPart.replace(/\.git\/?$/, "").split("/").filter(Boolean);
	if (parts.length !== 2 || !parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p))) return undefined;
	const [owner, repo] = parts;
	return host === "github.com" ? `${owner}/${repo}` : `${host}/${owner}/${repo}`;
}

/** Validate `owner/repo` or `host/owner/repo`; GitHub names are case-insensitive, so keep as given. */
export function isValidRepoSpec(value: string): boolean {
	const parts = value.split("/");
	return (parts.length === 2 || parts.length === 3) && parts.every((p) => /^[A-Za-z0-9._-]+$/.test(p));
}

/** Resolve the primary checkout for `gitRoot`; `git worktree list` always names it first. */
export async function resolveMainCheckout(gitRoot: string, run: Run): Promise<string> {
	const { stdout } = await run("git", ["-C", gitRoot, "worktree", "list", "--porcelain"]);
	const line = stdout.split("\n").find((l) => l.startsWith("worktree "));
	const main = line?.slice("worktree ".length).trim();
	if (!main) throw new Error(`Cannot resolve the primary checkout for ${gitRoot}.`);
	return fs.realpathSync(main);
}

/** Remote to watch: origin, else the sole remote, else undefined. */
export async function resolveRemote(gitRoot: string, run: Run): Promise<{ url: string; name: string } | undefined> {
	try {
		const origin = await run("git", ["-C", gitRoot, "remote", "get-url", "origin"]);
		if (origin.stdout.trim()) return { url: origin.stdout.trim(), name: "origin" };
	} catch { /* no origin */ }
	const remotes = (await run("git", ["-C", gitRoot, "remote"])).stdout.trim().split("\n").map((s) => s.trim()).filter(Boolean);
	if (remotes.length !== 1) return undefined;
	const url = (await run("git", ["-C", gitRoot, "remote", "get-url", remotes[0]])).stdout.trim();
	return url ? { url, name: remotes[0] } : undefined;
}

/** realpath with a tolerant fallback for paths that don't exist (yet). */
export function safeRealpath(p: string): string {
	try { return fs.realpathSync(p); } catch { return path.resolve(p); }
}

export type PlanAddResult =
	| { kind: "added"; text: string; name: string; repo: string; path: string }
	| { kind: "exists"; name: string; repo: string; path: string };

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

const repoBaseName = (repo: string): string => repo.split("/").pop() ?? "repo";

/** Lowercase, replace what isValidName forbids. */
export function sanitizeName(value: string): string {
	return value.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 64);
}

/** Compute the updated pr-watch.json contents. Never writes; the caller does, only on "added". */
export function planAdd(
	input: { configText?: string; path: string; repo: string; name?: string },
	realpath: (p: string) => string = safeRealpath,
): PlanAddResult {
	if (!isValidRepoSpec(input.repo)) {
		throw new Error(`Invalid repo "${input.repo}"; expected owner/repo or host/owner/repo.`);
	}
	const raw = input.configText ?? "{}";
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		throw new Error(`pr-watch.json is not valid JSON; fix it before adding a repo: ${(error as Error).message}`);
	}
	if (!isObject(json)) throw new Error("pr-watch.json must contain a JSON object.");
	const config: Record<string, unknown> = json;
	const existing = Array.isArray(config.repos) ? config.repos.filter(isObject) : [];

	const checkout = realpath(input.path);
	for (const entry of existing) {
		const sameRepo = typeof entry.repo === "string" && entry.repo.toLowerCase() === input.repo.toLowerCase();
		let samePath = false;
		if (typeof entry.path === "string") {
			try { samePath = realpath(entry.path) === checkout; } catch { samePath = path.resolve(entry.path) === path.resolve(checkout); }
		}
		if (sameRepo || samePath) {
			return { kind: "exists", name: String(entry.name ?? entry.repo), repo: String(entry.repo ?? input.repo), path: checkout };
		}
	}

	const explicit = input.name?.trim();
	const taken = new Set(existing.map((entry) => String(entry.name ?? "").toLowerCase()).filter(Boolean));
	let name: string;
	if (explicit) {
		if (!isValidName(explicit)) throw new Error(`Invalid name "${explicit}"; use [a-zA-Z0-9][a-zA-Z0-9_-]{0,63}.`);
		if (taken.has(explicit.toLowerCase())) throw new Error(`Name "${explicit}" is already used in pr-watch.json; pick another.`);
		name = explicit;
	} else {
		const base = sanitizeName(repoBaseName(input.repo)) || "repo";
		name = base;
		for (let suffix = 2; taken.has(name.toLowerCase()); suffix++) name = `${base}-${suffix}`;
	}

	existing.push({ name, repo: input.repo, path: checkout });
	config.repos = existing;
	return { kind: "added", text: `${JSON.stringify(config, null, 2)}\n`, name, repo: input.repo, path: checkout };
}
