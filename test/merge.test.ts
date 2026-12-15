import { parse, type updatedDependency } from 'fetch-metadata/src/dependabot/update_metadata';
import { describe, expect, it, vi } from 'vitest';
import type { GitHubClient } from '../src/github/api';
import type { GitHubCommit, GitHubPR } from '../src/github/types';
import { evaluatePullRequest } from '../src/merge';

vi.mock('fetch-metadata/src/dependabot/update_metadata', () => ({
	parse: vi.fn().mockResolvedValue([
		{
			dependencyName: 'dep',
			dependencyType: 'direct:production',
			updateType: 'version-update:semver-patch',
			directory: '/',
			packageEcosystem: 'npm_and_yarn',
			targetBranch: 'main',
			prevVersion: '1.0.0',
			newVersion: '1.0.1',
			compatScore: 0,
			maintainerChanges: false,
			dependencyGroup: '',
			alertState: '',
			ghsaId: '',
			cvss: 0,
		},
	]),
}));

function makePR(overrides: Partial<GitHubPR> = {}): GitHubPR {
	return {
		number: 58,
		title: 'Bump dep from 1.0.0 to 1.0.1',
		body: null,
		state: 'open',
		draft: false,
		commits: 1,
		user: { login: 'dependabot[bot]' },
		head: { ref: 'dependabot/npm_and_yarn/dep-1.0.1', sha: 'abc123' },
		base: {
			ref: 'main',
			repo: {
				owner: { login: 'owner' },
				name: 'repo',
				default_branch: 'main',
			},
		},
		labels: [],
		mergeable: true,
		mergeable_state: 'clean',
		...overrides,
	};
}

function makeCommit(sha: string, message = 'Dependabot commit'): GitHubCommit {
	return {
		sha,
		author: { login: 'dependabot[bot]', id: 49699333 },
		committer: { login: 'web-flow', id: 19864447 },
		commit: { message, verification: { verified: true } },
	};
}

function makeClient(overrides: Partial<GitHubClient> = {}): GitHubClient {
	return {
		getPR: vi.fn(),
		getPRCommits: vi.fn().mockResolvedValue([makeCommit('abc123')]),
		addPRLabel: vi.fn().mockResolvedValue(undefined),
		removePRLabel: vi.fn().mockResolvedValue(undefined),
		getPRComments: vi.fn().mockResolvedValue([]),
		createComment: vi.fn(),
		updateComment: vi.fn(),
		getCheckRuns: vi.fn().mockResolvedValue([]),
		getCommitStatuses: vi.fn().mockResolvedValue([]),
		mergePR: vi.fn().mockResolvedValue(true),
		getRepoCustomProperties: vi.fn().mockResolvedValue([]),
		getFileContent: vi.fn().mockResolvedValue(null),
		getAppLogin: vi.fn().mockResolvedValue('mushin[bot]'),
		...overrides,
	};
}

