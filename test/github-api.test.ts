import { afterEach, describe, expect, it, vi } from 'vitest';
import { createGitHubClient } from '../src/github/api';

describe('PR commit API', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('fetches all pages of PR commits', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValueOnce(new Response(JSON.stringify(Array.from({ length: 100 }, (_, i) => ({ sha: `${i}` })))))
			.mockResolvedValueOnce(new Response(JSON.stringify([{ sha: 'head' }])));
		vi.stubGlobal('fetch', fetchMock);
		const commits = await createGitHubClient('token').getPRCommits('owner', 'repo', 42);
		expect(commits).toHaveLength(101);
		expect(commits[100].sha).toBe('head');
		expect(fetchMock).toHaveBeenNthCalledWith(
			2,
			'https://api.github.com/repos/owner/repo/pulls/42/commits?per_page=100&page=2',
			expect.objectContaining({ method: 'GET' }),
		);
	});
});

describe('PR label API', () => {
	afterEach(() => vi.unstubAllGlobals());

	it('adds a label without replacing other labels', async () => {
		const fetchMock = vi
			.fn()
			.mockResolvedValue(new Response(JSON.stringify([{ name: 'other' }, { name: 'major' }]), { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		await createGitHubClient('token').addPRLabel('owner', 'repo', 42, 'major');
		expect(fetchMock).toHaveBeenCalledWith(
			'https://api.github.com/repos/owner/repo/issues/42/labels',
			expect.objectContaining({ method: 'POST', body: JSON.stringify({ labels: ['major'] }) }),
		);
	});

	it('reports when GitHub does not add the requested label', async () => {
		vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('[]', { status: 200 })));
		await expect(createGitHubClient('token').addPRLabel('owner', 'repo', 42, 'major')).rejects.toThrow(
			'did not add label',
		);
	});

	it('removes only the requested label using an encoded path', async () => {
		const fetchMock = vi.fn().mockResolvedValue(new Response('[]', { status: 200 }));
		vi.stubGlobal('fetch', fetchMock);
		await createGitHubClient('token').removePRLabel('owner', 'repo', 42, 'a label');
		expect(fetchMock).toHaveBeenCalledWith(
			'https://api.github.com/repos/owner/repo/issues/42/labels/a%20label',
			expect.objectContaining({ method: 'DELETE' }),
		);
	});
});
