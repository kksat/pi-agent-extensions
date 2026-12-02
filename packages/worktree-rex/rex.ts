/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

import { execFile, spawn } from "node:child_process";
import { realpathSync } from "node:fs";
import * as path from "node:path";
import type { TerminalTarget, WorktreeTerminal } from "../worktree/terminal.ts";

export type RexRun = (args: string[], signal?: AbortSignal) => Promise<string>;

/**
 * Fire-and-forget Rex invocation that survives the caller's death: the spawned
 * process is detached into its own session, so closing the caller's own tab
 * cannot cancel it. delayMs postpones the run, giving the caller a grace period.
 */
export type RexDetach = (args: string[], delayMs?: number) => void;

/** How long the caller keeps its own tab, so it can render its final notice. */
const SELF_CLOSE_GRACE_MS = 1000;

const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

const detachRex: RexDetach = (args, delayMs = 0) => {
	if (delayMs > 0) {
		const script = `sleep ${delayMs / 1000}; exec ${["rex", "--autostart=false", ...args].map(shellQuote).join(" ")}`;
		spawn("sh", ["-c", script], { detached: true, stdio: "ignore" }).unref();
		return;
	}
	spawn("rex", ["--autostart=false", ...args], { detached: true, stdio: "ignore" }).unref();
};

const runRex: RexRun = (args, signal) => new Promise((resolve, reject) => {
	execFile("rex", ["--autostart=false", ...args], { encoding: "utf8", timeout: 15_000, maxBuffer: 8 * 1024 * 1024, signal }, (error, stdout, stderr) => {
		if (error) reject(new Error(stderr.trim() || error.message));
		else resolve(stdout.trim());
	});
});

interface RexSession { session_id: string; active_window_id?: string }
interface RexIdentity { endpoint: string; host_id: string; session_id?: string }
interface LocatedWindow extends TerminalTarget { paths: string[]; blockIds: string[] }

/**
 * One server-side snapshot, gathered by a single `rex do` script. Discovery used
 * to run `rex ls`, one `rex session inspect` per session, and one `rex block call
 * process` per terminal block as separate CLI processes; with dozens of sessions
 * and blocks that took seconds on every list, find, rename, or remove. The script
 * walks the same API server-side and prints one JSON document. Empty Lua tables
 * serialize as `{}`, so every array in its result must be treated as optional.
 */
const SNAPSHOT_SCRIPT = [
	"local status = rex.call('server.status')",
	"local peer = rex.call('server.whoami')",
	"if peer.principal and peer.principal.transport ~= 'unix' then",
	"\terror('worktree-rex requires a local Rex server (unix:// endpoint).')",
	"end",
	"local sessions = rex.call('session.list')",
	"local windows = {}",
	"for _, session in ipairs(sessions.sessions or {}) do",
	"\tlocal attached, view = pcall(rex.call, 'session.attach', { session_id = session.session_id })",
	"\tif attached and type(view) == 'table' then",
	"\t\tview = view.view or view",
	"\t\tfor _, window in ipairs(view.windows or {}) do",
	"\t\t\tlocal paths, blockIds, terminalBlockIds = {}, {}, {}",
	"\t\t\tfor _, layer in ipairs(window.layers or {}) do",
	"\t\t\t\tfor _, block in ipairs(layer.blocks or {}) do",
	"\t\t\t\t\tblockIds[#blockIds + 1] = block.block_id",
	"\t\t\t\t\tif block.creator_name == 'com.superlogical.terminal' and block.host_id == status.host_id then",
	"\t\t\t\t\t\tterminalBlockIds[#terminalBlockIds + 1] = block.block_id",
	"\t\t\t\t\t\tlocal ok, process = pcall(rex.call, 'block.method',",
	"\t\t\t\t\t\t\t{ session_id = session.session_id, block_id = block.block_id, method = 'process' })",
	"\t\t\t\t\t\tif ok and type(process) == 'table' then",
	"\t\t\t\t\t\t\tlocal cwd = (process.foreground and process.foreground.cwd)",
	"\t\t\t\t\t\t\t\tor (process.child and process.child.cwd)",
	"\t\t\t\t\t\t\tif cwd then paths[#paths + 1] = cwd end",
	"\t\t\t\t\t\telseif not ok then",
	"\t\t\t\t\t\t\tlocal message = tostring(process)",
	"\t\t\t\t\t\t\tif not message:find('not found', 1, true)",
	"\t\t\t\t\t\t\t\tand not message:find('does not exist', 1, true)",
	"\t\t\t\t\t\t\t\tand not message:find('no such block', 1, true) then",
	"\t\t\t\t\t\t\t\terror(message)",
	"\t\t\t\t\t\t\tend",
	"\t\t\t\t\t\tend",
	"\t\t\t\t\tend",
	"\t\t\t\tend",
	"\t\t\tend",
	"\t\t\twindows[#windows + 1] = { session_id = session.session_id, window_id = window.window_id,",
	"\t\t\t\tpaths = paths[1] and paths, block_ids = blockIds[1] and blockIds,",
	"\t\t\t\tterminal_block_ids = terminalBlockIds[1] and terminalBlockIds }",
	"\t\tend",
	"\tend",
	"end",
	"return { windows = windows }",
].join("\n");