describe('evaluatePullRequest readiness', () => {
	it('parses the head commit rather than an earlier commit for labels and merging', async () => {
		const actual = await vi.importActual<typeof import('fetch-metadata/src/dependabot/update_metadata')>(
			'fetch-metadata/src/dependabot/update_metadata',
		);
		vi.mocked(parse).mockImplementationOnce(actual.parse);
		const message = (level: string) =>
			`Bump dep\n\n---\nupdated-dependencies:\n- dependency-name: dep\n  update-type: version-update:semver-${level}\n...\n`;
		const client = makeClient({
			getFileContent: vi.fn().mockResolvedValue('label_semver: true'),
			getPRCommits: vi
				.fn()
				.mockResolvedValue([makeCommit('abc123', message('major')), makeCommit('old', message('patch'))]),
		});
		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR({ commits: 2 }) as unknown as Record<string, unknown>,
			{ label: true },
		);
		expect(parse).toHaveBeenCalledWith(message('major'), '', 'dependabot/npm_and_yarn/dep-1.0.1', 'main');
		expect(client.addPRLabel).toHaveBeenCalledWith('owner', 'repo', 58, 'major');
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it.each([
		['human-authored', { ...makeCommit('old'), author: { login: 'human', id: 1 } }],
		['signed by a human', { ...makeCommit('old'), committer: { login: 'human', id: 1 } }],
		['unverified', { ...makeCommit('old'), commit: { message: 'modified', verification: { verified: false } } }],
		['unknown author', { ...makeCommit('old'), author: null }],
	])('does not label or merge when an earlier commit is %s, even with merge_unknown', async (_name, badCommit) => {
		const client = makeClient({
			getFileContent: vi.fn().mockResolvedValue('label_semver: true\nmerge_unknown: true'),
			getPRCommits: vi.fn().mockResolvedValue([badCommit, makeCommit('abc123')]),
		});
		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR({ commits: 2 }) as unknown as Record<string, unknown>,
			{ label: true },
		);
		expect(client.addPRLabel).not.toHaveBeenCalled();
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it.each([
		['incomplete', [makeCommit('abc123')], 2],
		['missing head', [makeCommit('other')], 1],
		['duplicate', [makeCommit('abc123'), makeCommit('abc123')], 2],
	])('rejects an %s commit list', async (_name, commits, count) => {
		const client = makeClient({ getPRCommits: vi.fn().mockResolvedValue(commits) });
		await expect(
			evaluatePullRequest(
				client,
				{ owner: { login: 'owner' }, name: 'repo' },
				makePR({ commits: count }) as unknown as Record<string, unknown>,
			),
		).rejects.toThrow('Incomplete or changed commit list');
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('retrieves the full PR when the webhook does not include a commit count', async () => {
		const client = makeClient({ getPR: vi.fn().mockResolvedValue(makePR()) });
		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR({ commits: undefined }) as unknown as Record<string, unknown>,
		);
		expect(client.getPR).toHaveBeenCalledWith('owner', 'repo', 58);
		expect(client.mergePR).toHaveBeenCalledOnce();
	});

	it('rejects PRs exceeding the GitHub commit-list limit', async () => {
		const client = makeClient();
		await expect(
			evaluatePullRequest(
				client,
				{ owner: { login: 'owner' }, name: 'repo' },
				makePR({ commits: 251 }) as unknown as Record<string, unknown>,
			),
		).rejects.toThrow('Cannot verify commit count');
		expect(client.getPRCommits).not.toHaveBeenCalled();
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('merges when check runs are neutral and there are no legacy commit statuses', async () => {
		const client = makeClient({
			getCheckRuns: vi.fn().mockResolvedValue([
				{ name: 'CodeQL', status: 'completed', conclusion: 'neutral' },
				{ name: 'test', status: 'completed', conclusion: 'success' },
			]),
		});

		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR() as unknown as Record<string, unknown>,
		);

		expect(client.mergePR).toHaveBeenCalledWith('owner', 'repo', 58, 'squash', 'abc123');
	});

	it('does not merge when a legacy commit status is pending', async () => {
		const client = makeClient({
			getCommitStatuses: vi.fn().mockResolvedValue([{ context: 'external-ci', state: 'pending' }]),
		});

		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR() as unknown as Record<string, unknown>,
		);

		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('does not merge when a check run is still in progress', async () => {
		const client = makeClient({
			getCheckRuns: vi.fn().mockResolvedValue([{ name: 'test', status: 'in_progress', conclusion: null }]),
		});

		await evaluatePullRequest(
			client,
			{ owner: { login: 'owner' }, name: 'repo' },
			makePR() as unknown as Record<string, unknown>,
		);

		expect(client.mergePR).not.toHaveBeenCalled();
	});
});

describe('semver labels', () => {
	const repo = { owner: { login: 'owner' }, name: 'repo' };
	const enabled = { getFileContent: vi.fn().mockResolvedValue('label_semver: true') };
	const evaluate = (client: GitHubClient, pr: GitHubPR, merge = false) =>
		evaluatePullRequest(client, repo, pr as unknown as Record<string, unknown>, { label: true, merge });
	const dependency = (updateType: string): updatedDependency => ({
		dependencyName: 'dep',
		dependencyType: 'direct:production',
		updateType,
		directory: '/',
		packageEcosystem: 'npm_and_yarn',
		targetBranch: 'main',
		prevVersion: '1.0.0',
		newVersion: '2.0.0',
		compatScore: 0,
		maintainerChanges: false,
		dependencyGroup: '',
		alertState: '',
		ghsaId: '',
		cvss: 0,
	});

	it('labels grouped updates before CI has passed and removes only mismatched semver labels', async () => {
		vi.mocked(parse).mockResolvedValueOnce([
			dependency('version-update:semver-patch'),
			dependency('version-update:semver-major'),
		]);
		const client = makeClient({
			...enabled,
			getCheckRuns: vi.fn().mockResolvedValue([{ status: 'in_progress' }]),
		});
		await evaluate(client, makePR({ labels: [{ name: 'minor' }, { name: 'other' }] }), true);
		expect(client.removePRLabel).toHaveBeenCalledExactlyOnceWith('owner', 'repo', 58, 'minor');
		expect(client.addPRLabel).toHaveBeenCalledExactlyOnceWith('owner', 'repo', 58, 'major');
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('removes stale labels when the update type is unknown', async () => {
		vi.mocked(parse).mockResolvedValueOnce([]);
		const client = makeClient(enabled);
		await evaluate(client, makePR({ labels: [{ name: 'patch' }, { name: 'major' }, { name: 'other' }] }));
		expect(client.removePRLabel).toHaveBeenCalledTimes(2);
		expect(client.removePRLabel).toHaveBeenCalledWith('owner', 'repo', 58, 'major');
		expect(client.removePRLabel).toHaveBeenCalledWith('owner', 'repo', 58, 'patch');
		expect(client.addPRLabel).not.toHaveBeenCalled();
	});

	it('does nothing when the correct label is already present', async () => {
		const client = makeClient(enabled);
		await evaluate(client, makePR({ labels: [{ name: 'Patch' }] }));
		expect(client.addPRLabel).not.toHaveBeenCalled();
		expect(client.removePRLabel).not.toHaveBeenCalled();
	});

	it.each(['major', 'minor', 'patch'] as const)('adds the %s label for its update type', async (level) => {
		vi.mocked(parse).mockResolvedValueOnce([dependency(`version-update:semver-${level}`)]);
		const client = makeClient(enabled);
		await evaluate(client, makePR());
		expect(client.addPRLabel).toHaveBeenCalledExactlyOnceWith('owner', 'repo', 58, level);
	});

	it('labels drafts without attempting to merge', async () => {
		const client = makeClient(enabled);
		await evaluate(client, makePR({ draft: true }), true);
		expect(client.addPRLabel).toHaveBeenCalledWith('owner', 'repo', 58, 'patch');
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('does not label non-Dependabot, closed, disabled, or skipped PRs', async () => {
		const client = makeClient(enabled);
		await evaluate(client, makePR({ user: { login: 'someone' } }));
		await evaluate(client, makePR({ state: 'closed' }));
		await evaluate(client, makePR({ labels: [{ name: 'mushin:skip' }, { name: 'major' }] }));
		const disabled = makeClient();
		await evaluate(disabled, makePR());
		const skipped = makeClient({ getFileContent: vi.fn().mockResolvedValue('label_semver: true\nskip: true') });
		await evaluate(skipped, makePR());
		for (const c of [client, disabled, skipped]) {
			expect(c.addPRLabel).not.toHaveBeenCalled();
			expect(c.removePRLabel).not.toHaveBeenCalled();
		}
	});

	it('reports labeling failures but still evaluates merging', async () => {
		const failure = new Error('label failed');
		const client = makeClient({ ...enabled, addPRLabel: vi.fn().mockRejectedValue(failure) });
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await expect(evaluate(client, makePR(), true)).rejects.toBe(failure);
			expect(client.mergePR).toHaveBeenCalledOnce();
			expect(log).toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});

	it('does not label or merge when fetching commits fails', async () => {
		const failure = new Error('commits unavailable');
		const client = makeClient({
			...enabled,
			getPRCommits: vi.fn().mockRejectedValue(failure),
		});
		await expect(evaluate(client, makePR(), true)).rejects.toBe(failure);
		expect(client.addPRLabel).not.toHaveBeenCalled();
		expect(client.removePRLabel).not.toHaveBeenCalled();
		expect(client.mergePR).not.toHaveBeenCalled();
	});

	it('reports both labeling and merge evaluation failures', async () => {
		const labelFailure = new Error('label failed');
		const mergeFailure = new Error('checks failed');
		const client = makeClient({
			...enabled,
			addPRLabel: vi.fn().mockRejectedValue(labelFailure),
			getCheckRuns: vi.fn().mockRejectedValue(mergeFailure),
		});
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await expect(evaluate(client, makePR(), true)).rejects.toMatchObject({
				errors: [labelFailure, mergeFailure],
			});
		} finally {
			log.mockRestore();
		}
	});
});
