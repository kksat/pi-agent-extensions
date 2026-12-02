/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, type ExtensionAPI, type ExtensionCommandContext, type ExtensionContext } from "@earendil-works/pi-coding-agent";
import registerWorktree from "../worktree/index.ts";
import extension from "./index.ts";
import { RexTerminal, type RexDetach, type RexRun } from "./rex.ts";

const target = { sessionId: "session:host", windowId: "window:topic", blockId: "block:topic" };

function server(detach?: RexDetach) {
	const calls: string[][] = [];
	const windows = new Map<string, { session: string; cwd: string; block: string; host?: string }>();
	const state = { session: "session:host" as string | undefined, endpoint: "unix:///tmp/rex-test.sock", active: "window:keep", fail: "", stale: "" };
	const run: RexRun = async (args) => {
		calls.push(args);
		const option = (name: string) => args[args.indexOf(name) + 1];
		if (args[0] === "whoami") return JSON.stringify({ endpoint: state.endpoint, session_id: state.session, host_id: "local" });
		if (args[0] === "do") {
			// The snapshot script lists sessions, attaches to each, and reads every block's
			// process server-side, in one CLI call. Its sub-steps fail together.
			if (state.fail && ["ls", "session inspect", "session attach", "block call"].includes(state.fail)) throw new Error("denied");
			// Like the real server: a session with no windows left contributes no windows.
			const sessionIds = [...new Set(["session:host", state.stale, ...[...windows.values()].map((w) => w.session)])].filter(Boolean);
			const list = sessionIds.flatMap((session_id) => [...windows]
				.filter(([, w]) => w.session === session_id)
				.map(([window_id, w]) => {
					const local = (w.host ?? "local") === "local";
					return { session_id, window_id,
						paths: local && w.cwd ? [w.cwd] : [],
						block_ids: [w.block],
						terminal_block_ids: local ? [w.block] : [] };
				}));
			return JSON.stringify({ windows: list });
		}
		if (state.fail && args.join(" ").includes(state.fail)) throw new Error("denied");
		if (args[0] === "session") {
			// Like the real server: a session with no windows left has no `windows` key at all.
			const list = [...windows].filter(([, w]) => w.session === args[2]).map(([window_id, w]) => ({ window_id,
				layers: [{ blocks: [{ block_id: w.block, creator_name: "com.superlogical.terminal", host_id: w.host ?? "local" }] }] }));
			return JSON.stringify({ session_id: args[2], active_window_id: state.active, ...(list.length ? { windows: list } : {}) });
		}
		if (args[0] === "new" || args[0] === "window" && args[1] === "new") {
			const session = args[0] === "new" ? "session:dedicated" : option("-s");
			windows.set(target.windowId, { session, cwd: option("-c"), block: target.blockId });
			const window = { window_id: target.windowId, block_ids: [target.blockId] };
			return JSON.stringify(args[0] === "new" ? { session_id: session, initial_windows: [window] } : window);
		}
		if (args[0] === "focus") state.active = args[args.length - 1];
		if (args[0] === "window" && args[1] === "close") windows.delete(args[args.length - 1]);
		return "";
	};
	const detached: Array<{ args: string[]; delayMs?: number }> = [];
	return { calls, windows, state, run, detached, terminal: new RexTerminal(run, { REX_SESSION: "session:host", REX_BLOCK: "block:keep" },
		detach ?? ((args, delayMs) => detached.push({ args, delayMs }))) };
}

test("spawn creates a background Rex tab with argv-safe pi name, cwd, and no prompt", async () => {
	const f = server();
	const branch = 'feature/$HOME;echo-unsafe';
	assert.deepEqual(await f.terminal.spawn("/tmp/repo with spaces", branch), target);
	assert.deepEqual(f.calls[1], ["window", "new", "-s", "session:host", "wt:feature-$HOME;echo-unsafe", "--focus=false",
		"-c", "/tmp/repo with spaces", "--keep-open", "--json", "--", "pi", "--name", `wt:${branch}`]);
});

