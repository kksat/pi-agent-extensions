/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/**
 * Configuration for the PR watch extension. Loaded from `<agentDir>/pr-watch.json`.
 *
 * Example:
 * {
 *   "stateDir": "/home/you/.local/state/pi-pr-watch",   // optional
 *   "defaults": { "interval": "10min", "model": "google-vertex/gemini-4-neon",
 *                 "mode": "rex", "post": false },        // optional, shown values are the defaults
 *   "repos": [
 *     {
 *       "name": "sap_operations",                        // optional; defaults to the repo name
 *       "repo": "SAPonRHEL/sap_operations",              // owner/name (or host/owner/name for GHE) as understood by `gh --repo`
 *       "path": "/home/you/dev/sap_operations",          // main checkout; worktrees are siblings
 *       "interval": "10min",                             // systemd time span, per-repo override
 *       "model": "google-vertex/gemini-4-neon",          // pi --model pattern
 *       "mode": "rex",                                   // rex | tmux | headless
 *       "post": false,                                   // publish the review via `gh pr review` (default: reply only)
 *       "enabled": true,
 *       "rexSession": "session:01…",                     // optional Rex session for review tabs
 *       "ignoreBots": true,                              // skip dependabot/renovate PRs
 *       "ignoreWip": true,                               // skip draft and WIP-titled PRs
 *       "ignoreLabels": ["skip-review", "no-ai"],        // skip PRs carrying any of these labels
 *       "onlyAuthors": ["kksat"],                        // review only PRs by these users (absent/empty = everyone)
 *       "reReviewFromReviewWorktree": false,              // pushes made from the review worktree itself do NOT re-trigger a review (default); set true to re-review those too
 *       "models": [                                       // optional; overrides "model" when non-empty
 *         { "alias": "neon", "model": "google-vertex/gemini-4-neon" },
 *         { "alias": "glm",  "model": "enmaas/rits/zai-org/glm-5-3" }
 *       ]                                                  // each target gets its own worktree pr<N>-<alias>
 *     }
 *   ]
 * }
 */

import { readFileSync } from "node:fs";
import { join } from "node:path";
import * as os from "node:os";
import * as path from "node:path";

export const MODES = ["rex", "tmux", "headless"] as const;
export type Mode = typeof MODES[number];

/** Bot logins skipped when ignoreBots is on: dependabot and renovate, however their login is spelled. */
export const IGNORED_BOT_LOGINS = new Set(["dependabot", "renovate"]);

export const DEFAULT_IGNORE_BOTS = true;
export const DEFAULT_IGNORE_WIP = true;

export interface ReviewModel {
	/** Short name used as the worktree/tab/log suffix: pr<N>-<alias>. */
	alias: string;
	/** pi --model pattern for this reviewer. */
	model: string;
}
/** One review target: a bare `model` is supported for backwards compatibility (no suffix). */
export interface ReviewTarget {
	alias?: string;
	model: string;
}

export interface RepoConfig {
	/** Stable identifier: used for unit names, state files and worktree paths. */
	name: string;
	/** owner/name passed to `gh --repo`. */
	repo: string;
	/** Absolute path of the main checkout. Review worktrees are `<dir>/<base>-pr<N>`. */
	path: string;
	/** systemd time span for OnUnitActiveSec, e.g. "5min", "1h". */
	interval: string;
	/** pi --model pattern for the review agent. */
	model: string;
	/** rex: interactive pi in a Rex tab; tmux: interactive pi in a tmux window; headless: detached `pi -p` with a log file. */
	mode: Mode;
	/** Rex session to open review tabs in. Defaults to $REX_SESSION, then a dedicated `pi-pr-watch-<name>` session. */
	rexSession?: string;
	/** When true, the review agent is instructed to publish its review with `gh pr review --comment`. */
	post: boolean;
	enabled: boolean;
	/** Skip dependabot/renovate PRs. */
	ignoreBots: boolean;
	/** Skip draft PRs and PRs whose title is marked WIP. */
	ignoreWip: boolean;
	/** Skip any PR carrying at least one of these labels (case-insensitive). */
	ignoreLabels: string[];
	/** When non-empty, review only PRs authored by these GitHub logins (case-insensitive). Absent/empty = review everyone. */
	onlyAuthors?: string[];
	/** Pushes made from the review worktree itself do NOT re-trigger a review unless this is true (default false). */
	reReviewFromReviewWorktree: boolean;
	/** When non-empty, each entry launches its own review in pr<N>-<alias>. Overrides `model`. */
	models?: ReviewModel[];
}

