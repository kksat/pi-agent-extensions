/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test, type TestContext } from "node:test";
import type { ExtensionAPI, ExtensionCommandContext } from "@earendil-works/pi-coding-agent";
import {
	DEFAULT_MODELS,
	loadPrWatchConfig,
	parsePrWatchConfig,
	worktreePathFor,
} from "./config.ts";
import { isValidRepoSpec, parseGitHubRepoUrl, planAdd, planAddModel, planRemoveModel, resolveMainCheckout, resolveRemote, sanitizeName, scopedModelCandidates } from "./add.ts";
import extension from "./index.ts";
import { acquireLock, loadState, saveState, stateKey, emptyState } from "./state.ts";
import {
	chooseMergeMethod,
	createPr,
	mergePr,
	parseMergeArgs,
	parsePrNumber,
	rebaseOnDefault,
	resolvePr,
	setDraft,
	type Run,
} from "./pr.ts";
import { buildReviewPrompt, shellQuote, type PrInfo } from "./prompt.ts";
import { renderServiceUnit, renderTimerUnit, timerUnitName, type UnitResult } from "./units.ts";
import { pollRepo, type PollRuntime } from "./poll.ts";

function tempDir(t: TestContext): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pr-watch-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	return dir;
}

test("parsePrWatchConfig applies defaults and requires repos", () => {
	assert.deepEqual(parsePrWatchConfig({}).repos, []);
	assert.throws(() => parsePrWatchConfig({ repos: "nope" }), /"repos" must be an array/);
	const cfg = parsePrWatchConfig({
		repos: [{ repo: "o/r", path: "/abs/repo" }],
	});
	assert.equal(cfg.repos.length, 1);
	assert.equal(cfg.repos[0].name, "r");
	assert.deepEqual(cfg.repos[0].models, DEFAULT_MODELS);
	assert.equal(cfg.repos[0].mode, "rex");
	assert.equal(cfg.repos[0].interval, "10min");
	assert.equal(cfg.repos[0].post, false);
	assert.equal(cfg.repos[0].enabled, true);
	assert.equal(cfg.repos[0].ignoreBots, true);
	assert.equal(cfg.repos[0].ignoreWip, true);
	assert.equal(cfg.repos[0].reReviewFromReviewWorktree, false);
	assert.deepEqual(cfg.repos[0].ignoreLabels, []);
	assert.equal(cfg.repos[0].onlyAuthors, undefined);
	assert.equal(cfg.repos[0].rexSession, undefined);
	assert.ok(path.isAbsolute(cfg.stateDir));
	const withSession = parsePrWatchConfig({
		defaults: { rexSession: "session:default-1", ignoreLabels: ["Skip-Review"] },
		repos: [
			{ repo: "o/r", path: "/abs" },
			{ repo: "o/s", path: "/abs2", rexSession: "session:override-2", ignoreLabels: ["no-ai"], ignoreBots: false },
		],
	});
	assert.equal(withSession.repos[0].rexSession, "session:default-1");
	assert.equal(withSession.repos[1].rexSession, "session:override-2");
	// ignore labels are lowercased for case-insensitive matching
	assert.deepEqual(withSession.repos[0].ignoreLabels, ["skip-review"]);
	assert.deepEqual(withSession.repos[1].ignoreLabels, ["no-ai"]);
	assert.equal(withSession.repos[0].ignoreBots, true);
	assert.equal(withSession.repos[1].ignoreBots, false);
	const withModels = parsePrWatchConfig({
		defaults: { models: [{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" }] },
		repos: [
			{ repo: "o/r", path: "/abs" },
			{ repo: "o/s", path: "/abs2", models: [{ alias: "neon", model: "google-vertex/gemini-4-neon" }, { alias: "astra", model: "azure/gpt-6.3-astra" }] },
		],
	});
	assert.deepEqual(withModels.repos[0].models, [{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" }]);
	assert.deepEqual(withModels.repos[1].models?.map((m) => m.alias), ["neon", "astra"]);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", models: [{ alias: "Bad Name", model: "x" }] }] }), /alias/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", models: [{ alias: "dup", model: "x" }, { alias: "DUP", model: "y" }] }] }), /Duplicate models alias/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", models: [{ alias: "a" }] }] }), /"model" is required/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", models: [{ alias: "a", model: "x", extra: 1 }] }] }), /Unknown option/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", models: [{ "alias": "a" }] }], defaults: { models: "nope" } }), /"models" must be an array/);
	const allow = parsePrWatchConfig({
		defaults: { onlyAuthors: ["Alice", "BOB"], reReviewFromReviewWorktree: true },
		repos: [{ repo: "o/r", path: "/abs" }],
	});
	assert.deepEqual(allow.repos[0].onlyAuthors, ["alice", "bob"]);
	assert.equal(allow.repos[0].reReviewFromReviewWorktree, true);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", onlyAuthors: [123] }] }), /onlyAuthors/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", ignoreLabels: ["", 3] }] }), /ignoreLabels/);
	assert.throws(() => parsePrWatchConfig({ defaults: { ignoreLabels: "nope" }, repos: [{ repo: "o/r", path: "/abs" }] }), /ignoreLabels/);
});

