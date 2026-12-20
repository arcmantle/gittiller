import { afterEach, describe, expect, it } from 'bun:test';
import { promises as fs } from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import {
	checkoutBranch,
	checkoutRef,
	commitChanges,
	createBranch,
	deleteBranch,
	discardFile,
	discoverRepos,
	getBranches,
	getCommitFiles,
	getCommits,
	getFileContentAtRef,
	getGraphCommits,
	getRepoInfo,
	getStashes,
	getStashFiles,
	getTags,
	getUnpushedCommits,
	getWorkingTreeChanges,
	pushRepo,
	runGit,
	stageAll,
	stageFile,
	stashApply,
	stashDrop,
	stashPop,
	stashPush,
	unstageAll,
	unstageFile,
} from '../src/git';

const tempDirs: string[] = [];

async function createTempRepo(): Promise<string> {
	const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'gittiller-test-'));
	tempDirs.push(dir);
	await runGit(dir, ['init', '-b', 'main']);
	await runGit(dir, ['config', 'user.name', 'Test User']);
	await runGit(dir, ['config', 'user.email', 'test@example.com']);
	await fs.writeFile(path.join(dir, 'README.md'), '# Test\n');
	await runGit(dir, ['add', 'README.md']);
	await runGit(dir, ['commit', '-m', 'Initial commit']);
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