export const DEFAULT_RE_REVIEW_FROM_REVIEW_WORKTREE = false;

export interface PrWatchConfig {
	/** stateDir holds state files, locks, logs and review markdown. */
	stateDir: string;
	repos: RepoConfig[];
}

export const DEFAULT_MODEL = "google-vertex/gemini-4-neon";
export const DEFAULT_INTERVAL = "10min";
export const DEFAULT_MODE: Mode = "rex";
export const DEFAULT_POST = false;

export function defaultStateDir(env: NodeJS.ProcessEnv = process.env): string {
	const xdg = env.XDG_STATE_HOME?.trim();
	return path.join(xdg && xdg.length > 0 ? xdg : path.join(os.homedir(), ".local", "state"), "pi-pr-watch");
}

/** systemd time span: a number plus a unit. Passed through to OnUnitActiveSec. */
const INTERVAL_RE = /^\d+(ms|s|sec|seconds|min|m|h|hr|hours|d|days|w|weeks)$/i;
export function isValidInterval(value: string): boolean {
	return INTERVAL_RE.test(value);
}

const NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/;
export const isValidName = (value: string): boolean => NAME_RE.test(value);

/** Unit/file-safe lowercase slug derived from an already name-validated repo name. */
export const slug = (name: string): string => name.toLowerCase();

const REPO_RE = /^[^/\s]+(\/[^/\s]+){1,2}$/;

function isObject(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function readString(config: Record<string, unknown>, field: string, file: string, { required = false } = {}): string | undefined {
	const value = config[field];
	if (value === undefined) {
		if (required) throw new Error(`"${field}" is required in ${file}.`);
		return undefined;
	}
	if (typeof value !== "string" || value.trim().length === 0) throw new Error(`"${field}" must be a non-empty string in ${file}.`);
	return value.trim();
}

function readBoolean(config: Record<string, unknown>, field: string, file: string, fallback: boolean): boolean {
	const value = config[field];
	if (value === undefined) return fallback;
	if (typeof value !== "boolean") throw new Error(`"${field}" must be a boolean in ${file}.`);
	return value;
}

function readReviewModels(config: Record<string, unknown>, field: string, file: string): ReviewModel[] | undefined {
	const value = config[field];
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`"${field}" must be an array of { "alias", "model" } objects in ${file}.`);
	const seen = new Set<string>();
	return value.map((entry, index) => {
		const itemFile = `${field}[${index}]`;
		if (!isObject(entry)) throw new Error(`"${itemFile}" must be an object in ${file}.`);
		for (const key of Object.keys(entry)) {
			if (key !== "alias" && key !== "model") throw new Error(`Unknown option "${itemFile}.${key}" in ${file}.`);
		}
		const alias = readString(entry, "alias", itemFile, { required: true })!;
		if (!isValidName(alias)) throw new Error(`"${itemFile}.alias" must match ${NAME_RE}; got ${JSON.stringify(alias)}.`);
		if (seen.has(alias.toLowerCase())) throw new Error(`Duplicate models alias "${alias}" in ${file}.`);
		seen.add(alias.toLowerCase());
		return { alias, model: readString(entry, "model", itemFile, { required: true })! };
	});
}