test("parsePrWatchConfig validates strictly", () => {
	const base = { repos: [{ repo: "o/r", path: "/abs/repo" }] };
	assert.throws(() => parsePrWatchConfig({ ...base, bogus: true }), /Unknown option "bogus"/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "noslash", path: "/abs" }] }), /owner\/name/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "relative" }] }), /absolute path/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", interval: "every day" }] }), /systemd time span/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", mode: "vibes" }] }), /"mode"/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", name: "bad name!" }] }), /name must match|must match/);
	assert.throws(() => parsePrWatchConfig({
		repos: [
			{ name: "a", repo: "o/one", path: "/abs/one" },
			{ name: "A", repo: "o/two", path: "/abs/two" },
		],
	}), /Duplicate repo name/);
	assert.throws(() => parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", unknown: 1 }] }), /Unknown option "repos\[0\]\.unknown"/);
});

test("loadPrWatchConfig reads <agentDir>/pr-watch.json and defaults to empty when missing", (t) => {
	const dir = tempDir(t);
	assert.deepEqual(loadPrWatchConfig(dir).repos, []);
	fs.writeFileSync(path.join(dir, "pr-watch.json"), JSON.stringify({ repos: [{ repo: "o/r", path: "/abs" }] }));
	assert.equal(loadPrWatchConfig(dir).repos[0].name, "r");
	fs.writeFileSync(path.join(dir, "pr-watch.json"), "{nope");
	assert.throws(() => loadPrWatchConfig(dir), /Cannot parse/);
});

test("worktreePathFor builds sibling <checkout>-pr<N>", () => {
	assert.equal(worktreePathFor("/home/u/dev/sap_operations", 228), "/home/u/dev/sap_operations-pr228");
	assert.equal(worktreePathFor("/home/u/dev/sap_operations", 228, "glm"), "/home/u/dev/sap_operations-pr228-glm");
});

test("acquireLock blocks a second poll and expires stale locks", (t) => {
	const dir = tempDir(t);
	const release = acquireLock(dir, "app", 1_000);
	assert.throws(() => acquireLock(dir, "app", 1_000), /already running/);
	// Stale lock (2h old) is reclaimed.
	const staleAt = 1_000 + 61 * 60 * 1000;
	const release2 = acquireLock(dir, "app", staleAt);
	release();
	release2();
});

test("state roundtrip keeps handled entries and backs up corrupt files", (t) => {
	const dir = tempDir(t);
	const file = path.join(dir, "state-app.json");
	const state = emptyState();
	state.handled[stateKey(1, "abc")] = { pr: 1, sha: "abc", at: 1, mode: "headless", worktree: "/wt", url: "u", title: "t" };
	saveState(file, state);
	assert.deepEqual(Object.keys(loadState(file).handled), [stateKey(1, "abc")]);
	fs.writeFileSync(file, "garbage{");
	assert.deepEqual(loadState(file).handled, {});
	assert.ok(fs.readdirSync(dir).some((f) => f.startsWith("state-app.json.corrupt-")));
});

const samplePr: PrInfo = {
	number: 228,
	title: "Fix the thing",
	url: "https://github.com/SAPonRHEL/sap_operations/pull/228",
	headRefOid: "deadbeefcafe1234",
	headRefName: "fix-thing",
	baseRefName: "main",
	author: "kksat",
	isCrossRepository: false,
};