describe('gittiller git operations', () => {
	it('discovers repositories and reads commits, branches, tags, and stashes', async () => {
		const repoDir = await createTempRepo();

		const repos = await discoverRepos([repoDir], 2);
		expect(repos).toHaveLength(1);
		expect(repos[0].branch).toBe('main');
		expect(repos[0].isDirty).toBe(false);

		const commits = await getCommits(repoDir, 10);
		expect(commits).toHaveLength(1);
		expect(commits[0].subject).toBe('Initial commit');

		const commitFiles = await getCommitFiles(repoDir, commits[0].hash);
		expect(commitFiles).toEqual([{ status: 'A', path: 'README.md' }]);
		expect(await getFileContentAtRef(repoDir, commits[0].hash, 'README.md')).toBe('# Test\n');
		expect(await getFileContentAtRef(repoDir, `${commits[0].hash}^`, 'README.md')).toBe('');

		await createBranch(repoDir, 'feature/test');
		let branches = await getBranches(repoDir);
		expect(branches.map((b) => b.name).sort()).toEqual(['feature/test', 'main']);
		expect(branches.find((b) => b.isCurrent)?.name).toBe('feature/test');

		const mainBranch = branches.find((b) => b.name === 'main')!;
		await checkoutBranch(repoDir, mainBranch);
		branches = await getBranches(repoDir);
		expect(branches.find((b) => b.isCurrent)?.name).toBe('main');

		await deleteBranch(repoDir, 'feature/test');
		branches = await getBranches(repoDir);
		expect(branches.map((b) => b.name)).toEqual(['main']);

		await runGit(repoDir, ['tag', 'v0.1.0']);
		const tags = await getTags(repoDir);
		expect(tags).toHaveLength(1);
		expect(tags[0].name).toBe('v0.1.0');

		await fs.writeFile(path.join(repoDir, 'README.md'), '# Modified\n');
		await fs.writeFile(path.join(repoDir, 'café file.txt'), 'hello\n');
		await stashPush(repoDir, 'wip change');
		let stashes = await getStashes(repoDir);
		expect(stashes).toHaveLength(1);
		expect(stashes[0].ref).toBe('stash@{0}');
		expect(stashes[0].message).toContain('wip change');

		const stashFiles = await getStashFiles(repoDir, 'stash@{0}');
		expect(stashFiles.map((f) => f.path).sort()).toEqual(['README.md', 'café file.txt']);
		expect(await getFileContentAtRef(repoDir, 'stash@{0}', 'README.md')).toBe('# Modified\n');
		expect(await getFileContentAtRef(repoDir, 'stash@{0}', 'café file.txt')).toBe('hello\n');

		await stashApply(repoDir, 'stash@{0}');
		expect(await fs.readFile(path.join(repoDir, 'README.md'), 'utf8')).toBe('# Modified\n');
		await stashDrop(repoDir, 'stash@{0}');
		expect(await getStashes(repoDir)).toHaveLength(0);

		await stashPush(repoDir, 'pop me');
		stashes = await getStashes(repoDir);
		expect(stashes).toHaveLength(1);
		await stashPop(repoDir, 'stash@{0}');
		expect(await getStashes(repoDir)).toHaveLength(0);
	});

	it('filters graph commits by message, author, date, and SHA prefix', async () => {
		const repoDir = await createTempRepo();
		await runGit(repoDir, ['config', 'user.name', 'Alice Dev']);
		await fs.writeFile(path.join(repoDir, 'a.txt'), 'a\n');
		await runGit(repoDir, ['add', 'a.txt']);
		await runGit(repoDir, ['commit', '-m', 'Add feature alpha']);

		const bySearch = await getGraphCommits(repoDir, { search: 'alpha' });
		expect(bySearch).toHaveLength(1);
		expect(bySearch[0].subject).toBe('Add feature alpha');

		const byAuthor = await getGraphCommits(repoDir, { author: 'alice' });
		expect(byAuthor).toHaveLength(1);
		expect(byAuthor[0].author).toBe('Alice Dev');

		const bySince = await getGraphCommits(repoDir, { since: '1 day ago' });
		expect(bySince).toHaveLength(2);

		const bySha = await getGraphCommits(repoDir, { sha: bySearch[0].hash.slice(0, 7) });
		expect(bySha).toHaveLength(1);
		expect(bySha[0].hash).toBe(bySearch[0].hash);

		const byBadSha = await getGraphCommits(repoDir, { sha: 'zzzz' });
		expect(byBadSha).toHaveLength(0);
	});

	it('reads working tree changes, stages, unstages, discards, commits, and pushes', async () => {
		const repoDir = await createTempRepo();
		const remoteDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gittiller-remote-'));
		tempDirs.push(remoteDir);
		await runGit(remoteDir, ['init', '--bare']);
		await runGit(repoDir, ['remote', 'add', 'origin', remoteDir]);
		await pushRepo(repoDir);

		// Create modified and untracked files
		await fs.writeFile(path.join(repoDir, 'README.md'), '# Updated\n');
		await fs.writeFile(path.join(repoDir, 'notes.txt'), 'draft\n');

		let changes = await getWorkingTreeChanges(repoDir);
		expect(changes.staged).toHaveLength(0);
		expect(changes.unstaged.map((f) => `${f.status}:${f.path}`).sort()).toEqual([
			'?:notes.txt',
			'M:README.md',
		]);

		// Stage one file and check INDEX content
		await stageFile(repoDir, 'README.md');
		changes = await getWorkingTreeChanges(repoDir);
		expect(changes.staged.map((f) => `${f.status}:${f.path}`)).toEqual(['M:README.md']);
		expect(changes.unstaged.map((f) => `${f.status}:${f.path}`)).toEqual(['?:notes.txt']);
		expect(await getFileContentAtRef(repoDir, 'INDEX', 'README.md')).toBe('# Updated\n');

		// Unstage it
		await unstageFile(repoDir, 'README.md');
		changes = await getWorkingTreeChanges(repoDir);
		expect(changes.staged).toHaveLength(0);
		expect(changes.unstaged).toHaveLength(2);

		// Discard untracked file
		await discardFile(repoDir, { path: 'notes.txt', status: '?', staged: false });
		changes = await getWorkingTreeChanges(repoDir);
		expect(changes.unstaged.map((f) => f.path)).toEqual(['README.md']);

		// Stage all, then unstage all, then stage all and commit
		await stageAll(repoDir);
		expect((await getWorkingTreeChanges(repoDir)).staged).toHaveLength(1);
		await unstageAll(repoDir);
		expect((await getWorkingTreeChanges(repoDir)).staged).toHaveLength(0);

		await stageAll(repoDir);
		await commitChanges(repoDir, 'Update README');
		expect((await getWorkingTreeChanges(repoDir)).staged).toHaveLength(0);
		expect((await getWorkingTreeChanges(repoDir)).unstaged).toHaveLength(0);

		// Ahead should be 1 and commit should be marked unpushed before push, 0 after push
		let info = await getRepoInfo(repoDir);
		expect(info.ahead).toBe(1);
		expect(info.behind).toBe(0);
		const headHash = (await getCommits(repoDir, 1))[0].hash;
		expect((await getUnpushedCommits(repoDir)).has(headHash)).toBe(true);

		await pushRepo(repoDir);
		info = await getRepoInfo(repoDir);
		expect(info.ahead).toBe(0);
		expect(info.behind).toBe(0);
		expect((await getUnpushedCommits(repoDir)).size).toBe(0);
	});

	it('respects excludePaths in discoverRepos and supports createBranch/checkoutRef from commit', async () => {
		const workspaceDir = await fs.mkdtemp(path.join(os.tmpdir(), 'gittiller-ws-'));
		tempDirs.push(workspaceDir);

		const includedRepo = path.join(workspaceDir, 'app');
		const excludedRepo = path.join(workspaceDir, 'vendor', 'lib');
		await fs.mkdir(includedRepo, { recursive: true });
		await fs.mkdir(excludedRepo, { recursive: true });
		await runGit(includedRepo, ['init', '-b', 'main']);
		await runGit(includedRepo, ['config', 'user.name', 'Test User']);
		await runGit(includedRepo, ['config', 'user.email', 'test@example.com']);
		await fs.writeFile(path.join(includedRepo, 'f.txt'), '1\n');
		await runGit(includedRepo, ['add', 'f.txt']);
		await runGit(includedRepo, ['commit', '-m', 'c1']);
		const c1 = (await getCommits(includedRepo, 1))[0].hash;
		await fs.writeFile(path.join(includedRepo, 'f.txt'), '2\n');
		await runGit(includedRepo, ['add', 'f.txt']);
		await runGit(includedRepo, ['commit', '-m', 'c2']);

		await runGit(excludedRepo, ['init', '-b', 'main']);

		const all = await discoverRepos([workspaceDir], 3);
		expect(all.map((r) => r.name).sort()).toEqual(['app', 'lib']);

		const filtered = await discoverRepos([workspaceDir], 3, ['vendor']);
		expect(filtered.map((r) => r.name)).toEqual(['app']);

		await createBranch(includedRepo, 'from-c1', c1);
		expect((await getRepoInfo(includedRepo)).branch).toBe('from-c1');
		expect((await getCommits(includedRepo, 1))[0].hash).toBe(c1);

		await checkoutRef(includedRepo, c1);
		expect((await getRepoInfo(includedRepo)).branch).toStartWith('detached@');
	});
});