function readStringArray(config: Record<string, unknown>, field: string, file: string): string[] | undefined {
	const value = config[field];
	if (value === undefined) return undefined;
	if (!Array.isArray(value)) throw new Error(`"${field}" must be an array of non-empty strings in ${file}.`);
	return value.map((item, index) => {
		if (typeof item !== "string" || item.trim().length === 0) {
			throw new Error(`"${field}[${index}]" must be a non-empty string in ${file}.`);
		}
		const label = item.trim();
		if (label.length > 100) throw new Error(`"${field}[${index}]" is too long (max 100 characters) in ${file}.`);
		return label.toLowerCase();
	});
}

function readMode(config: Record<string, unknown>, file: string, fallback: Mode): Mode {
	const value = config.mode;
	if (value === undefined) return fallback;
	if (typeof value !== "string" || !(MODES as readonly string[]).includes(value))
		throw new Error(`"mode" must be one of ${MODES.join(", ")} in ${file}; got ${JSON.stringify(value)}.`);
	return value as Mode;
}

function readInterval(config: Record<string, unknown>, file: string, fallback: string): string {
	const value = readString(config, "interval", file);
	if (value === undefined) return fallback;
	if (!isValidInterval(value)) throw new Error(`"interval" must be a systemd time span like "10min" or "1h" in ${file}; got ${JSON.stringify(value)}.`);
	return value;
}

export function parsePrWatchConfig(value: unknown, stateDirFallback: string = defaultStateDir()): PrWatchConfig {
	if (!isObject(value)) throw new Error("Expected a JSON object.");

	const allowedFields = new Set(["stateDir", "defaults", "repos"]);
	for (const field of Object.keys(value)) {
		if (!allowedFields.has(field)) throw new Error(`Unknown option "${field}".`);
	}

	const stateDir = readString(value, "stateDir", "pr-watch.json") ?? stateDirFallback;
	if (!path.isAbsolute(stateDir)) throw new Error(`"stateDir" must be an absolute path in pr-watch.json.`);

	const rawDefaults = value.defaults;
	if (rawDefaults !== undefined && !isObject(rawDefaults)) throw new Error(`"defaults" must be an object in pr-watch.json.`);
	const defaultsFile = "defaults";
	const defaults = rawDefaults ?? {};
	for (const field of Object.keys(defaults)) {
		if (!["interval", "model", "mode", "post", "rexSession", "ignoreBots", "ignoreWip", "ignoreLabels", "onlyAuthors", "reReviewFromReviewWorktree", "models"].includes(field)) throw new Error(`Unknown option "defaults.${field}" in pr-watch.json.`);
	}
	const def = {
		interval: readInterval(defaults, defaultsFile, DEFAULT_INTERVAL),
		model: readString(defaults, "model", defaultsFile) ?? DEFAULT_MODEL,
		mode: readMode(defaults, defaultsFile, DEFAULT_MODE),
		post: readBoolean(defaults, "post", defaultsFile, DEFAULT_POST),
		rexSession: readString(defaults, "rexSession", defaultsFile),
		ignoreBots: readBoolean(defaults, "ignoreBots", defaultsFile, DEFAULT_IGNORE_BOTS),
		ignoreWip: readBoolean(defaults, "ignoreWip", defaultsFile, DEFAULT_IGNORE_WIP),
		ignoreLabels: readStringArray(defaults, "ignoreLabels", defaultsFile) ?? [],
		onlyAuthors: readStringArray(defaults, "onlyAuthors", defaultsFile),
		reReviewFromReviewWorktree: readBoolean(defaults, "reReviewFromReviewWorktree", defaultsFile, DEFAULT_RE_REVIEW_FROM_REVIEW_WORKTREE),
		models: readReviewModels(defaults, "models", defaultsFile),
	};

	// Missing "repos" is fine (e.g. an empty file bootstrapped by `/pr-watch add`).
	const rawRepos = value.repos ?? [];
	if (!Array.isArray(rawRepos)) throw new Error(`"repos" must be an array in pr-watch.json.`);
	const repos: RepoConfig[] = [];
	const seen = new Set<string>();
	for (const [index, entry] of rawRepos.entries()) {
		const file = `repos[${index}]`;
		if (!isObject(entry)) throw new Error(`${file} must be an object in pr-watch.json.`);
		for (const field of Object.keys(entry)) {
			if (!["name", "repo", "path", "interval", "model", "mode", "post", "enabled", "rexSession", "ignoreBots", "ignoreWip", "ignoreLabels", "onlyAuthors", "reReviewFromReviewWorktree", "models"].includes(field)) {
				throw new Error(`Unknown option "${file}.${field}" in pr-watch.json.`);
			}
		}
		const repo = readString(entry, "repo", file, { required: true })!;
		if (!REPO_RE.test(repo)) throw new Error(`"${file}.repo" must look like "owner/name" or "host/owner/name"; got ${JSON.stringify(repo)}.`);
		const name = readString(entry, "name", file) ?? repo.split("/")[1];
		if (!isValidName(name)) throw new Error(`"${file}.name" must match ${NAME_RE}; got ${JSON.stringify(name)}.`);
		if (seen.has(name.toLowerCase())) throw new Error(`Duplicate repo name "${name}" in pr-watch.json.`);
		seen.add(name.toLowerCase());
		const checkoutPath = readString(entry, "path", file, { required: true })!;
		if (!path.isAbsolute(checkoutPath)) throw new Error(`"${file}.path" must be an absolute path.`);
		repos.push({
			name,
			repo,
			path: path.resolve(checkoutPath),
			interval: readInterval(entry, file, def.interval),
			model: readString(entry, "model", file) ?? def.model,
			mode: readMode(entry, file, def.mode),
			post: readBoolean(entry, "post", file, def.post),
			enabled: readBoolean(entry, "enabled", file, true),
			rexSession: readString(entry, "rexSession", file) ?? def.rexSession,
			ignoreBots: readBoolean(entry, "ignoreBots", file, def.ignoreBots),
			ignoreWip: readBoolean(entry, "ignoreWip", file, def.ignoreWip),
			ignoreLabels: readStringArray(entry, "ignoreLabels", file) ?? def.ignoreLabels,
			onlyAuthors: readStringArray(entry, "onlyAuthors", file) ?? def.onlyAuthors,
			reReviewFromReviewWorktree: readBoolean(entry, "reReviewFromReviewWorktree", file, def.reReviewFromReviewWorktree),
			models: readReviewModels(entry, "models", file) ?? def.models,
		});
	}
	return { stateDir, repos };
}