test("outside Rex creates one dedicated session rather than choosing an unrelated session", async () => {
	const f = server();
	f.state.session = undefined;
	const terminal = new RexTerminal(f.run, {});
	assert.equal((await terminal.spawn("/tmp/repo", "topic")).sessionId, "session:dedicated");
	assert.deepEqual(f.calls[1].slice(0, 4), ["new", "pi-wt-topic", "--window", "wt:topic"]);
});

test("stale inherited sessions and remote servers fail before creating tabs", async () => {
	const f = server();
	f.state.session = "session:other";
	await assert.rejects(f.terminal.spawn("/tmp/repo", "topic"), /stale/);
	f.state.endpoint = "https://remote.invalid";
	await assert.rejects(f.terminal.spawn("/tmp/repo", "topic"), /local Rex server/);
	assert.equal(f.calls.some((c) => c.includes("new")), false);
});

test("failed or malformed creation is not retried, avoiding duplicate tabs", async () => {
	let attempts = 0;
	for (const response of ["not json", "{}"] ) {
		const run: RexRun = async (args) => {
			if (args[0] === "whoami") return JSON.stringify({ endpoint: "unix:///tmp/rex.sock" });
			attempts++;
			return response;
		};
		await assert.rejects(new RexTerminal(run, {}).spawn("/tmp/repo", "topic"));
	}
	assert.equal(attempts, 2);
});

test("discovery uses recorded IDs or checkout paths, not names or sibling prefixes", async () => {
	const f = server();
	f.windows.set("window:unrelated", { session: "session:host", cwd: "/tmp/repo-topic-sibling", block: "block:unrelated" });
	f.windows.set("window:discovered", { session: "session:other", cwd: "/tmp/repo-topic/src", block: "block:found" });
	const found = await f.terminal.find("/tmp/repo-topic", target);
	assert.equal(found?.windowId, "window:discovered");
	f.windows.set(target.windowId, { session: target.sessionId, cwd: "/tmp/elsewhere", block: target.blockId });
	assert.deepEqual(await f.terminal.find("/tmp/repo-topic", target), target);
	assert.equal(await f.terminal.find("/tmp/missing"), undefined);
});

test("list discovery takes one snapshot for all checkouts", async () => {
	const f = server();
	f.windows.set("window:first", { session: "session:host", cwd: "/tmp/first", block: "block:first" });
	f.windows.set("window:second", { session: "session:host", cwd: "/tmp/second/src", block: "block:second" });
	const found = await f.terminal.findMany([{ path: "/tmp/first" }, { path: "/tmp/second" }]);
	assert.equal(found.size, 2);
	assert.equal(f.calls.filter((args) => args[0] === "do").length, 1);
});

test("discovery ignores directories on remote hosts", async () => {
	const f = server();
	f.windows.set("window:remote", { session: "session:host", cwd: "/tmp/repo-topic", block: "block:remote", host: "remote" });
	assert.equal(await f.terminal.find("/tmp/repo-topic"), undefined);
});

test("a session with all windows closed is listed but has no windows; discovery skips it", async () => {
	const f = server();
	f.state.stale = "session:stale";
	f.windows.set("window:discovered", { session: "session:host", cwd: "/tmp/repo-topic/src", block: "block:found" });
	// `rex ls` lists session:stale; its inspect result has no `windows` key. Before the guard this
	// threw "session.windows is not iterable" inside argument completion and crashed pi.
	const found = await f.terminal.find("/tmp/repo-topic");
	assert.equal(found?.windowId, "window:discovered");
});

test("cleanup closes only owned tabs across sessions and never kills a shared session", async () => {
	const f = server();
	f.windows.set(target.windowId, { session: target.sessionId, cwd: "/tmp/elsewhere", block: target.blockId });
	f.windows.set("window:extra", { session: "session:other", cwd: "/tmp/repo-topic/src", block: "block:extra" });
	f.windows.set("window:keep", { session: "session:host", cwd: "/tmp/repo-topic-sibling", block: "block:keep" });
	await f.terminal.close("/tmp/repo-topic", target);
	assert.deepEqual([...f.windows.keys()], ["window:keep"]);
	assert.equal(f.calls.some((c) => c.includes("kill")), false);
});

