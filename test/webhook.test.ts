import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { Env } from '../src/index';
import { handleWebhook } from '../src/webhook';

const mocks = vi.hoisted(() => ({
	evaluate: vi.fn(),
	getPR: vi.fn(),
}));

vi.mock('../src/github/auth', () => ({ getInstallationToken: vi.fn().mockResolvedValue('token') }));
vi.mock('../src/github/api', () => ({ createGitHubClient: vi.fn(() => ({ getPR: mocks.getPR })) }));
vi.mock('../src/merge', async (importOriginal) => {
	const actual = await importOriginal<typeof import('../src/merge')>();
	return { ...actual, evaluatePullRequest: mocks.evaluate };
});

const env: Env = { GITHUB_APP_ID: '1', GITHUB_PRIVATE_KEY: 'key', GITHUB_WEBHOOK_SECRET: 'secret' };
const repo = { owner: { login: 'owner' }, name: 'repo' };
const pr = { number: 42, state: 'open', user: { login: 'dependabot[bot]' }, labels: [] };

async function webhook(event: string, payload: object): Promise<Response> {
	const body = JSON.stringify({ installation: { id: 1 }, repository: repo, ...payload });
	const encoder = new TextEncoder();
	const key = await crypto.subtle.importKey('raw', encoder.encode('secret'), { name: 'HMAC', hash: 'SHA-256' }, false, [
		'sign',
	]);
	const mac = await crypto.subtle.sign('HMAC', key, encoder.encode(body));
	const signature = Array.from(new Uint8Array(mac), (byte) => byte.toString(16).padStart(2, '0')).join('');
	const request = new Request('https://example.com/webhook', {
		method: 'POST',
		headers: { 'X-GitHub-Event': event, 'X-Hub-Signature-256': `sha256=${signature}` },
		body,
	});
	return handleWebhook(request, env);
}

describe('pull request webhook routing', () => {
	beforeEach(() => {
		vi.clearAllMocks();
		mocks.getPR.mockResolvedValue(pr);
	});

	it.each(['opened', 'reopened', 'synchronize', 'ready_for_review'])(
		'labels and evaluates merging on %s',
		async (action) => {
			const response = await webhook('pull_request', { action, pull_request: pr });
			expect(response.status).toBe(200);
			expect(mocks.evaluate).toHaveBeenCalledWith(expect.anything(), repo, pr, { label: true });
		},
	);

	it.each(['labeled', 'unlabeled', 'edited'])('reconciles latest state without merging on %s', async (action) => {
		const currentPR = { ...pr, labels: [{ name: 'current' }] };
		mocks.getPR.mockResolvedValueOnce(currentPR);
		const response = await webhook('pull_request', { action, pull_request: pr });
		expect(response.status).toBe(200);
		expect(mocks.getPR).toHaveBeenCalledWith('owner', 'repo', 42);
		expect(mocks.evaluate).toHaveBeenCalledWith(expect.anything(), repo, currentPR, { label: true, merge: false });
	});

	it.each(['labeled', 'unlabeled', 'edited'])('ignores non-Dependabot or closed PRs on %s', async (action) => {
		for (const ignored of [
			{ ...pr, user: { login: 'human' } },
			{ ...pr, state: 'closed' },
		]) {
			const response = await webhook('pull_request', { action, pull_request: ignored });
			expect(response.status).toBe(200);
		}
		expect(mocks.getPR).not.toHaveBeenCalled();
		expect(mocks.evaluate).not.toHaveBeenCalled();
	});

	it('does not request label reconciliation on check completion', async () => {
		const response = await webhook('check_run', {
			action: 'completed',
			check_run: { pull_requests: [{ number: 42 }] },
		});
		expect(response.status).toBe(200);
		expect(mocks.evaluate).toHaveBeenCalledWith(expect.anything(), repo, pr);
	});

	it('reports failure when the current PR cannot be fetched', async () => {
		mocks.getPR.mockResolvedValueOnce(null);
		const log = vi.spyOn(console, 'error').mockImplementation(() => {});
		try {
			const response = await webhook('pull_request', { action: 'labeled', pull_request: pr });
			expect(response.status).toBe(500);
			expect(mocks.evaluate).not.toHaveBeenCalled();
		} finally {
			log.mockRestore();
		}
	});
});
