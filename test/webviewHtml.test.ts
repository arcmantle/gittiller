import { describe, expect, it, mock } from 'bun:test';

mock.module('vscode', () => ({
	Uri: { from: () => ({}) },
}));

const { renderGraphHtml } = await import('../src/graphPanel');
const { renderCommitViewHtml } = await import('../src/commitViewProvider');

function extractScript(html: string): string {
	const match = html.match(/<script\b[^>]*>([\s\S]*?)<\/script>/);
	expect(match).not.toBeNull();
	return match![1];
}

function collectIds(html: string): string[] {
	const bodyMatch = html.match(/<body>([\s\S]*?)<script\b/);
	expect(bodyMatch).not.toBeNull();
	const ids: string[] = [];
	for (const m of bodyMatch![1].matchAll(/\bid="([^"]+)"/g)) {
		ids.push(m[1]);
	}
	return ids;
}

describe('webview HTML and inline scripts', () => {
	it('renders valid Commit Graph HTML with unique IDs and syntactically valid JS', () => {
		const html = renderGraphHtml('https://test.vscode-cdn.net', 'demo-repo');
		const ids = collectIds(html);
		expect(new Set(ids).size).toBe(ids.length);

		for (const requiredId of [
			'repoTitle',
			'branchSelect',
			'refreshBtn',
			'clearFiltersBtn',
			'commitCount',
			'mainContainer',
			'tableWrap',
			'filterCommit',
			'filterAuthor',
			'filterDate',
			'filterSha',
			'rows',
			'loadMoreWrap',
			'loadMoreBtn',
			'detailsResizer',
			'details',
			'detailsTitle',
			'createBranchBtn',
			'checkoutCommitBtn',
			'copyShaBtn',
			'closeDetailsBtn',
			'detailsBody',
			'metaPane',
			'detailsVResizer',
			'filesPane',
		]) {
			expect(ids).toContain(requiredId);
		}

		const script = extractScript(html);
		// Must parse as valid JavaScript without throwing SyntaxError
		expect(() => new Function(script)).not.toThrow();
	});

	it('renders valid Commit sidebar HTML with unique IDs and syntactically valid JS', () => {
		const html = renderCommitViewHtml('https://test.vscode-cdn.net');
		const ids = collectIds(html);
		expect(new Set(ids).size).toBe(ids.length);

		for (const requiredId of [
			'repoSelect',
			'statusLine',
			'messageInput',
			'commitBtn',
			'commitPushBtn',
			'stageAllBtn',
			'pushBtn',
			'pullBtn',
			'fetchBtn',
			'feedback',
		]) {
			expect(ids).toContain(requiredId);
		}

		const script = extractScript(html);
		expect(() => new Function(script)).not.toThrow();
	});
});
