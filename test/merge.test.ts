import { parse, type updatedDependency } from 'fetch-metadata/src/dependabot/update_metadata';
import { describe, expect, it, vi } from 'vitest';
import type { GitHubClient } from '../src/github/api';
import type { GitHubPR } from '../src/github/types';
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

function makeClient(overrides: Partial<GitHubClient> = {}): GitHubClient {
	return {
		getPR: vi.fn(),
		getPRCommits: vi.fn().mockResolvedValue([]),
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

	it('does not label using a fallback when fetching commits fails', async () => {
		const failure = new Error('commits unavailable');
		const client = makeClient({
			...enabled,
			getPRCommits: vi.fn().mockRejectedValueOnce(failure).mockResolvedValue([]),
		});
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			await expect(evaluate(client, makePR(), true)).rejects.toBe(failure);
			expect(client.addPRLabel).not.toHaveBeenCalled();
			expect(client.removePRLabel).not.toHaveBeenCalled();
			expect(client.mergePR).toHaveBeenCalledOnce();
		} finally {
			log.mockRestore();
		}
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