function canonical(dir: string): string {
	try { return realpathSync(dir); } catch { return path.resolve(dir); }
}

function inside(root: string, child: string): boolean {
	const relative = path.relative(canonical(root), canonical(child));
	return relative === "" || (!path.isAbsolute(relative) && relative !== ".." && !relative.startsWith(`..${path.sep}`));
}

function label(branch: string): string {
	return `wt:${branch.replace(/[\/\\:*?"<>|]/g, "-")}`;
}

/** Uses the installed Rex CLI, never tmux or Rex's private server socket. */
export class RexTerminal implements WorktreeTerminal {
	readonly label = "Rex";
	readonly registryFile = "worktrees-rex.json";

	private run: RexRun;
	private env: NodeJS.ProcessEnv;
	private detach: RexDetach;

	constructor(run: RexRun = runRex, env: NodeJS.ProcessEnv = process.env, detach: RexDetach = detachRex) {
		this.run = run;
		this.env = env;
		this.detach = detach;
	}

	private async json<T>(args: string[], signal?: AbortSignal): Promise<T> {
		return JSON.parse(await this.run(args, signal)) as T;
	}

	private async identity(signal?: AbortSignal): Promise<RexIdentity> {
		const identity = await this.json<RexIdentity>(["whoami", "--json"], signal);
		// Git and the registry are local. Never open a local checkout on a remote server.
		if (!identity.endpoint?.startsWith("unix://")) throw new Error("worktree-rex requires a local Rex server (unix:// endpoint).");
		return identity;
	}

	private async windows(): Promise<LocatedWindow[]> {
		const snapshot = await this.json<{ windows?: Array<{
			session_id?: string; window_id?: string; paths?: string[]; block_ids?: string[]; terminal_block_ids?: string[];
		}> }>(["do", "-e", SNAPSHOT_SCRIPT]);
		const windows: LocatedWindow[] = [];
		for (const window of snapshot.windows ?? []) {
			// A session or block may vanish between the script's list and its attach;
			// skipping what is left of it beats failing the whole discovery.
			if (!window.session_id || !window.window_id) continue;
			const blockIds = Array.isArray(window.block_ids) ? window.block_ids : [];
			const terminalBlockIds = Array.isArray(window.terminal_block_ids) ? window.terminal_block_ids : [];
			windows.push({ sessionId: window.session_id, windowId: window.window_id, blockId: terminalBlockIds[0],
				paths: Array.isArray(window.paths) ? window.paths : [], blockIds });
		}
		return windows;
	}

	private matches(window: LocatedWindow, root: string, recorded?: TerminalTarget): boolean {
		return (recorded?.sessionId === window.sessionId && recorded.windowId === window.windowId) ||
			window.paths.some((cwd) => inside(root, cwd));
	}

	async findMany(checkouts: Array<{ path: string; terminal?: TerminalTarget }>): Promise<Map<string, TerminalTarget>> {
		const targets = new Map<string, TerminalTarget>();
		if (!checkouts.length) return targets;
		// One server snapshot per list operation, regardless of the number of worktrees.
		const windows = await this.windows();
		for (const checkout of checkouts) {
			const recorded = checkout.terminal;
			const found = windows.find((window) => recorded?.sessionId === window.sessionId && recorded.windowId === window.windowId) ??
				windows.find((window) => this.matches(window, checkout.path));
			if (found) targets.set(checkout.path, { sessionId: found.sessionId, windowId: found.windowId, blockId: found.blockId });
		}
		return targets;
	}

