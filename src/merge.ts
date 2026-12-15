import { parse } from 'fetch-metadata/src/dependabot/update_metadata';
import { buildUnknownTypeMessage, upsertStatusComment } from './comment';
import { resolveConfig } from './config/index';
import type { MushinConfig } from './config/types';
import type { GitHubClient } from './github/api';
import type { GitHubCommitStatus, GitHubPR } from './github/types';
import { getHighestUpdateType, isUpdateLevelAllowed, type SemverLevel } from './update-type';

const DEPENDABOT_LOGIN = 'dependabot[bot]';
const DEPENDABOT_ID = 49699333;
const GITHUB_WEB_FLOW_ID = 19864447;
const SEMVER_LABELS: SemverLevel[] = ['major', 'minor', 'patch'];

export function isOpenDependabotPullRequest(pr: Pick<GitHubPR, 'state' | 'user'>): boolean {
	return pr.state === 'open' && pr.user.login === DEPENDABOT_LOGIN;
}

async function getPullRequestUpdateType(pr: GitHubPR, commitMessage: string): Promise<SemverLevel | undefined> {
	const dependencies = await parse(commitMessage, pr.body ?? '', pr.head.ref, pr.base.ref);
	return getHighestUpdateType(dependencies);
}

async function getVerifiedHeadMessage(
	client: GitHubClient,
	owner: string,
	repo: string,
	pr: GitHubPR,
): Promise<string | undefined> {
	let commitCount = pr.commits;
	if (commitCount === undefined) {
		const current = await client.getPR(owner, repo, pr.number);
		if (!current || current.head.sha !== pr.head.sha) {
			throw new Error(`Could not verify current PR state for ${owner}/${repo}#${pr.number}`);
		}
		commitCount = current.commits;
	}
	// GitHub's PR commits endpoint returns at most 250 commits.
	if (!Number.isInteger(commitCount) || !commitCount || commitCount > 250) {
		throw new Error(`Cannot verify commit count for ${owner}/${repo}#${pr.number}: ${commitCount}`);
	}
	const commits = await client.getPRCommits(owner, repo, pr.number);
	const head = commits.find((commit) => commit.sha === pr.head.sha);
	if (commits.length !== commitCount || new Set(commits.map((commit) => commit.sha)).size !== commitCount || !head) {
		throw new Error(`Incomplete or changed commit list for ${owner}/${repo}#${pr.number}`);
	}
	if (
		commits.some((commit) => {
			const author = commit.author;
			const committer = commit.committer;
			// GitHub signs Dependabot's commits as web-flow; a verified signature alone does not identify the author.
			const trustedCommitter =
				(committer?.login === DEPENDABOT_LOGIN && committer.id === DEPENDABOT_ID) ||
				(committer?.login === 'web-flow' && committer.id === GITHUB_WEB_FLOW_ID);
			return (
				author?.login !== DEPENDABOT_LOGIN ||
				author.id !== DEPENDABOT_ID ||
				!trustedCommitter ||
				!commit.commit.verification?.verified
			);
		})
	) {
		console.log(`[mushin] Skipping PR ${owner}/${repo}#${pr.number}: not all commits are verified Dependabot commits`);
		return undefined;
	}
	return head.commit.message;
}

async function reconcileSemverLabels(
	client: GitHubClient,
	owner: string,
	repo: string,
	pr: GitHubPR,
	highestType: SemverLevel | undefined,
): Promise<void> {
	const names = pr.labels.map((label) => label.name);
	for (const name of names) {
		const normalized = name.toLowerCase();
		if (SEMVER_LABELS.some((label) => label === normalized) && normalized !== highestType) {
			try {
				await client.removePRLabel(owner, repo, pr.number, name);
			} catch (err) {
				const current = await client.getPR(owner, repo, pr.number);
				if (!current || current.labels.some((label) => label.name.toLowerCase() === normalized)) throw err;
			}
		}
	}
	if (highestType && !names.some((name) => name.toLowerCase() === highestType)) {
		await client.addPRLabel(owner, repo, pr.number, highestType);
	}
}

/**
 * Determines whether all required checks for a PR head SHA are passing.
 * Returns true only if there are no failed/pending check runs and no failed/pending legacy commit statuses.
 */