test("buildReviewPrompt is trusted-repo aware and embeds the deliverable", () => {
	const repo = parsePrWatchConfig({ repos: [{ repo: "SAPonRHEL/sap_operations", path: "/abs", post: false }] }).repos[0];
	const prompt = buildReviewPrompt(repo, samplePr, "/wt/sap_operations-pr228");
	assert.match(prompt, /Review PR #228/);
	assert.match(prompt, /gh pr diff 228 --repo SAPonRHEL\/sap_operations/);
	assert.match(prompt, /trusted/);
	assert.doesNotMatch(prompt, /untrusted/);
	assert.doesNotMatch(prompt, /outputFile/);
	assert.match(prompt, /reply with the review as markdown/i);
	assert.match(prompt, /Do NOT post anything to GitHub/);
	assert.match(prompt, /Complexity vs\. value/);
	assert.match(prompt, /pr-review\/SKILL\.md/);
	assert.match(prompt, /user-level\/global `pr-review` skill/);
	const posting = parsePrWatchConfig({ repos: [{ repo: "o/r", path: "/abs", post: true }] }).repos[0];
	assert.match(buildReviewPrompt(posting, samplePr, "/wt"), /gh pr review 228/);
});

test("shellQuote single-quotes safely", () => {
	assert.equal(shellQuote("plain"), "'plain'");
	assert.equal(shellQuote("it's"), `'it'\\''s'`);
});

test("rendered units carry the poll command, PATH and the interval", () => {
	const repo = parsePrWatchConfig({ repos: [{ repo: "SAPonRHEL/sap_operations", path: "/abs/repo with space", interval: "15min", name: "sap" }] }).repos[0];
	const service = renderServiceUnit(repo, "/home/u/.linuxbrew/bin/pi", "/usr/bin:/bin", "/home/u");
	assert.match(service, /ExecStart=\/home\/u\/\.linuxbrew\/bin\/pi -p --no-session "\/pr-watch poll sap"/);
	assert.match(service, /WorkingDirectory=\/abs\/repo with space/);
	assert.match(service, /Environment=PATH=\/usr\/bin:\/bin/);
	const timer = renderTimerUnit(repo);
	assert.match(timer, /OnUnitActiveSec=15min/);
	assert.match(timer, /Persistent=true/);
	assert.equal(timerUnitName("SAP_Ops"), "pi-pr-watch-sap_ops.timer");
});

function fakeRuntime(t: TestContext, prs: unknown[], launched: string[]): PollRuntime {
	const dir = tempDir(t);
	const checkout = path.join(dir, "checkout");
	fs.mkdirSync(checkout);
	return {
		env: { PATH: "/usr/bin" },
		piBin: "/usr/bin/pi",
		now: () => 1_000,
		spawnHeadless: (_piBin, args) => { launched.push(args[args.length - 1] as string); },
		run: async (command, args) => {
			if (command === "git" && args.includes("rev-parse") && args.includes("HEAD")) {
				// Honor the real git for worktree HEAD lookups (used by the review-worktree skip).
				const { execFileSync } = await import("node:child_process");
				return { stdout: `${execFileSync("git", ["-C", args[1], "rev-parse", "HEAD"], { encoding: "utf8" })}\n`, stderr: "" };
			}
			if (command === "git" && args.includes("rev-parse") && args.includes("--is-inside-work-tree")) return { stdout: "true\n", stderr: "" };
			if (command === "git" && args.includes("rev-parse")) return { stdout: `${checkout}\n`, stderr: "" };
			if (command === "gh") return { stdout: JSON.stringify(prs), stderr: "" };
			return { stdout: "", stderr: "" };
		},
	};
}

const sampleGhPr = {
	number: 42,
	title: "Add feature",
	url: "https://github.com/o/r/pull/42",
	headRefOid: "a".repeat(40),
	headRefName: "feature",
	baseRefName: "main",
	author: { login: "kksat" },
	isCrossRepository: false,
	labels: [],
	isDraft: false,
};

test("pollRepo skips dependabot, renovate, WIP/draft and ignored-label PRs without recording them", async (t) => {
	const dir = tempDir(t);
	const config = parsePrWatchConfig({
		stateDir: path.join(dir, "state"),
		repos: [{ repo: "o/r", path: path.join(dir, "checkout"), name: "app", mode: "headless", ignoreLabels: ["no-ai"], onlyAuthors: ["kksat"] }],
	});
	fs.mkdirSync(config.repos[0].path);
	const ignoredPrs = [
		{ ...sampleGhPr, number: 1, headRefOid: "1".repeat(40), author: { login: "dependabot[bot]" } },
		{ ...sampleGhPr, number: 2, headRefOid: "2".repeat(40), author: { login: "app/renovate" } },
		{ ...sampleGhPr, number: 3, headRefOid: "3".repeat(40), title: "[WIP] rework the module" },
		{ ...sampleGhPr, number: 4, headRefOid: "4".repeat(40), title: "wip: rework" },
		{ ...sampleGhPr, number: 5, headRefOid: "5".repeat(40), isDraft: true },
		{ ...sampleGhPr, number: 6, headRefOid: "6".repeat(40), labels: [{ name: "No-AI" }] },
		{ ...sampleGhPr, number: 7, headRefOid: "7".repeat(40), author: { login: "Someone-Else" } },
	];
	const launched: string[] = [];
	const runtime = fakeRuntime(t, ignoredPrs, launched);
	const outcome = await pollRepo(config.repos[0], config, runtime);
	assert.deepEqual(outcome.errors, []);
	assert.equal(outcome.launched.length, 0);
	assert.deepEqual(outcome.ignored.map((i) => i.pr).sort(), [1, 2, 3, 4, 5, 6, 7]);
	// nothing recorded, so a PR that stops being ignored later gets reviewed
	const state = loadState(path.join(dir, "state", "state-app.json"));
	assert.deepEqual(Object.keys(state.handled), []);

	// toggle the built-ins off and drop the label filter: everything launches
	const open = parsePrWatchConfig({
		stateDir: path.join(dir, "state2"),
		repos: [{ repo: "o/r", path: config.repos[0].path, name: "app", mode: "headless", ignoreBots: false, ignoreWip: false, ignoreLabels: [] }],
	});
	const launchedAll: string[] = [];
	const openOutcome = await pollRepo(open.repos[0], open, fakeRuntime(t, ignoredPrs, launchedAll));
	assert.equal(openOutcome.launched.length, ignoredPrs.length);
	assert.equal(openOutcome.ignored.length, 0);
});

test("pollRepo multi-model: one review per configured model, alias worktrees, per-alias dedup", async (t) => {
	const dir = tempDir(t);
	const checkout = path.join(dir, "checkout");
	fs.mkdirSync(checkout);
	// glm review worktree HEADed at the PR head -> glm must skip; neon must launch.
	const reviewWt = path.join(dir, "checkout-pr42-glm");
	fs.mkdirSync(reviewWt);
	const { execFileSync } = await import("node:child_process");
	const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git(["init", "-q"], reviewWt);
	git(["commit", "-qm", "glm pass", "--allow-empty"], reviewWt);
	const glmSha = git(["rev-parse", "HEAD"], reviewWt);
	const pr = { ...sampleGhPr, headRefOid: glmSha };
	const config = parsePrWatchConfig({
		stateDir: path.join(dir, "state"),
		repos: [{ repo: "o/r", path: checkout, name: "app", mode: "headless", models: [
			{ alias: "neon", model: "google-vertex/gemini-4-neon" },
			{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" },
		] }],
	});
	const launched: string[] = [];
	const outcome = await pollRepo(config.repos[0], config, fakeRuntime(t, [pr], launched));
	assert.deepEqual(outcome.errors, []);
	assert.equal(outcome.launched.length, 1);
	assert.equal(outcome.launched[0].alias, "neon");
	assert.equal(outcome.skipped, 0);
	assert.deepEqual(outcome.ignored, [{ pr: 42, reason: "updated from its review worktree (glm)" }]);
	assert.match(launched[0], /Review PR #42 on o\/r/);
	// state keyed per alias
	const state = loadState(path.join(dir, "state", "state-app.json"));
	assert.deepEqual(Object.keys(state.handled), [stateKey(42, glmSha, "neon")]);

	// Re-poll: neon is recorded, glm still skipped by worktree provenance -> nothing launches
	const outcome2 = await pollRepo(config.repos[0], config, fakeRuntime(t, [pr], []));
	assert.equal(outcome2.launched.length, 0);
	assert.equal(outcome2.skipped, 1);
	assert.equal(outcome2.ignored.length, 1);
});

test("pollRepo skips pushes that originate from the review worktree itself", async (t) => {
	const dir = tempDir(t);
	const checkout = path.join(dir, "checkout");
	fs.mkdirSync(checkout);
	// A real git repo standing in for the review worktree, HEADed at the new SHA.
	const reviewWt = path.join(dir, "checkout-pr42-gemini-4-neon");
	fs.mkdirSync(reviewWt);
	const { execFileSync } = await import("node:child_process");
	const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git(["init", "-q"], reviewWt);
	git(["commit", "-qm", "fix from review worktree", "--allow-empty"], reviewWt);
	const wtSha = git(["rev-parse", "HEAD"], reviewWt);
	const pushed = { ...sampleGhPr, headRefOid: wtSha };
	const config = parsePrWatchConfig({
		stateDir: path.join(dir, "state"),
		repos: [{ repo: "o/r", path: checkout, name: "app", mode: "headless" }],
	});
	const launched: string[] = [];
	const runtime = fakeRuntime(t, [pushed], launched);
	const outcome = await pollRepo(config.repos[0], config, runtime);
	assert.deepEqual(outcome.errors, []);
	assert.equal(outcome.launched.length, 0);
	assert.deepEqual(outcome.ignored, [{ pr: 42, reason: "updated from its review worktree (gemini-4-neon)" }]);
	assert.equal(launched.length, 0);

	// Escape hatch: reReviewFromReviewWorktree re-enables re-review
	const optedIn = parsePrWatchConfig({
		stateDir: path.join(dir, "state2"),
		repos: [{ repo: "o/r", path: checkout, name: "app", mode: "headless", reReviewFromReviewWorktree: true }],
	});
	const launched2: string[] = [];
	const outcome2 = await pollRepo(optedIn.repos[0], optedIn, fakeRuntime(t, [pushed], launched2));
	assert.equal(outcome2.launched.length, 1);
	assert.equal(launched2.length, 1);

	// A push from anywhere else (worktree HEAD != PR head) re-triggers as usual
	const other = { ...sampleGhPr, headRefOid: "e".repeat(40) };
	const launched3: string[] = [];
	const outcome3 = await pollRepo(config.repos[0], config, fakeRuntime(t, [other], launched3));
	assert.equal(outcome3.launched.length, 1);
});

test("pollRepo launches one review per new head SHA and never relaunches", async (t) => {
	const dir = tempDir(t);
	const config = parsePrWatchConfig({
		stateDir: path.join(dir, "state"),
		repos: [{ repo: "o/r", path: path.join(dir, "checkout"), name: "app", mode: "headless" }],
	});
	fs.mkdirSync(config.repos[0].path);
	const launched: string[] = [];
	const runtime = fakeRuntime(t, [sampleGhPr], launched);
	const first = await pollRepo(config.repos[0], config, runtime);
	assert.deepEqual(first.errors, []);
	assert.equal(first.launched.length, 1);
	assert.equal(first.launched[0].pr, 42);
	assert.equal(launched.length, 1);
	assert.match(launched[0], /Review PR #42 on o\/r/);

	const second = await pollRepo(config.repos[0], config, runtime);
	assert.equal(second.launched.length, 0);
	assert.equal(second.skipped, 1);
	assert.equal(launched.length, 1);

	// A force-push (new head SHA) triggers a fresh review.
	const updated = { ...sampleGhPr, headRefOid: "b".repeat(40) };
	const runtimeUpdated = fakeRuntime(t, [updated], launched);
	const third = await pollRepo(config.repos[0], config, runtimeUpdated);
	assert.equal(third.launched.length, 1);
	assert.equal(launched.length, 2);
});

function tempAgentDir(t: TestContext, config: string): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "pi-pr-watch-agent-"));
	t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
	const previous = process.env.PI_CODING_AGENT_DIR;
	process.env.PI_CODING_AGENT_DIR = dir;
	t.after(() => {
		if (previous === undefined) delete process.env.PI_CODING_AGENT_DIR;
		else process.env.PI_CODING_AGENT_DIR = previous;
	});
	fs.writeFileSync(path.join(dir, "pr-watch.json"), config);
	return dir;
}

function collectCommand() {
	let command: { description?: string; getArgumentCompletions?: (prefix: string) => Promise<unknown>; handler?: (args: string, ctx: unknown) => Promise<void> } | undefined;
	extension({
		registerCommand: (_name: string, cmd: typeof command) => { command = cmd; },
		registerTool: () => {},
		on: () => () => {},
	} as Pick<ExtensionAPI, "registerCommand" | "registerTool" | "on"> as ExtensionAPI);
	assert.ok(command);
	return command!;
}

test("getArgumentCompletions survives a stale config that a running session cannot parse", async (t) => {
	// Regression: config gained onlyAuthors while the old extension was loaded; pi crashed
	// with an uncaught exception from getArgumentCompletions during autocomplete.
	tempAgentDir(t, JSON.stringify({ repos: [{ repo: "o/r", path: "/abs", onlyAuthors: ["kksat"], futureOption: true }] }));
	const command = collectCommand();
	assert.deepEqual(await command.getArgumentCompletions?.("poll"), [
		{ value: "poll", label: "poll" },
	]);
	assert.deepEqual(await command.getArgumentCompletions?.("poll "), []);
});

test("getArgumentCompletions completes repo names with a valid config", async (t) => {
	tempAgentDir(t, JSON.stringify({ repos: [{ repo: "o/r", path: "/abs", name: "sap_operations" }] }));
	const command = collectCommand();
	const items = await command.getArgumentCompletions?.("poll sap") as Array<{ value: string }>;
	assert.deepEqual(items.map((i) => i.value), ["poll sap_operations"]);
});

test("handler reports an invalid config without throwing", async (t) => {
	tempAgentDir(t, "{ not json");
	const command = collectCommand();
	const messages: string[] = [];
	const ctx = {
		mode: "print",
		ui: { notify: (msg: string) => messages.push(msg) },
	} as unknown as ExtensionCommandContext;
	const previousExitCode = process.exitCode;
	process.exitCode = 0;
	await command.handler?.("", ctx);
	assert.equal(process.exitCode, 1);
	process.exitCode = previousExitCode;
});

test("parseGitHubRepoUrl handles ssh, https, enterprise and rejects non-GitHub", () => {
	assert.equal(parseGitHubRepoUrl("git@github.com:SAPonRHEL/sap_operations.git"), "SAPonRHEL/sap_operations");
	assert.equal(parseGitHubRepoUrl("git@github.com:SAPonRHEL/sap_operations"), "SAPonRHEL/sap_operations");
	assert.equal(parseGitHubRepoUrl("https://github.com/SAPonRHEL/sap_operations.git"), "SAPonRHEL/sap_operations");
	assert.equal(parseGitHubRepoUrl("ssh://git@github.com/SAPonRHEL/sap_operations.git"), "SAPonRHEL/sap_operations");
	assert.equal(parseGitHubRepoUrl("https://ghe.example.com/org/team/repo.git"), undefined);
	assert.equal(parseGitHubRepoUrl("https://ghe.example.com/org/repo.git"), "ghe.example.com/org/repo");
	assert.equal(parseGitHubRepoUrl("not a url"), undefined);
	assert.ok(isValidRepoSpec("owner/repo"));
	assert.ok(isValidRepoSpec("host.example.com/owner/repo"));
	assert.ok(!isValidRepoSpec("owner/repo/extra/deep"));
	assert.ok(!isValidRepoSpec("owner repo"));
	assert.equal(sanitizeName("SAP Operations!"), "sap-operations");
});

test("planAdd adds a repo, derives a unique name, and detects existing entries", () => {
	const added = planAdd({ configText: "{}", path: "/abs/main", repo: "octo/hello" });
	assert.equal(added.kind, "added");
	if (added.kind !== "added") return;
	assert.equal(added.name, "hello");
	assert.deepEqual(JSON.parse(added.text).repos, [{ name: "hello", repo: "octo/hello", path: path.resolve("/abs/main") }]);

	// Second repo sanitizes; name collision gets a numeric suffix
	const twice = planAdd({ configText: added.text, path: "/abs/other", repo: "octo/other-project" });
	assert.equal(twice.kind, "added");
	const hello2 = planAdd({ configText: twice.kind === "added" ? twice.text : added.text, path: "/abs/main2", repo: "octo2/hello" });
	assert.equal(hello2.kind, "added");
	if (hello2.kind === "added") assert.equal(hello2.name, "hello-2");

	// Same repo again -> exists, no duplicate, config untouched
	const again = planAdd({ configText: added.text, path: "/elsewhere", repo: "octo/hello" });
	assert.equal(again.kind, "exists");
	if (again.kind === "exists") assert.equal(again.name, "hello");

	// Explicit name override; invalid and duplicate names rejected
	const named = planAdd({ configText: "{}", path: "/abs", repo: "o/r", name: "my-name" });
	assert.equal(named.kind === "added" && named.name, "my-name");
	assert.throws(() => planAdd({ configText: "{}", path: "/abs", repo: "o/r", name: "bad name!" }), /Invalid name/);
	assert.throws(() => planAdd({ configText: added.text, path: "/abs/x", repo: "o/r2", name: "hello" }), /already used/);
	assert.throws(() => planAdd({ configText: "{ not json", path: "/abs", repo: "o/r" }), /not valid JSON/);
	assert.throws(() => planAdd({ configText: "[]", path: "/abs", repo: "o/r" }), /JSON object/);
});

test("resolveMainCheckout and resolveRemote follow a worktree back to the primary checkout", async (t) => {
	const dir = tempDir(t);
	const main = path.join(dir, "main");
	fs.mkdirSync(main);
	const { execFileSync } = await import("node:child_process");
	const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git(["init", "-q"], main);
	git(["commit", "-qm", "init", "--allow-empty"], main);
	git(["remote", "add", "origin", "git@github.com:octo/hello.git"], main);
	const wt = path.join(dir, "wt");
	git(["worktree", "add", "-q", wt], main);

	const run = async (command: string, args: string[], opts: { cwd?: string } = {}) => ({
		stdout: execFileSync(command, args, { encoding: "utf8", cwd: opts.cwd }),
		stderr: "",
	});

	// The linked worktree resolves back to the primary checkout.
	const wtRoot = (await run("git", ["-C", wt, "rev-parse", "--show-toplevel"], {})).stdout.trim();
	assert.equal(wtRoot, wt);
	assert.equal(await resolveMainCheckout(wtRoot, run), fs.realpathSync(main));
	assert.equal(await resolveMainCheckout(main, run), fs.realpathSync(main));

	const remote = await resolveRemote(fs.realpathSync(main), run);
	assert.equal(remote?.name, "origin");
	assert.equal(parseGitHubRepoUrl(remote?.url ?? ""), "octo/hello");
});

test("/pr-watch add registers the primary checkout from inside a worktree", async (t) => {
	const dir = tempDir(t);
	const main = path.join(dir, "proj");
	fs.mkdirSync(main);
	const { execFileSync } = await import("node:child_process");
	const git = (args: string[], cwd: string) => execFileSync("git", args, { cwd, encoding: "utf8" }).trim();
	git(["init", "-q"], main);
	git(["commit", "-qm", "init", "--allow-empty"], main);
	git(["remote", "add", "origin", "git@github.com:octo/added-wt.git"], main);
	const wt = path.join(dir, "proj-wt");
	git(["worktree", "add", "-q", wt, "-b", "wt-branch"], main);

	const agentDir = tempAgentDir(t, "{}");
	const command = collectCommand();
	const messages: string[] = [];
	const ctx = {
		cwd: wt, // the session runs inside the worktree
		mode: "tui",
		ui: { notify: (msg: string) => messages.push(msg) },
	} as unknown as ExtensionCommandContext;
	await command.handler?.("add", ctx);
	const written = JSON.parse(fs.readFileSync(path.join(agentDir, "pr-watch.json"), "utf8")) as { repos: Array<Record<string, string>> };
	assert.deepEqual(written.repos, [{ name: "added-wt", repo: "octo/added-wt", path: fs.realpathSync(main) }]);
	// Running add again is idempotent
	messages.length = 0;
	await command.handler?.("add", ctx);
	assert.match(messages.join("\n"), /Already configured/);
	assert.equal(JSON.parse(fs.readFileSync(path.join(agentDir, "pr-watch.json"), "utf8")).repos.length, 1);
});

test("scopedModelCandidates prefers enabledModels from settings.json, falls back to session scope", (t) => {
	const dir = tempDir(t);
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ enabledModels: ["google-vertex/gemini-4-neon", "enmaas/rits/zai-org/glm-5-3:high", "google-vertex/gemini-4-neon"] }));
	assert.deepEqual(scopedModelCandidates(dir), ["google-vertex/gemini-4-neon", "enmaas/rits/zai-org/glm-5-3:high"]);
	// No settings file -> session snapshot is used
	fs.rmSync(path.join(dir, "settings.json"));
	assert.deepEqual(scopedModelCandidates(dir, [{ model: { provider: "azure", id: "gpt-6.3-astra" } }, { model: { provider: "enmaas", id: "x" } }]), ["azure/gpt-6.3-astra", "enmaas/x"]);
	// Empty everything -> empty
	assert.deepEqual(scopedModelCandidates(dir, []), []);
});