test("cleanup refuses to close this agent's tab and propagates server failures", async () => {
	const f = server();
	f.windows.set("window:self", { session: "session:host", cwd: "/tmp/repo-topic", block: "block:keep" });
	await assert.rejects(f.terminal.close("/tmp/repo-topic"), /running this agent/);
	assert.equal(f.calls.some((c) => c.includes("close")), false);
	f.state.fail = "session inspect";
	await assert.rejects(f.terminal.close("/tmp/repo-topic"), /denied/);
	f.state.fail = "block call";
	await assert.rejects(f.terminal.close("/tmp/repo-topic"), /denied/);
});

test("closeIncludingSelf detaches every tab close, keeping the caller's own tab for last", async () => {
	const f = server();
	f.windows.set("window:self", { session: "session:host", cwd: "/tmp/repo-topic", block: "block:keep" });
	f.windows.set("window:extra", { session: "session:other", cwd: "/tmp/repo-topic/src", block: "block:extra" });
	await f.terminal.closeIncludingSelf("/tmp/repo-topic");
	// Detached closes bypass the server stub: nothing is closed synchronously.
	assert.equal(f.windows.size, 2);
	assert.deepEqual(f.detached.map((call) => call.args[call.args.length - 1]), ["window:self", "window:extra"]);
	assert.deepEqual(f.detached.map((call) => call.args.slice(0, 4)), [
		["window", "close", "-s", "session:host"],
		["window", "close", "-s", "session:other"],
	]);
	assert.ok((f.detached[0].delayMs ?? 0) > 0, "the caller's own tab closes after a grace period");
	assert.equal(f.detached[1].delayMs, 0, "other tabs close without delay");
});

test("rename targets stable session and window IDs", async () => {
	const f = server();
	f.windows.set(target.windowId, { session: target.sessionId, cwd: "/tmp/elsewhere", block: target.blockId });
	await f.terminal.rename("/tmp/repo-topic", "renamed/topic", target);
	assert.deepEqual(f.calls.at(-1), ["window", "rename", "-s", target.sessionId, target.windowId, "wt:renamed-topic"]);
});

test("switch verifies the active tab and selects a client only across sessions", async () => {
	const f = server();
	await f.terminal.switch(target);
	assert.equal(f.state.active, target.windowId);
	assert.equal(f.calls.some((c) => c.includes("do")), false);
	const terminal = new RexTerminal(f.run, { REX_SESSION: "session:other", REX_CLIENT: "client:app" });
	await terminal.switch(target);
	assert.deepEqual(f.calls.at(-1), ["-C", "client:app", "do", "session.select", `session_id=${target.sessionId}`, `window_id=${target.windowId}`]);
});

test("switch reports focus failure instead of claiming success", async () => {
	const f = server();
	f.state.fail = "focus";
	await assert.rejects(f.terminal.switch(target), /denied/);
	const run: RexRun = (args, signal) => args[0] === "focus" ? Promise.resolve("") : f.run(args, signal);
	await assert.rejects(new RexTerminal(run, {}).switch(target), /did not activate/);
});

type Tool = Parameters<ExtensionAPI["registerTool"]>[0];
type Command = Parameters<ExtensionAPI["registerCommand"]>[1];
function api() {
	const tools = new Map<string, Tool>();
	const commands = new Map<string, Command>();
	const pi = { registerCommand: (name: string, command: Command) => commands.set(name, command),
		registerTool: (tool: Tool) => tools.set(tool.name, tool), on: () => () => {} } as unknown as ExtensionAPI;
	return { pi, tools, commands };
}

function fixture(t: TestContext) {
	const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-rex-")));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const root = path.join(dir, "repo");
	fs.mkdirSync(root);
	const git = (...args: string[]) => {
		const result = spawnSync("git", ["-C", root, ...args], { encoding: "utf8" });
		assert.equal(result.status, 0, result.stderr);
		return result.stdout.trim();
	};
	git("init", "-b", "main");
	git("-c", "user.name=Test", "-c", "user.email=test@example.invalid", "commit", "--allow-empty", "-m", "initial");
	const f = server();
	const registered = api();
	registerWorktree(registered.pi, f.terminal);
	const invoke = (name: string, params: Record<string, unknown> = {}) => registered.tools.get(name)!
		.execute("test", params, new AbortController().signal, undefined, { cwd: root } as ExtensionContext);
	const registry = () => JSON.parse(fs.readFileSync(path.join(root, ".pi", "worktrees-rex.json"), "utf8"));
	const notifications: Array<{ message: string; level?: string }> = [];
	const context = { cwd: root, mode: "print", ui: { notify: (message: string, level?: string) => notifications.push({ message, level }) } } as unknown as ExtensionCommandContext;
	return { ...f, ...registered, root, git, invoke, registry, notifications, context, checkout: path.join(dir, "repo-topic") };
}

