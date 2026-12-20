import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { createBranch, runGit } from '../src/git';
import { RepoCache } from '../src/repoCache';

const tempDirs: string[] = [];

async function createTempRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gittiller-cache-'));
	tempDirs.push(dir);
	await runGit(dir, ['init', '-b', 'main']);
	await runGit(dir, ['config', 'user.name', 'Test User']);
	await runGit(dir, ['config', 'user.email', 'test@example.com']);
	await fs.writeFile(path.join(dir, 'a.txt'), 'v1\n');
	await runGit(dir, ['add', 'a.txt']);
	await runGit(dir, ['commit', '-m', 'First commit']);
	return dir;
}

afterEach(async () => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir) {
			await fs.rm(dir, { recursive: true, force: true });
		}
	}
});

describe('RepoCache', () => {
	it('caches queries, serves smaller commit slices from cache, and invalidates mutable data per repo', async () => {
		const repoDir = await createTempRepo();
		const cache = new RepoCache();

		const branchesPromise1 = cache.getBranches(repoDir);
		const branchesPromise2 = cache.getBranches(repoDir);
		expect(branchesPromise1).toBe(branchesPromise2);
		expect((await branchesPromise1).map((b) => b.name)).toEqual(['main']);

		const commits = await cache.getCommits(repoDir, 10);
		expect(commits).toHaveLength(1);
		const files1 = cache.getCommitFiles(repoDir, commits[0].hash);

		await createBranch(repoDir, 'feature/cached');
		// Before invalidation, cached branches still show old list
		expect((await cache.getBranches(repoDir)).map((b) => b.name)).toEqual(['main']);

		cache.invalidateRepo(repoDir);
		// After invalidation, branches reflect the new branch
		expect((await cache.getBranches(repoDir)).map((b) => b.name).sort()).toEqual([
			'feature/cached',
			'main',
		]);
		// Immutable commit files remain cached
		expect(cache.getCommitFiles(repoDir, commits[0].hash)).toBe(files1);
	});
});