async function areChecksPassing(client: GitHubClient, owner: string, repo: string, sha: string): Promise<boolean> {
	const [checkRuns, commitStatuses] = await Promise.all([
		client.getCheckRuns(owner, repo, sha),
		client.getCommitStatuses(owner, repo, sha),
	]);

	// If there are any incomplete or failed check runs, not ready
	for (const run of checkRuns) {
		if (run.status !== 'completed') return false;
		if (run.conclusion === 'failure' || run.conclusion === 'timed_out' || run.conclusion === 'cancelled') {
			return false;
		}
	}

	if (hasBlockingCommitStatus(commitStatuses)) return false;

	return true;
}

function hasBlockingCommitStatus(statuses: GitHubCommitStatus[]): boolean {
	return statuses.some((status) => {
		return status.state === 'failure' || status.state === 'error' || status.state === 'pending';
	});
}

/**
 * Main merge evaluation for a Dependabot PR.
 */
export async function evaluatePullRequest(
	client: GitHubClient,
	repo: Record<string, unknown>,
	prData: Record<string, unknown>,
	options: { label?: boolean; merge?: boolean } = {},
): Promise<void> {
	const owner = (repo.owner as { login: string }).login;
	const repoName = repo.name as string;
	const pr = prData as unknown as GitHubPR;

	// Only act on open PRs by Dependabot.
	if (!isOpenDependabotPullRequest(pr)) return;

	const config = await resolveConfig(client, owner, repoName, pr.labels);

	// Label override: skip
	if (config.skip) {
		console.log(`[mushin] Skipping PR ${owner}/${repoName}#${pr.number} (mushin:skip)`);
		return;
	}

	const shouldLabel = options.label && config.labelSemver;
	const shouldMerge = options.merge !== false && !pr.draft;
	if (!shouldLabel && !shouldMerge) return;

	const commitMessage = await getVerifiedHeadMessage(client, owner, repoName, pr);
	if (commitMessage === undefined) return;

	let updateType: Promise<SemverLevel | undefined> | undefined;
	let labelError: unknown;
	let labelFailed = false;
	if (shouldLabel) {
		try {
			updateType = getPullRequestUpdateType(pr, commitMessage);
			await reconcileSemverLabels(client, owner, repoName, pr, await updateType);
		} catch (err) {
			updateType = undefined;
			labelFailed = true;
			labelError = err;
			console.error(`[mushin] Failed to label PR ${owner}/${repoName}#${pr.number}:`, err);
		}
	}

	if (shouldMerge) {
		try {
			await evaluateMerge(client, owner, repoName, pr, config, commitMessage, updateType);
		} catch (err) {
			if (labelFailed) throw new AggregateError([labelError, err], 'Labeling and merge evaluation failed');
			throw err;
		}
	}
	if (labelFailed) throw labelError;
}

async function evaluateMerge(
	client: GitHubClient,
	owner: string,
	repoName: string,
	pr: GitHubPR,
	config: MushinConfig,
	commitMessage: string,
	updateType?: Promise<SemverLevel | undefined>,
): Promise<void> {
	// Check required checks
	const checksOK = await areChecksPassing(client, owner, repoName, pr.head.sha);
	if (!checksOK) {
		console.log(`[mushin] PR ${owner}/${repoName}#${pr.number}: checks not yet passing, waiting`);
		return;
	}

	const highestType = await (updateType ?? getPullRequestUpdateType(pr, commitMessage));

	if (highestType === undefined) {
		if (!config.mergeUnknown) {
			console.log(`[mushin] PR ${owner}/${repoName}#${pr.number}: unknown update type, commenting`);
			await upsertStatusComment(client, owner, repoName, pr.number, buildUnknownTypeMessage(pr.title));
			return;
		}
		// mergeUnknown=true: proceed with merge
		console.log(`[mushin] PR ${owner}/${repoName}#${pr.number}: unknown update type but merge_unknown=true, merging`);
	} else {
		if (!isUpdateLevelAllowed(highestType, config.highestVersionToMerge)) {
			console.log(
				`[mushin] PR ${owner}/${repoName}#${pr.number}: update type ${highestType} exceeds allowed ${config.highestVersionToMerge}, skipping`,
			);
			return;
		}
		console.log(
			`[mushin] PR ${owner}/${repoName}#${pr.number}: merging (${highestType} ≤ ${config.highestVersionToMerge})`,
		);
	}

	// Merge!
	const merged = await client.mergePR(owner, repoName, pr.number, config.mergeMethod, pr.head.sha);
	if (merged) {
		console.log(`[mushin] PR ${owner}/${repoName}#${pr.number}: merged successfully`);
	}
}
