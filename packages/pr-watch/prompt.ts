/* SPDX-License-Identifier: GPL-3.0-only
SPDX-FileCopyrightText: 2026 Kirill Satarin (@kksat)
*/

import type { RepoConfig } from "./config.ts";

export const shellQuote = (value: string): string => `'${value.replace(/'/g, `'\\''`)}'`;

export interface PrInfo {
	number: number;
	title: string;
	url: string;
	headRefOid: string;
	headRefName: string;
	baseRefName: string;
	author: string;
	isCrossRepository: boolean;
	labels: string[];
	isDraft: boolean;
}

/** Initial message for the review agent. */
export function buildReviewPrompt(repo: RepoConfig, pr: PrInfo, worktreePath: string): string {
	return [
		`Review PR #${pr.number} on ${repo.repo}: ${pr.url}`,
		`Title: ${pr.title}`,
		`Author: ${pr.author}   Base: ${pr.baseRefName}   Head: ${pr.headRefOid}${pr.headRefName ? ` (${pr.headRefName})` : ""}`,
		"",
		`The checkout at ${worktreePath} is detached at the PR head (fetched as refs/pr-watch/pr${pr.number}). It may lag a just-force-pushed PR; sanity-check with \`gh pr diff ${pr.number} --repo ${repo.repo}\` when in doubt.`,
		"",
		"This repository is trusted (pr-watch only watches repos you added). Read and run whatever in the PR serves the review — including the repo's build/test tooling when it is the honest way to verify a claim — but do not weaken, skip or disable checks to make anything pass.",
		"- Use `gh pr diff " + pr.number + " --repo " + repo.repo + "` for the full change; read files in the checkout for context.",
		"- Do not push and do not modify the branch.",
		"",
		"If the repository itself ships a `pr-review` skill (a `pr-review/SKILL.md` in the checkout, e.g. under `.agents/skills/`, `.pi/skills/` or `skills/`), use it to structure and scope the review. Do not use any user-level/global `pr-review` skill, even if one is installed for the agent.",
		"",
		"Deliverable: reply with the review as markdown — do not write it to a file. Sections:",
		"- Summary",
		"- Findings (with file:line references)",
		"- Questions",
		"- Complexity vs. value: is this PR's added complexity justified by the new functionality or bug fixes it brings? Give a clear recommendation.",
		"- Verdict (approve/comment/request-changes with a one-line rationale)",
		repo.post
			? `Then publish the same review as a PR comment: save it to a temporary file (e.g. mktemp) and run \`gh pr review ${pr.number} --repo ${repo.repo} --comment --body-file <tmpfile>\`.`
			: "Do NOT post anything to GitHub. The reply itself is the review; a human reads it and decides.",
	].join("\n");
}
