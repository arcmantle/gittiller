import { describe, expect, it } from 'bun:test';
import { buildBranchTree } from '../src/branchTree';
import type { BranchInfo } from '../src/git';

function makeBranch(name: string, opts: Partial<BranchInfo> = {}): BranchInfo {
	const isRemote = opts.isRemote ?? false;
	return {
		name,
		fullName: isRemote ? `refs/remotes/${name}` : `refs/heads/${name}`,
		shortHash: opts.shortHash ?? 'abc1234',
		relativeDate: opts.relativeDate ?? '1 hour ago',
		isCurrent: opts.isCurrent ?? false,
		isRemote,
	};
}

describe('buildBranchTree', () => {
	it('groups local branches by slash prefixes and keeps current branch first', () => {
		const tree = buildBranchTree([
			makeBranch('develop'),
			makeBranch('main', { isCurrent: true }),
			makeBranch('feature/login'),
			makeBranch('feature/auth/oauth'),
			makeBranch('hotfix/26.4'),
		]);

		expect(tree.totalBranches).toBe(5);
		expect(tree.branches.map((b) => b.label)).toEqual(['main', 'develop']);
		expect(tree.folders.map((f) => `${f.name}:${f.totalBranches}`)).toEqual([
			'feature:2',
			'hotfix:1',
		]);

		const featureFolder = tree.folders[0];
		expect(featureFolder.branches.map((b) => b.label)).toEqual(['login']);
		expect(featureFolder.folders.map((f) => f.name)).toEqual(['auth']);
		expect(featureFolder.folders[0].branches.map((b) => b.label)).toEqual(['oauth']);
	});

	it('groups remote branches by remote name and nested prefixes', () => {
		const tree = buildBranchTree([
			makeBranch('origin/master', { isRemote: true }),
			makeBranch('origin/hotfix/26.4.1', { isRemote: true }),
			makeBranch('upstream/main', { isRemote: true }),
		]);

		expect(tree.totalBranches).toBe(3);
		expect(tree.branches).toHaveLength(0);
		expect(tree.folders.map((f) => `${f.name}:${f.totalBranches}`)).toEqual([
			'origin:2',
			'upstream:1',
		]);
		expect(tree.folders[0].branches.map((b) => b.label)).toEqual(['master']);
		expect(tree.folders[0].folders.map((f) => f.name)).toEqual(['hotfix']);
	});
});