test("planAddModel adds the first model to a repo", () => {
	const base = JSON.stringify({ repos: [{ name: "app", repo: "o/r", path: "/abs" }] });
	const added = planAddModel({ configText: base, repo: "app", model: "enmaas/rits/zai-org/glm-5-3", alias: "glm" });
	assert.equal(added.kind, "added");
	if (added.kind !== "added") return;
	const written = JSON.parse(added.text);
	assert.deepEqual(written.repos[0].models, [{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" }]);
});

test("planAddModel appends to existing models, rejects duplicates and bad aliases", () => {
	const base = JSON.stringify({ repos: [{ name: "app", repo: "o/r", path: "/abs", models: [{ alias: "neon", model: "google-vertex/gemini-4-neon" }] }] });
	const added = planAddModel({ configText: base, repo: "app", model: "enmaas/rits/zai-org/glm-5-3", alias: "glm" });
	assert.equal(added.kind, "added");
	if (added.kind === "added") {
		assert.deepEqual(added.targets.map((t) => t.alias), ["neon", "glm"]);
	}
	assert.throws(() => planAddModel({ configText: base, repo: "app", model: "other/model", alias: "NEON" }), /already used/);
	assert.throws(() => planAddModel({ configText: base, repo: "app", model: "google-vertex/gemini-4-neon", alias: "other" }), /already configured/);
	assert.throws(() => planAddModel({ configText: base, repo: "app", model: "x/y", alias: "bad name" }), /Invalid alias/);
	assert.throws(() => planAddModel({ configText: base, repo: "missing", model: "x/y", alias: "glm2" }), /No repo named/);
	assert.throws(() => planAddModel({ configText: "{ nope", repo: "app", model: "x/y", alias: "glm3" }), /not valid JSON/);
});

test("/pr-watch model adds the picked scoped model to a repo with no models yet", async (t) => {
	const dir = tempAgentDir(t, JSON.stringify({ repos: [{ name: "app", repo: "o/r", path: "/abs" }] }));
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ enabledModels: ["google-vertex/gemini-4-neon", "enmaas/rits/zai-org/glm-5-3"] }));
	const command = collectCommand();
	const messages: string[] = [];
	const ctx = {
		mode: "tui", cwd: "/",
		ui: {
			select: async (_title: string, options: string[]) => options[1], // pick glm
			input: async () => "glm",
			confirm: async () => { throw new Error("no migration prompt should be shown"); },
			notify: (msg: string) => messages.push(msg),
		},
	} as unknown as ExtensionCommandContext;
	await command.handler?.("model app", ctx);
	const written = JSON.parse(fs.readFileSync(path.join(dir, "pr-watch.json"), "utf8"));
	assert.deepEqual(written.repos[0].models, [{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" }]);
	assert.match(messages.join("\n"), /reviewers now: glm=/);
});

test("/pr-watch model appends to existing models", async (t) => {
	const dir = tempAgentDir(t, JSON.stringify({ repos: [{ name: "app", repo: "o/r", path: "/abs", models: [{ alias: "neon", model: "google-vertex/gemini-4-neon" }] }] }));
	fs.writeFileSync(path.join(dir, "settings.json"), JSON.stringify({ enabledModels: ["google-vertex/gemini-4-neon", "enmaas/rits/zai-org/glm-5-3"] }));
	const command = collectCommand();
	const ctx = {
		mode: "tui", cwd: "/",
		ui: {
			select: async (_title: string, options: string[]) => options[1],
			input: async () => "glm",
			confirm: async () => true,
			notify: () => {},
		},
	} as unknown as ExtensionCommandContext;
	await command.handler?.("model", ctx);
	const written = JSON.parse(fs.readFileSync(path.join(dir, "pr-watch.json"), "utf8"));
	assert.deepEqual(written.repos[0].models.map((m: { alias: string }) => m.alias), ["neon", "glm"]);
});

test("/pr-watch unmodel removes a model by alias, refuses to remove the last one", async (t) => {
	const dir = tempAgentDir(t, JSON.stringify({ repos: [{ name: "app", repo: "o/r", path: "/abs", models: [
		{ alias: "neon", model: "google-vertex/gemini-4-neon" },
		{ alias: "glm", model: "enmaas/rits/zai-org/glm-5-3" },
	] }] }));
	const command = collectCommand();
	const messages: string[] = [];
	const ctx = {
		mode: "tui", cwd: "/",
		ui: {
			select: async () => { throw new Error("alias given; picker must not open"); },
			input: async () => { throw new Error("not expected"); },
			confirm: async () => true,
			notify: (msg: string) => messages.push(msg),
		},
	} as unknown as ExtensionCommandContext;
	await command.handler?.("unmodel app glm", ctx);
	const written = JSON.parse(fs.readFileSync(path.join(dir, "pr-watch.json"), "utf8"));
	assert.deepEqual(written.repos[0].models, [{ alias: "neon", model: "google-vertex/gemini-4-neon" }]);
	assert.match(messages.join("\n"), /Removed "glm"/);
	// Removing the last reviewer is refused and writes nothing
	await command.handler?.("unmodel app neon", ctx);
	const after = JSON.parse(fs.readFileSync(path.join(dir, "pr-watch.json"), "utf8"));
	assert.deepEqual(after.repos[0].models, [{ alias: "neon", model: "google-vertex/gemini-4-neon" }]);
});

test("parsePrNumber and parseMergeArgs parse numbers, methods and flags", () => {
	assert.equal(parsePrNumber("42"), 42);
	assert.equal(parsePrNumber("#7"), 7);
	assert.throws(() => parsePrNumber("nope"), /not a PR number/);
	assert.throws(() => parsePrNumber("0"), /valid PR number/);
	assert.deepEqual(parseMergeArgs(""), { auto: false, deleteBranch: false });
	assert.deepEqual(parseMergeArgs("#42 squash"), { number: 42, method: "squash", auto: false, deleteBranch: false });
	assert.deepEqual(parseMergeArgs("42 rebase --auto --delete-branch"), { number: 42, method: "rebase", auto: true, deleteBranch: true });
	assert.throws(() => parseMergeArgs("squash squash"), /Multiple merge methods/);
	assert.throws(() => parseMergeArgs("1 2"), /Multiple PR numbers/);
	assert.throws(() => parseMergeArgs("bogus"), /Unrecognized argument/);
});

test("chooseMergeMethod honors request, then squash>rebase>merge, and errors when nothing is allowed", () => {
	assert.equal(chooseMergeMethod({ squashMergeAllowed: true, rebaseMergeAllowed: true, mergeCommitAllowed: true }), "squash");
	assert.equal(chooseMergeMethod({ squashMergeAllowed: null, rebaseMergeAllowed: true, mergeCommitAllowed: true }), "rebase");
	assert.equal(chooseMergeMethod({ squashMergeAllowed: false, rebaseMergeAllowed: false, mergeCommitAllowed: true }), "merge");
	assert.equal(chooseMergeMethod({}, "merge"), "merge");
	assert.throws(() => chooseMergeMethod({ squashMergeAllowed: false, rebaseMergeAllowed: false, mergeCommitAllowed: false }), /none of/);
});

function scripted(t: TestContext, script: Record<string, { stdout?: string; stderr?: string; fail?: boolean }>): { run: Run; calls: Array<{ command: string; args: string[] }> } {
	const calls: Array<{ command: string; args: string[] }> = [];
	return {
		calls,
		run: async (command, args) => {
			calls.push({ command, args });
			const key = [command, ...args].join(" ");
			for (const [pattern, response] of Object.entries(script)) {
				if (key.startsWith(pattern)) {
					if (response.fail) {
						const error = new Error(response.stderr ?? "failed") as Error & { stdout: string; stderr: string };
						error.stdout = response.stdout ?? "";
						error.stderr = response.stderr ?? "";
						throw error;
					}
					return { stdout: response.stdout ?? "", stderr: response.stderr ?? "" };
				}
			}
			throw new Error(`Unexpected command: ${key}`);
		},
	};
}

test("createPr pushes, does not duplicate an existing PR, and returns the new URL", async (t) => {
	const created = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "" },
		"git -C /repo rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { fail: true, stderr: "no upstream" },
		"git -C /repo remote": { stdout: "origin\n" },
		"git -C /repo push -u origin topic": { stdout: "ok" },
		"gh pr list --head topic --state open": { stdout: "[]" },
		"gh pr create --fill": { stdout: "https://github.com/o/r/pull/5\n" },
	});
	const result = await createPr("/repo", created.run);
	assert.equal(result.url, "https://github.com/o/r/pull/5");
	const existing = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "" },
		"git -C /repo rev-parse --abbrev-ref --symbolic-full-name @{upstream}": { stdout: "origin/topic\n" },
		"git -C /repo push": { stdout: "ok" },
		"gh pr list --head topic --state open": { stdout: JSON.stringify([{ number: 5, title: "x", state: "OPEN", isDraft: false, url: "https://github.com/o/r/pull/5", headRefName: "topic" }]) },
	});
	const result2 = await createPr("/repo", existing.run);
	assert.equal(result2.alreadyExists?.number, 5);
	assert.ok(!existing.calls.some((c) => c.args[0] === "pr" && c.args[1] === "create"));
	// dirty tree is refused before pushing
	const dirty = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "M file.ts\n" },
	});
	await assert.rejects(() => createPr("/repo", dirty.run), /Working tree is dirty/);
});