test("Rex entry point preserves all original command, alias, and tool names without starting Rex", () => {
	const rex = api();
	const tmux = api();
	extension(rex.pi);
	registerWorktree(tmux.pi);
	assert.deepEqual([...rex.commands.keys()], [...tmux.commands.keys()]);
	assert.deepEqual([...rex.tools.keys()], [...tmux.tools.keys()]);
	assert.match(rex.tools.get("worktree_create")!.description, /Rex/);
	assert.match(tmux.tools.get("worktree_create")!.description, /tmux/);
});

test("Pi discovers the package manifest and loads its tools and commands without collisions", async (t) => {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-worktree-rex-loader-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const loader = new DefaultResourceLoader({ cwd: dir, agentDir: dir, noExtensions: true, noSkills: true,
		noPromptTemplates: true, noThemes: true, noContextFiles: true,
		additionalExtensionPaths: [fileURLToPath(new URL(".", import.meta.url))] });
	await loader.reload();
	const loaded = loader.getExtensions();
	assert.deepEqual(loaded.errors, []);
	assert.equal(loaded.extensions.length, 1);
	assert.ok(loaded.extensions[0].commands.has("worktree"));
	assert.match(loaded.extensions[0].tools.get("worktree_create")!.definition.description, /Rex/);
});

test("tools create, list, rename, and remove with isolated registry and retained session history", async (t) => {
	const f = fixture(t);
	fs.mkdirSync(path.join(f.root, ".pi"));
	const tmuxRegistry = '{"version":1,"worktrees":{},"known":[]}';
	fs.writeFileSync(path.join(f.root, ".pi", "worktrees.json"), tmuxRegistry);
	const created = await f.invoke("worktree_create", { branchName: "topic", baseBranch: "main" });
	assert.notEqual(created.isError, true);
	assert.deepEqual(created.details.terminalTarget, target);
	assert.deepEqual(f.registry().worktrees.topic.terminal, target);
	const listed = await f.invoke("worktree_list");
	assert.match(listed.content[0].text, /Rex:active/);
	const renamed = await f.invoke("worktree_rename", { oldBranch: "topic", newBranch: "renamed" });
	assert.notEqual(renamed.isError, true);
	assert.deepEqual(f.registry().worktrees.renamed.terminal, target);
	const removed = await f.invoke("worktree_remove", { branchName: "renamed", deleteBranch: false });
	assert.notEqual(removed.isError, true);
	assert.equal(fs.existsSync(f.checkout), false);
	assert.equal(f.windows.size, 0);
	assert.deepEqual(f.registry().worktrees, {});
	assert.equal(f.registry().known[0].path, f.checkout);
	assert.ok(f.git("rev-parse", "--verify", "refs/heads/renamed"));
	assert.equal(fs.readFileSync(path.join(f.root, ".pi", "worktrees.json"), "utf8"), tmuxRegistry);
});

test("failed startup reports an error but keeps a recoverable checkout; switch records its replacement tab", async (t) => {
	const f = fixture(t);
	f.state.fail = "window new";
	const created = await f.invoke("worktree_create", { branchName: "topic" });
	assert.equal(created.isError, true);
	assert.match(created.content[0].text, /Checkout created.*startup failed/);
	assert.equal(fs.existsSync(f.checkout), true);
	assert.equal(f.registry().worktrees.topic.terminal, undefined);
	f.state.fail = "";
	await f.commands.get("worktree")!.handler("switch topic", f.context);
	assert.deepEqual(f.registry().worktrees.topic.terminal, target);
	assert.equal(f.state.active, target.windowId);
	assert.match(f.notifications.at(-1)!.message, /Switched to Rex tab/);
});