/** Load and validate `<agentDir>/pr-watch.json`. A missing file yields an empty repo list. */
export function loadPrWatchConfig(agentDir: string): PrWatchConfig {
	const file = join(agentDir, "pr-watch.json");
	let text: string;
	try {
		text = readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return { stateDir: defaultStateDir(), repos: [] };
		throw new Error(`Cannot read ${file}: ${(error as Error).message}`);
	}
	let parsed: unknown;
	try {
		parsed = JSON.parse(text);
	} catch (error) {
		throw new Error(`Cannot parse ${file}: ${(error as Error).message}`);
	}
	try {
		return parsePrWatchConfig(parsed);
	} catch (error) {
		throw new Error(`Invalid ${file}: ${(error as Error).message}`);
	}
}

/** Sibling worktree path for a PR: `<parent>/<checkout>-pr<N>[-<alias>]`. */
export function worktreePathFor(checkoutPath: string, prNumber: number, alias?: string): string {
	const parent = path.dirname(checkoutPath);
	const base = path.basename(path.resolve(checkoutPath));
	return path.join(parent, `${base}-pr${prNumber}${alias ? `-${alias}` : ""}`);
}

/** The effective review targets for a repo: `models` entries, or the bare `model` as a single unsuffixed target. */
export function reviewTargets(repo: Pick<RepoConfig, "model" | "models">): ReviewTarget[] {
	if (repo.models && repo.models.length > 0) return repo.models.map((m) => ({ alias: m.alias, model: m.model }));
	return [{ model: repo.model }];
}
