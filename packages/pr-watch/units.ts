/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

/** systemd --user unit rendering and installation for per-repo PR watch timers. */

import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs from "node:fs";
import * as path from "node:path";
import * as os from "node:os";
import { slug, type RepoConfig } from "./config.ts";

const execFileAsync = promisify(execFile);

export const timerUnitName = (name: string): string => `pi-pr-watch-${slug(name)}.timer`;
export const serviceUnitName = (name: string): string => `pi-pr-watch-${slug(name)}.service`;

export function userUnitDir(env: NodeJS.ProcessEnv = process.env): string {
	const base = env.XDG_CONFIG_HOME?.trim() || path.join(os.homedir(), ".config");
	return path.join(base, "systemd", "user");
}

/** systemd splits ExecStart on whitespace, honoring double quotes. */
function systemdQuote(arg: string): string {
	if (!/[\s"]/.test(arg)) return arg;
	if (arg.includes('"')) throw new Error(`Cannot pass argument to systemd: ${arg}`);
	return `"${arg}"`;
}

/** Escape systemd specifiers (%-escapes) interpolated into unit file values. */
const systemdEscape = (value: string): string => value.replace(/%/g, "%%");

/** Expand ~ at the start of PATH segments; systemd does not do tilde expansion. */
export function expandPath(value: string, home: string = os.homedir()): string {
	return value.split(path.delimiter)
		.map((seg) => (seg === "~" ? home : seg.startsWith("~/") || seg.startsWith("~\\") ? path.join(home, seg.slice(2)) : seg))
		.join(path.delimiter);
}

export function renderServiceUnit(repo: RepoConfig, piBin: string, basePath: string, home: string = os.homedir()): string {
	return [
		"[Unit]",
		`Description=pi pr-watch: start review agents for new PRs on ${repo.repo}`,
		"After=network-online.target",
		"Wants=network-online.target",
		"",
		"[Service]",
		"Type=oneshot",
		`WorkingDirectory=${systemdEscape(repo.path)}`,
		`Environment=HOME=${systemdEscape(home)}`,
		`Environment=PATH=${systemdEscape(basePath)}`,
		"Environment=PI_PR_WATCH=1",
		`ExecStart=${systemdEscape(systemdQuote(piBin))} -p --no-session ${systemdEscape(systemdQuote(`/pr-watch poll ${repo.name}`))}`,
		"Nice=10",
		"",
	].join("\n");
}

export function renderTimerUnit(repo: RepoConfig): string {
	return [
		"[Unit]",
		`Description=pi pr-watch: poll ${repo.repo} for new PRs every ${repo.interval}`,
		"",
		"[Timer]",
		"OnBootSec=2min",
		`OnUnitActiveSec=${repo.interval}`,
		"RandomizedDelaySec=20",
		"Persistent=true",
		"",
		"[Install]",
		"WantedBy=timers.target",
		"",
	].join("\n");
}

/** Absolute path to the pi binary; resolved at install time from PATH. */
export async function resolvePiBin(env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const which = env.PI_BIN?.trim() || (await whichAsync("pi", env));
	if (!which) throw new Error("`pi` not found on PATH; set PI_BIN to the absolute pi binary path.");
	return fs.realpathSync(which);
}

async function whichAsync(command: string, env: NodeJS.ProcessEnv): Promise<string | undefined> {
	for (const dir of (env.PATH ?? "").split(path.delimiter)) {
		if (!dir) continue;
		const candidate = path.join(dir, command);
		try {
			fs.accessSync(candidate, fs.constants.X_OK);
			const stat = fs.statSync(candidate);
			if (stat.isFile()) return candidate;
		} catch {
			// keep looking
		}
	}
	return undefined;
}

export interface UnitResult {
	repo: string;
	timer: string;
	action: "installed" | "uninstalled" | "skipped";
	detail: string;
}

async function systemctl(args: string[], exec: typeof execFileAsync = execFileAsync): Promise<string> {
	const { stdout } = await exec("systemctl", ["--user", ...args], { encoding: "utf8", timeout: 20_000 });
	return stdout.trim();
}

export async function timerState(name: string, unitDir: string = userUnitDir(), exec: typeof execFileAsync = execFileAsync): Promise<{ installed: boolean; enabled?: string; active?: string }> {
	const installed = fs.existsSync(path.join(unitDir, timerUnitName(name)));
	if (!installed) return { installed };
	const read = async (args: string[]) => {
		try { return (await systemctl(args, exec)).trim() || "unknown"; } catch { return "unknown"; }
	};
	return { installed, enabled: await read(["is-enabled", timerUnitName(name)]), active: await read(["is-active", timerUnitName(name)]) };
}

/** Install (or refresh) the per-repo timer. Idempotent: unit files are overwritten. */
export async function installTimer(
	repo: RepoConfig,
	piBin: string,
	unitDir: string = userUnitDir(),
	exec: typeof execFileAsync = execFileAsync,
	env: NodeJS.ProcessEnv = process.env,
): Promise<UnitResult> {
	fs.mkdirSync(unitDir, { recursive: true });
	const basePath = expandPath(env.PATH ?? "/usr/local/bin:/usr/bin:/bin");
	if (basePath.includes('"')) throw new Error("PATH contains a double quote; cannot write Environment=PATH.");
	const service = renderServiceUnit(repo, piBin, basePath);
	const timer = renderTimerUnit(repo);
	fs.writeFileSync(path.join(unitDir, serviceUnitName(repo.name)), service);
	fs.writeFileSync(path.join(unitDir, timerUnitName(repo.name)), timer);
	await systemctl(["daemon-reload"], exec);
	await systemctl(["enable", "--now", timerUnitName(repo.name)], exec);
	return {
		repo: repo.repo,
		timer: timerUnitName(repo.name),
		action: "installed",
		detail: `every ${repo.interval}; ${piBin} -p --no-session "/pr-watch poll ${repo.name}"`,
	};
}

/** Disable and remove the per-repo timer. Missing units are fine. */
export async function uninstallTimer(
	repo: RepoConfig,
	unitDir: string = userUnitDir(),
	exec: typeof execFileAsync = execFileAsync,
): Promise<UnitResult> {
	const timer = timerUnitName(repo.name);
	const service = serviceUnitName(repo.name);
	try { await systemctl(["disable", "--now", timer], exec); } catch { /* not enabled */ }
	for (const unit of [timer, service]) {
		try { fs.unlinkSync(path.join(unitDir, unit)); } catch (error) {
			if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
		}
	}
	await systemctl(["daemon-reload"], exec);
	return { repo: repo.repo, timer, action: "uninstalled", detail: "timer disabled and unit files removed" };
}

/** Best-effort linger so user timers run without an active login session. */
export async function enableLinger(env: NodeJS.ProcessEnv = process.env): Promise<string> {
	const user = env.USER ?? os.userInfo().username;
	try {
		await execFileAsync("loginctl", ["enable-linger", user], { encoding: "utf8", timeout: 10_000 });
		return `lingering enabled for ${user}`;
	} catch (error) {
		return `could not enable linger for ${user} (${(error as Error).message.split("\n")[0]}); timers run only while you are logged in`;
	}
}