test("remove aborts on Rex cleanup failure and preserves checkout, branch, and registry", async (t) => {
	const f = fixture(t);
	await f.invoke("worktree_create", { branchName: "topic" });
	f.state.fail = "window close";
	const removed = await f.invoke("worktree_remove", { branchName: "topic" });
	assert.equal(removed.isError, true);
	assert.equal(fs.existsSync(f.checkout), true);
	assert.ok(f.registry().worktrees.topic);
	assert.ok(f.git("rev-parse", "--verify", "refs/heads/topic"));
});

test("close from inside the worktree removes it and detaches its Rex tab for closing", async (t) => {
	const f = fixture(t);
	await f.invoke("worktree_create", { branchName: "topic" });
	const messages: string[] = [];
	await f.commands.get("worktree")!.handler("close", {
		cwd: f.checkout,
		mode: "print",
		ui: { confirm: async () => true, notify: (message: string) => messages.push(message) },
	} as unknown as ExtensionCommandContext);
	assert.equal(fs.existsSync(f.checkout), false);
	assert.notEqual(spawnSync("git", ["-C", f.root, "rev-parse", "--verify", "refs/heads/topic"]).status, 0, "branch must be deleted");
	assert.deepEqual(f.registry().worktrees, {});
	assert.equal(f.registry().known[0].path, f.checkout, "session history remains reachable");
	assert.deepEqual(f.detached, [{ args: ["window", "close", "-s", "session:host", "window:topic"], delayMs: 0 }]);
	assert.ok(messages.some((message) => message.includes("Closed worktree")));
});

test("close confirms before removing anything and cancels cleanly", async (t) => {
	const f = fixture(t);
	await f.invoke("worktree_create", { branchName: "topic" });
	await f.commands.get("worktree")!.handler("close", {
		cwd: f.checkout,
		mode: "print",
		ui: { confirm: async () => false, notify: () => {} },
	} as unknown as ExtensionCommandContext);
	assert.equal(fs.existsSync(f.checkout), true);
	assert.ok(f.registry().worktrees.topic);
	assert.equal(f.detached.length, 0);
});

test("close outside any worktree reports how to use it", async (t) => {
	const f = fixture(t);
	const messages: string[] = [];
	await f.commands.get("worktree")!.handler("close", {
		cwd: f.root,
		mode: "print",
		ui: { confirm: async () => true, notify: (message: string) => messages.push(message) },
	} as unknown as ExtensionCommandContext);
	assert.ok(messages.some((message) => /Not inside a worktree/.test(message)));
	assert.equal(f.detached.length, 0);
});

test("switching an external or primary checkout never opts it into destructive clean", async (t) => {
	const f = fixture(t);
	const external = path.join(path.dirname(f.root), "external");
	f.git("worktree", "add", "-b", "external", external);
	await f.commands.get("worktree")!.handler("switch external", f.context);
	await f.commands.get("worktree")!.handler("switch main", f.context);
	assert.equal(fs.existsSync(path.join(f.root, ".pi", "worktrees-rex.json")), false);
	assert.equal((await f.invoke("worktree_clean")).details.cleaned.length, 0);
	assert.equal(fs.existsSync(f.root), true);
	assert.equal(fs.existsSync(external), true);
});

test("Rex registry stays in the primary checkout when invoked from a linked checkout", async (t) => {
	const f = fixture(t);
	await f.invoke("worktree_create", { branchName: "topic" });
	const result = await f.tools.get("worktree_list")!.execute("test", {}, new AbortController().signal,
		undefined, { cwd: f.checkout } as ExtensionContext);
	assert.match(result.content[0].text, /topic.*managed/);
	assert.equal(fs.existsSync(path.join(f.checkout, ".pi", "worktrees-rex.json")), false);
	assert.ok(f.registry().worktrees.topic);
});

test("spawn passes cancellation to both Rex discovery and creation", async () => {
	const f = server();
	const signal = new AbortController().signal;
	const received: Array<AbortSignal | undefined> = [];
	const run: RexRun = (args, provided) => { received.push(provided); return f.run(args, provided); };
	await new RexTerminal(run, {}).spawn("/tmp/repo", "topic", signal);
	assert.deepEqual(received, [signal, signal]);
});

