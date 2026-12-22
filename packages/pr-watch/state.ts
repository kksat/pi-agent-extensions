/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/** Per-repo persistent state: which PRs (at which head SHAs) already got a review launched. */

import * as fs from "node:fs";
import * as path from "node:path";
import { slug } from "./config.ts";

export interface HandledEntry {
	pr: number;
	sha: string;
	at: number;
	mode: string;
	worktree: string;
	url: string;
	title: string;
}

export interface StateData {
	version: 1;
	/** Last poll attempt outcome, for `/pr-watch list`. */
	lastPoll?: { at: number; ok: boolean; message?: string };
	handled: Record<string, HandledEntry>;
}

export const stateKey = (pr: number, sha: string): string => `${pr}@${sha}`;

const MAX_HANDLED = 500;
const LOCK_STALE_MS = 60 * 60 * 1000;

export function stateFile(stateDir: string, name: string): string {
	return path.join(stateDir, `state-${slug(name)}.json`);
}

export function lockFile(stateDir: string, name: string): string {
	return path.join(stateDir, `poll-${slug(name)}.lock`);
}

export function reviewsDir(stateDir: string): string {
	return path.join(stateDir, "reviews");
}

export function logsDir(stateDir: string): string {
	return path.join(stateDir, "logs");
}

export function reviewFile(stateDir: string, name: string, pr: number, sha: string): string {
	return path.join(reviewsDir(stateDir), `${slug(name)}-pr${pr}-${sha.slice(0, 9)}.md`);
}

export function logFile(stateDir: string, name: string, pr: number): string {
	return path.join(logsDir(stateDir), `${slug(name)}-pr${pr}.log`);
}

export function emptyState(): StateData {
	return { version: 1, handled: {} };
}

export function loadState(file: string): StateData {
	let text: string;
	try {
		text = fs.readFileSync(file, "utf8");
	} catch (error) {
		if ((error as NodeJS.ErrnoException).code === "ENOENT") return emptyState();
		throw error;
	}
	try {
		const parsed = JSON.parse(text) as StateData;
		if (parsed.version !== 1 || typeof parsed.handled !== "object" || parsed.handled === null) {
			throw new Error("unexpected shape");
		}
		return parsed;
	} catch {
		// Never lose the record silently: back it up and start over (worst case: reviews are relaunched).
		const backup = `${file}.corrupt-${Date.now()}.bak`;
		fs.renameSync(file, backup);
		console.error(`pr-watch: state ${file} was corrupt; moved to ${backup} and starting fresh.`);
		return emptyState();
	}
}

export function saveState(file: string, state: StateData): void {
	// Keep the newest MAX_HANDLED entries.
	const entries = Object.entries(state.handled);
	if (entries.length > MAX_HANDLED) {
		entries.sort((a, b) => b[1].at - a[1].at);
		state.handled = Object.fromEntries(entries.slice(0, MAX_HANDLED));
	}
	fs.mkdirSync(path.dirname(file), { recursive: true });
	const tmp = `${file}.tmp-${process.pid}`;
	fs.writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`);
	fs.renameSync(tmp, file);
}

/** Acquire a per-repo poll lock. Returns a release function. Throws when another poll is running. */
export function acquireLock(stateDir: string, name: string, now: number = Date.now()): () => void {
	fs.mkdirSync(stateDir, { recursive: true });
	const file = lockFile(stateDir, name);
	const body = `${process.pid} ${now}\n`;
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			fs.writeFileSync(file, body, { flag: "wx" });
			return () => {
				try { fs.unlinkSync(file); } catch { /* already gone */ }
			};
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
			let stale = false;
			try {
				const written = Number(fs.readFileSync(file, "utf8").trim().split(/\s+/)[1]);
				stale = Number.isFinite(written) ? now - written > LOCK_STALE_MS : now - fs.statSync(file).mtimeMs > LOCK_STALE_MS;
			} catch {
				stale = true; // Lock vanished between checks; retry.
			}
			if (!stale) {
				throw new Error(`Another poll is already running for ${name} (lock ${file}). If that is wrong, delete the lock.`);
			}
			try { fs.unlinkSync(file); } catch { /* raced; retry */ }
		}
	}
	throw new Error(`Cannot acquire poll lock ${file}.`);
}