test("mergePr auto-detects rebase for repos without squash/merge, refuses drafts", async (t) => {
	const merged = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"gh pr view": { stdout: JSON.stringify({ number: 9, title: "x", state: "OPEN", isDraft: false, url: "u", headRefName: "topic" }) },
		"gh repo view --json squashMergeAllowed,rebaseMergeAllowed,mergeCommitAllowed": { stdout: JSON.stringify({ squashMergeAllowed: false, rebaseMergeAllowed: true, mergeCommitAllowed: false }) },
		"gh pr merge 9 --rebase": { stdout: "merged" },
	});
	const result = await mergePr("/repo", merged.run, { auto: false, deleteBranch: false });
	assert.equal(result.method, "rebase");
	assert.ok(merged.calls.some((c) => c.args[0] === "pr" && c.args[1] === "merge" && c.args.includes("--rebase")));
	const draft = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"gh pr view": { stdout: JSON.stringify({ number: 9, title: "x", state: "OPEN", isDraft: true, url: "u", headRefName: "topic" }) },
	});
	await assert.rejects(() => mergePr("/repo", draft.run, { auto: false, deleteBranch: false }), /draft/);
});

test("setDraft converts to draft and back via gh pr ready", async (t) => {
	const toDraft = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"gh pr view": { stdout: JSON.stringify({ number: 4, title: "x", state: "OPEN", isDraft: false, url: "u", headRefName: "topic" }) },
		"gh pr ready 4 --undo": { stdout: "Pull request is marked as draft" },
	});
	await setDraft("/repo", toDraft.run, undefined, true);
	assert.ok(toDraft.calls.some((c) => c.args[0] === "pr" && c.args[1] === "ready" && c.args.includes("--undo")));
	const toReady = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"gh pr view": { stdout: JSON.stringify({ number: 4, title: "x", state: "OPEN", isDraft: true, url: "u", headRefName: "topic" }) },
		"gh pr ready 4": { stdout: "Pull request is marked as ready" },
	});
	await setDraft("/repo", toReady.run, undefined, false);
	assert.ok(toReady.calls.some((c) => c.args[0] === "pr" && c.args[1] === "ready" && !c.args.includes("--undo")));
});

