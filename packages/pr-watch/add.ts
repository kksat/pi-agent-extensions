/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/** `/pr-watch add` implementation: infer the repo of the current session (even inside a worktree) and register it in pr-watch.json. */

import * as fs from "node:fs";
import * as path from "node:path";
import { isValidName } from "./config.ts";
import type { ReviewModel } from "./config.ts";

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

/** Candidate model patterns for the interactive picker: enabledModels from settings.json, else the session's scoped models. */
export function scopedModelCandidates(
	agentDir: string,
	scoped?: ReadonlyArray<{ model?: { provider?: string; id?: string } }>,
): string[] {
	try {
		const settings = JSON.parse(fs.readFileSync(path.join(agentDir, "settings.json"), "utf8")) as { enabledModels?: unknown };
		const enabled = Array.isArray(settings.enabledModels) ? settings.enabledModels : [];
		const patterns = [...new Set(enabled.filter((p): p is string => typeof p === "string" && p.trim().length > 0).map((p) => p.trim()))];
		if (patterns.length > 0) return patterns;
	} catch {
		// fall back to the session snapshot below
	}
	const seen = new Set<string>();
	for (const sm of scoped ?? []) {
		const provider = sm?.model?.provider;
		const id = sm?.model?.id;
		if (provider && id) seen.add(`${provider}/${id}`);
	}
	return [...seen];
}

export type PlanAddModelResult =
	| { kind: "added"; text: string; repo: string; added: ReviewModel; targets: ReviewModel[] };

/**
 * Add a model to a repo's `models` list. The repo's configured `models` list is required in
 * the effective config (defaults apply); a missing list here means the repo uses the implicit
 * fallback, which is written out explicitly on first modification.
 */
export function planAddModel(
	input: { configText?: string; repo: string; model: string; alias: string },
): PlanAddModelResult {
	const model = input.model.trim();
	if (!model) throw new Error("Model must be a non-empty string.");
	const alias = input.alias.trim();
	if (!isValidName(alias)) throw new Error(`Invalid alias "${alias}"; use [a-zA-Z0-9][a-zA-Z0-9_-]{0,63}.`);

	const raw = input.configText ?? "{}";
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		throw new Error(`pr-watch.json is not valid JSON; fix it before adding a model: ${(error as Error).message}`);
	}
	if (!isObject(json)) throw new Error("pr-watch.json must contain a JSON object.");
	const config = json as Record<string, unknown>;
	const repos = Array.isArray(config.repos) ? config.repos.filter(isObject) : [];
	const entry = repos.find((r) => String(r.name ?? "").toLowerCase() === input.repo.toLowerCase());
	if (!entry) {
		throw new Error(`No repo named "${input.repo}" in pr-watch.json (have: ${repos.map((r) => String(r.name ?? "?")).join(", ") || "none"}).`);
	}

	const models = Array.isArray(entry.models)
		? (entry.models as unknown[]).filter(isObject).map((m) => ({ alias: String(m.alias ?? ""), model: String(m.model ?? "") }))
		: [];

	if (models.some((m) => m.alias.toLowerCase() === alias.toLowerCase())) {
		throw new Error(`Alias "${alias}" is already used in "${entry.name}".`);
	}
	const duplicate = models.find((m) => m.model.toLowerCase() === model.toLowerCase());
	if (duplicate) {
		throw new Error(`Model "${model}" is already configured in "${entry.name}" as "${duplicate.alias}".`);
	}

	models.push({ alias, model });
	entry.models = models;
	config.repos = repos;
	return {
		kind: "added",
		text: `${JSON.stringify(config, null, 2)}\n`,
		repo: String(entry.name),
		added: { alias, model },
		targets: models,
	};
}

/** Remove the model with `alias` from a repo's `models` list. Refuses to remove the last reviewer. */
export function planRemoveModel(
	input: { configText?: string; repo: string; alias: string },
): { kind: "removed"; text: string; repo: string; removed: ReviewModel; targets: ReviewModel[] } {
	const alias = input.alias.trim();
	if (!alias) throw new Error("Alias must be a non-empty string.");

	const raw = input.configText ?? "{}";
	let json: unknown;
	try {
		json = JSON.parse(raw);
	} catch (error) {
		throw new Error(`pr-watch.json is not valid JSON; fix it before removing a model: ${(error as Error).message}`);
	}
	if (!isObject(json)) throw new Error("pr-watch.json must contain a JSON object.");
	const config = json as Record<string, unknown>;
	const repos = Array.isArray(config.repos) ? config.repos.filter(isObject) : [];
	const entry = repos.find((r) => String(r.name ?? "").toLowerCase() === input.repo.toLowerCase());
	if (!entry) {
		throw new Error(`No repo named "${input.repo}" in pr-watch.json (have: ${repos.map((r) => String(r.name ?? "?")).join(", ") || "none"}).`);
	}

	const models = Array.isArray(entry.models)
		? (entry.models as unknown[]).filter(isObject).map((m) => ({ alias: String(m.alias ?? ""), model: String(m.model ?? "") }))
		: [];
	const index = models.findIndex((m) => m.alias.toLowerCase() === alias.toLowerCase());
	if (index === -1) {
		throw new Error(`No model with alias "${alias}" in "${entry.name}" (have: ${models.map((m) => m.alias).join(", ") || "none"}).`);
	}
	if (models.length <= 1) {
		throw new Error(`"${entry.name}" would be left with no review models; disable the repo instead (\"enabled\": false).`);
	}

	const [removed] = models.splice(index, 1);
	entry.models = models;
	config.repos = repos;
	return {
		kind: "removed",
		text: `${JSON.stringify(config, null, 2)}\n`,
		repo: String(entry.name),
		removed,
		targets: models,
	};
}