	async find(worktreePath: string, recorded?: TerminalTarget): Promise<TerminalTarget | undefined> {
		return (await this.findMany([{ path: worktreePath, terminal: recorded }])).get(worktreePath);
	}

	async spawn(worktreePath: string, branch: string, signal?: AbortSignal): Promise<TerminalTarget> {
		const identity = await this.identity(signal);
		const sessionId = identity.session_id;
		// A stale inherited ID must not redirect work into some other active session.
		if (this.env.REX_SESSION && this.env.REX_SESSION !== sessionId) throw new Error("REX_SESSION is stale or unavailable; check rex whoami --json.");
		const args = sessionId
			? ["window", "new", "-s", sessionId, label(branch), "--focus=false"]
			: ["new", `pi-wt-${branch.replace(/[^a-zA-Z0-9_-]/g, "-")}`, "--window", label(branch)];
		const created = await this.json<{
			session_id?: string; window_id?: string; block_ids?: string[];
			initial_windows?: Array<{ window_id: string; block_ids: string[] }>;
		}>([...args, "-c", worktreePath, "--keep-open", "--json", "--", "pi", "--name", `wt:${branch}`], signal);
		const window = created.initial_windows?.[0] ?? created;
		const target = { sessionId: created.session_id ?? sessionId, windowId: window.window_id, blockId: window.block_ids?.[0] };
		if (!target.sessionId || !target.windowId || !target.blockId) {
			throw new Error("Rex did not return session, window, and block IDs. Inspect Rex before retrying to avoid duplicate tabs.");
		}
		return { sessionId: target.sessionId, windowId: target.windowId, blockId: target.blockId };
	}

	async close(worktreePath: string, recorded?: TerminalTarget): Promise<void> {
		const windows = (await this.windows()).filter((window) => this.matches(window, worktreePath, recorded));
		// Never disconnect the agent before it can finish removing the checkout and recording the result.
		if (windows.some((window) => window.blockIds.includes(this.env.REX_BLOCK ?? ""))) {
			throw new Error("Cannot close the Rex tab running this agent. Remove this worktree from another tab.");
		}
		for (const window of windows) {
			await this.run(["window", "close", "-s", window.sessionId, window.windowId]);
		}
	}

	async closeIncludingSelf(worktreePath: string, recorded?: TerminalTarget): Promise<void> {
		const windows = (await this.windows()).filter((window) => this.matches(window, worktreePath, recorded));
		const own = this.env.REX_BLOCK ?? "";
		for (const window of windows) {
			// Cleanup already finished, so other tabs close right away; the caller's
			// own tab goes last, after a grace period, so it can finish reporting.
			this.detach(["window", "close", "-s", window.sessionId, window.windowId],
				window.blockIds.includes(own) ? SELF_CLOSE_GRACE_MS : 0);
		}
	}

	async rename(worktreePath: string, branch: string, recorded?: TerminalTarget): Promise<void> {
		const target = await this.find(worktreePath, recorded);
		if (target) await this.run(["window", "rename", "-s", target.sessionId, target.windowId, label(branch)]);
	}

	async switch(target: TerminalTarget): Promise<string> {
		await this.identity();
		await this.run(["focus", "-s", target.sessionId, target.windowId]);
		const session = await this.json<RexSession>(["session", "inspect", target.sessionId, "--json"]);
		if (session.active_window_id !== target.windowId) throw new Error("Rex did not activate the requested tab.");
		if (target.sessionId !== this.env.REX_SESSION) {
			// Let the CLI reject ambiguous clients rather than guessing which app to switch.
			const client = this.env.REX_CLIENT ? ["-C", this.env.REX_CLIENT] : [];
			await this.run([...client, "do", "session.select", `session_id=${target.sessionId}`, `window_id=${target.windowId}`]);
		}
		return `Switched to Rex tab ${target.windowId} in session ${target.sessionId}.`;
	}

	describe(target: TerminalTarget): string {
		return `Rex tab: ${target.windowId}\nSession: ${target.sessionId}\nSwitch with: /worktree switch, or rex focus -s ${target.sessionId} ${target.windowId}`;
	}
}