test("clean removes managed Rex tabs and branches but retains history", async (t) => {
	const f = fixture(t);
	await f.invoke("worktree_create", { branchName: "topic" });
	const cleaned = await f.invoke("worktree_clean");
	assert.equal(cleaned.details.cleaned.length, 1);
	assert.deepEqual(cleaned.details.failed, []);
	assert.equal(f.windows.size, 0);
	assert.equal(fs.existsSync(f.checkout), false);
	assert.deepEqual(f.registry().worktrees, {});
	assert.equal(f.registry().known[0].path, f.checkout);
});

async function waitFor(predicate: () => boolean, timeoutMs = 2000): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	while (!predicate()) {
		if (Date.now() > deadline) throw new Error("condition not met in time");
		await new Promise((resolve) => setTimeout(resolve, 10));
	}
}

interface InputHandler {
	(data: string): { consume?: boolean; data?: string } | undefined;
}

function hotkeySession(
	notifications: Array<{ message: string; level?: string }>,
	terminal: ReturnType<typeof server>["terminal"],
	cwd: string,
) {
	const handlers = new Map<string, (event: unknown, ctx: unknown) => unknown>();
	const pi = {
		registerCommand: () => {},
		registerTool: () => {},
		on: (event: string, handler: (event: unknown, ctx: unknown) => unknown) => {
			handlers.set(event, handler);
			return () => handlers.delete(event);
		},
	} as unknown as ExtensionAPI;
	extension(pi, terminal);
	let input: InputHandler | undefined;
	let unsubscribed = false;
	const ctx = {
		cwd,
		mode: "tui",
		ui: {
			notify: (message: string, level?: string) => notifications.push({ message, level }),
			onTerminalInput: (handler: InputHandler) => {
				input = handler;
				return () => {
					unsubscribed = true;
				};
			},
			custom: async () => "topic",
			select: async () => undefined,
		},
	} as unknown as ExtensionContext;
	handlers.get("session_start")!(undefined, ctx);
	assert.ok(input, "session_start must register a terminal input handler");
	return { handlers, input: () => input!, unsubscribed: () => unsubscribed };
}

test("alt+w jumps to the worktree's Rex tab and spawns a replacement when none exists", async (t) => {
	const f = fixture(t);
	const notifications: Array<{ message: string; level?: string }> = [];
	await f.invoke("worktree_create", { branchName: "topic" });
	const hotkey = hotkeySession(notifications, f.terminal, f.root);

	// Unrelated keys pass through untouched, including a bare escape.
	assert.equal(hotkey.input()("w"), undefined);
	assert.equal(hotkey.input()("\x1b"), undefined);

	// The recorded tab is focused without spawning a duplicate.
	assert.deepEqual(hotkey.input()("\x1bw"), { consume: true });
	await waitFor(() => f.state.active === target.windowId);
	assert.equal(f.windows.size, 1, "no duplicate tab may be spawned");
	assert.match(notifications.at(-1)!.message, /Switched to Rex tab/);

	// A closed tab is replaced, and the registry records the new target.
	f.windows.clear();
	f.state.active = "window:keep";
	hotkey.input()("\x1bw");
	await waitFor(() => f.state.active === target.windowId && f.windows.size === 1);
	assert.deepEqual(f.registry().worktrees.topic.terminal, target);
	assert.equal(hotkey.unsubscribed(), false);

	// Shutdown stops the hotkey.
	hotkey.handlers.get("session_shutdown")!(undefined, undefined);
	assert.equal(hotkey.unsubscribed(), true);
});

test("alt+w outside a git repository only reports an error", async (t) => {
	const f = fixture(t);
	const notifications: Array<{ message: string; level?: string }> = [];
	const hotkey = hotkeySession(notifications, f.terminal, path.dirname(f.root));
	assert.deepEqual(hotkey.input()("\x1bw"), { consume: true });
	await waitFor(() => notifications.some((n) => /not inside a git repository/.test(n.message)));
});
