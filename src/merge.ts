import { parse } from 'fetch-metadata/src/dependabot/update_metadata';
import { buildUnknownTypeMessage, upsertStatusComment } from './comment';
import { resolveConfig } from './config/index';
import type { MushinConfig } from './config/types';
import type { GitHubClient } from './github/api';
import type { GitHubCommitStatus, GitHubPR } from './github/types';
import { getHighestUpdateType, isUpdateLevelAllowed, type SemverLevel } from './update-type';

const DEPENDABOT_LOGIN = 'dependabot[bot]';
const SEMVER_LABELS: SemverLevel[] = ['major', 'minor', 'patch'];

async function getPullRequestUpdateType(
	client: GitHubClient,
	owner: string,
	repo: string,
	pr: GitHubPR,
	requireCommits = false,
): Promise<SemverLevel | undefined> {
	let commitMessage = pr.title;
	try {
		const commits = await client.getPRCommits(owner, repo, pr.number);
		if (commits.length > 0) {
			commitMessage = commits[commits.length - 1].commit.message;
		}
	} catch (err) {
		if (requireCommits) throw err;
		// Fall back to the PR title, as in merge evaluation.
	}

	const dependencies = await parse(commitMessage, pr.body ?? '', pr.head.ref, pr.base.ref);
	return getHighestUpdateType(dependencies);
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
	if (pr.state !== 'open') return;
	if (pr.user.login !== DEPENDABOT_LOGIN) return;

	const config = await resolveConfig(client, owner, repoName, pr.labels);

	// Label override: skip
	if (config.skip) {
		console.log(`[mushin] Skipping PR ${owner}/${repoName}#${pr.number} (mushin:skip)`);
		return;
	}

	let updateType: Promise<SemverLevel | undefined> | undefined;
	let labelError: unknown;
	let labelFailed = false;
	if (options.label && config.labelSemver) {
		try {
			updateType = getPullRequestUpdateType(client, owner, repoName, pr, true);
			await reconcileSemverLabels(client, owner, repoName, pr, await updateType);
		} catch (err) {
			updateType = undefined;
			labelFailed = true;
			labelError = err;
			console.error(`[mushin] Failed to label PR ${owner}/${repoName}#${pr.number}:`, err);
		}
	}

	if (options.merge !== false && !pr.draft) {
		try {
			await evaluateMerge(client, owner, repoName, pr, config, updateType);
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
	updateType?: Promise<SemverLevel | undefined>,
): Promise<void> {
	// Check required checks
	const checksOK = await areChecksPassing(client, owner, repoName, pr.head.sha);
	if (!checksOK) {
		console.log(`[mushin] PR ${owner}/${repoName}#${pr.number}: checks not yet passing, waiting`);
		return;
	}

	const highestType = await (updateType ?? getPullRequestUpdateType(client, owner, repoName, pr));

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