test("rebaseOnDefault rebases cleanly, reports up-to-date, refuses a dirty tree, and surfaces conflicts", async (t) => {
	const gitDir = tempDir(t);
	const onto = "origin/main";
	const clean = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"git -C /repo rev-parse --absolute-git-dir": { stdout: `${gitDir}\n` },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "" },
		"git -C /repo fetch origin main": { stdout: "" },
		"git -C /repo rebase origin/main": { stdout: `Successfully rebased and updated refs/heads/topic.\n` },
	});
	assert.equal((await rebaseOnDefault("/repo", clean.run)).status, "rebased");
	const upToDate = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"git -C /repo rev-parse --absolute-git-dir": { stdout: `${gitDir}\n` },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "" },
		"git -C /repo fetch origin main": { stdout: "" },
		"git -C /repo rebase origin/main": { stdout: "Current branch topic is up to date.\n" },
	});
	assert.equal((await rebaseOnDefault("/repo", upToDate.run)).status, "up-to-date");
	const dirty = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"git -C /repo rev-parse --absolute-git-dir": { stdout: `${gitDir}\n` },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "M a.ts\n" },
	});
	await assert.rejects(() => rebaseOnDefault("/repo", dirty.run), /Working tree is dirty/);
	const conflicted = scripted(t, {
		"git -C /repo rev-parse --show-toplevel": { stdout: "/repo\n" },
		"git -C /repo rev-parse --abbrev-ref HEAD": { stdout: "topic\n" },
		"git -C /repo rev-parse --absolute-git-dir": { stdout: `${gitDir}\n` },
		"gh repo view --json defaultBranchRef": { stdout: JSON.stringify({ defaultBranchRef: { name: "main" } }) },
		"git -C /repo status --porcelain": { stdout: "" },
		"git -C /repo fetch origin main": { stdout: "" },
		"git -C /repo rebase origin/main": { fail: true, stderr: "CONFLICT (content): Merge conflict in a.ts" },
		"git -C /repo diff --name-only --diff-filter=U": { stdout: "a.ts\nb.ts\n" },
		"git -C /repo log --oneline origin/main..HEAD": { stdout: "abc123 commit\n" },
	});
	const outcome = await rebaseOnDefault("/repo", conflicted.run);
	assert.equal(outcome.status, "conflicts");
	assert.deepEqual(outcome.conflicts, ["a.ts", "b.ts"]);
});
