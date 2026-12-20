import { execFile } from 'node:child_process';
import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const IGNORED_DIRS = new Set([
	'.git',
	'node_modules',
	'dist',
	'build',
	'out',
	'.venv',
	'target',
	'bin',
	'obj',
]);

export interface RepoInfo {
	name: string;
	path: string;
	branch: string;
	isDirty: boolean;
	changeCount: number;
	ahead: number;
	behind: number;
}

export interface WorkingFileChange {
	path: string;
	previousPath?: string;
	status: string;
	staged: boolean;
}

export interface WorkingTreeChanges {
	staged: WorkingFileChange[];
	unstaged: WorkingFileChange[];
}

export interface CommitInfo {
	hash: string;
	shortHash: string;
	author: string;
	relativeDate: string;
	subject: string;
}

export interface RefBadge {
	name: string;
	kind: 'head' | 'local' | 'remote' | 'tag';
}

export interface GraphCommitInfo extends CommitInfo {
	parents: string[];
	refs: RefBadge[];
	authorEmail: string;
	isoDate: string;
	body: string;
}

export interface BranchInfo {
	name: string;
	fullName: string;
	shortHash: string;
	relativeDate: string;
	isCurrent: boolean;
	isRemote: boolean;
}

export interface TagInfo {
	name: string;
	shortHash: string;
	relativeDate: string;
}

export interface StashInfo {
	ref: string;
	message: string;
	relativeDate: string;
}

export interface ChangedFileInfo {
	status: string;
	path: string;
	previousPath?: string;
}

export async function runGit(repoPath: string, args: string[]): Promise<string> {
	const { stdout } = await execFileAsync('git', args, {
		cwd: repoPath,
		maxBuffer: 10 * 1024 * 1024,
	});
	return stdout;
}

async function hasGitEntry(dir: string): Promise<boolean> {
	try {
		await fs.stat(path.join(dir, '.git'));
		return true;
	} catch {
		return false;
	}
}

function isExcludedDir(root: string, dirPath: string, dirName: string, excludeSet: Set<string>): boolean {
	if (IGNORED_DIRS.has(dirName) || excludeSet.has(dirName)) {
		return true;
	}
	const rel = path.relative(root, dirPath).split(path.sep).join('/');
	return excludeSet.has(rel);
}

async function scanDir(
	root: string,
	dir: string,
	depth: number,
	maxDepth: number,
	excludeSet: Set<string>,
	found: Set<string>
): Promise<void> {
	if (await hasGitEntry(dir)) {
		found.add(path.resolve(dir));
	}
	if (depth >= maxDepth) {
		return;
	}
	let entries;
	try {
		entries = await fs.readdir(dir, { withFileTypes: true });
	} catch {
		return;
	}
	await Promise.all(
		entries
			.filter((entry) => {
				if (!entry.isDirectory()) {
					return false;
				}
				const childPath = path.join(dir, entry.name);
				return !isExcludedDir(root, childPath, entry.name, excludeSet);
			})
			.map((entry) => scanDir(root, path.join(dir, entry.name), depth + 1, maxDepth, excludeSet, found))
	);
}

export async function getRepoInfo(repoPath: string): Promise<RepoInfo> {
	let branch = '(no commits)';
	try {
		const head = (await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
		if (head === 'HEAD') {
			const sha = (await runGit(repoPath, ['rev-parse', '--short', 'HEAD'])).trim();
			branch = `detached@${sha}`;
		} else if (head) {
			branch = head;
		}
	} catch {
		// Unborn or empty repository
	}

	let changeCount = 0;
	try {
		const changes = await getWorkingTreeChanges(repoPath);
		const uniquePaths = new Set<string>();
		for (const f of changes.staged) {
			uniquePaths.add(f.path);
		}
		for (const f of changes.unstaged) {
			uniquePaths.add(f.path);
		}
		changeCount = uniquePaths.size;
	} catch {
		// Bare or no-checkout repository may not have a working tree
	}
	const isDirty = changeCount > 0;

	let ahead = 0;
	let behind = 0;
	try {
		const counts = (
			await runGit(repoPath, ['rev-list', '--left-right', '--count', 'HEAD...@{upstream}'])
		).trim();
		const [aheadStr, behindStr] = counts.split(/\s+/);
		ahead = Number.parseInt(aheadStr ?? '0', 10) || 0;
		behind = Number.parseInt(behindStr ?? '0', 10) || 0;
	} catch {
		// No upstream configured or unborn HEAD
	}

	return {
		name: path.basename(repoPath),
		path: repoPath,
		branch,
		isDirty,
		changeCount,
		ahead,
		behind,
	};
}

export async function discoverRepos(
	roots: string[],
	maxDepth = 3,
	excludePaths: string[] = []
): Promise<RepoInfo[]> {
	const excludeSet = new Set(
		excludePaths
			.map((p) => p.trim().replace(/^\/+|\/+$/g, ''))
			.filter((p) => p.length > 0)
	);
	const found = new Set<string>();
	await Promise.all(roots.map((root) => scanDir(root, root, 0, maxDepth, excludeSet, found)));
	const sortedPaths = Array.from(found).sort((a, b) => a.localeCompare(b));
	return Promise.all(sortedPaths.map((repoPath) => getRepoInfo(repoPath)));
}

export async function getCommits(
	repoPath: string,
	limit = 50,
	skip = 0,
	ref?: string
): Promise<CommitInfo[]> {
	try {
		const args = [
			'log',
			`--format=%H%x1f%h%x1f%an%x1f%ar%x1f%s`,
			'-n',
			String(limit),
			`--skip=${skip}`,
		];
		if (ref) {
			args.push(ref);
		}
		args.push('--');
		const output = await runGit(repoPath, args);
		return output
			.split('\n')
			.filter((line) => line.length > 0)
			.map((line) => {
				const [hash, shortHash, author, relativeDate, subject] = line.split('\x1f');
				return {
					hash: hash ?? '',
					shortHash: shortHash ?? '',
					author: author ?? '',
					relativeDate: relativeDate ?? '',
					subject: subject ?? '',
				};
			});
	} catch {
		return [];
	}
}

export async function getGraphCommits(
	repoPath: string,
	options: {
		limit?: number;
		skip?: number;
		ref?: string;
		search?: string;
		author?: string;
		since?: string;
		sha?: string;
	} = {}
): Promise<GraphCommitInfo[]> {
	const limit = options.limit ?? 150;
	const skip = options.skip ?? 0;
	const shaFilter = options.sha?.trim().toLowerCase() ?? '';
	if (shaFilter && !/^[0-9a-f]+$/.test(shaFilter)) {
		return [];
	}

	try {
		const args = [
			'log',
			'--topo-order',
			'--decorate=full',
			'--format=%H%x1f%h%x1f%P%x1f%D%x1f%an%x1f%ae%x1f%ar%x1f%aI%x1f%s%x1f%b%x1e',
		];

		let exactShaResolved = false;
		if (shaFilter.length >= 4 && shaFilter.length <= 40) {
			try {
				const resolved = (
					await runGit(repoPath, ['rev-parse', '--verify', '--quiet', `${shaFilter}^{commit}`])
				).trim();
				if (resolved) {
					args.push('-n', '1');
					exactShaResolved = true;
				}
			} catch {
				// Prefix may be ambiguous or not found; fall back to scanning commits
			}
		}

		if (!exactShaResolved) {
			args.push('-n', String(limit), `--skip=${skip}`);
		}

		if (options.search && options.search.trim().length > 0) {
			args.push('--regexp-ignore-case', `--grep=${options.search.trim()}`);
		}
		if (options.author && options.author.trim().length > 0) {
			args.push('--regexp-ignore-case', `--author=${options.author.trim()}`);
		}
		if (options.since && options.since.trim().length > 0) {
			args.push(`--since=${options.since.trim()}`);
		}

		if (exactShaResolved) {
			args.push(shaFilter);
		} else if (options.ref && options.ref.trim().length > 0) {
			args.push(options.ref.trim());
		} else {
			args.push('--all');
		}
		args.push('--');

		const output = await runGit(repoPath, args);
		const commits = output
			.split('\x1e')
			.map((record) => record.replace(/^\n+/, ''))
			.filter((record) => record.length > 0)
			.map((record) => {
				const [
					hash,
					shortHash,
					parentsRaw,
					decorationsRaw,
					author,
					authorEmail,
					relativeDate,
					isoDate,
					subject,
					body,
				] = record.split('\x1f');
				const parents = (parentsRaw ?? '').trim()
					? (parentsRaw ?? '').trim().split(' ')
					: [];
				const refs = parseFullDecorations(decorationsRaw ?? '');
				return {
					hash: hash ?? '',
					shortHash: shortHash ?? '',
					parents,
					refs,
					author: author ?? '',
					authorEmail: authorEmail ?? '',
					relativeDate: relativeDate ?? '',
					isoDate: isoDate ?? '',
					subject: subject ?? '',
					body: (body ?? '').trim(),
				};
			});

		if (shaFilter && !exactShaResolved) {
			return commits.filter((c) => c.hash.toLowerCase().startsWith(shaFilter));
		}
		return commits;
	} catch {
		return [];
	}
}

export function parseFullDecorations(raw: string): RefBadge[] {
	const trimmed = raw.trim();
	if (!trimmed) {
		return [];
	}
	const badges: RefBadge[] = [];
	for (const part of trimmed.split(',')) {
		const token = part.trim();
		if (!token) {
			continue;
		}
		if (token.startsWith('HEAD -> ')) {
			const target = token.slice('HEAD -> '.length).trim();
			const name = target.startsWith('refs/heads/')
				? target.slice('refs/heads/'.length)
				: target;
			badges.push({ name, kind: 'head' });
		} else if (token === 'HEAD') {
			badges.push({ name: 'HEAD', kind: 'head' });
		} else if (token.startsWith('tag: ')) {
			const target = token.slice('tag: '.length).trim();
			const name = target.startsWith('refs/tags/')
				? target.slice('refs/tags/'.length)
				: target;
			badges.push({ name, kind: 'tag' });
		} else if (token.startsWith('refs/heads/')) {
			badges.push({ name: token.slice('refs/heads/'.length), kind: 'local' });
		} else if (token.startsWith('refs/remotes/')) {
			const name = token.slice('refs/remotes/'.length);
			if (!name.endsWith('/HEAD')) {
				badges.push({ name, kind: 'remote' });
			}
		} else if (token.startsWith('refs/stash')) {
			// Skip stash ref from branch pills
		} else {
			badges.push({ name: token, kind: 'local' });
		}
	}
	return badges;
}

export async function getBranches(repoPath: string): Promise<BranchInfo[]> {
	try {
		const output = await runGit(repoPath, [
			'for-each-ref',
			'--sort=-committerdate',
			'--format=%(HEAD)%1f%(refname:short)%1f%(refname)%1f%(objectname:short)%1f%(committerdate:relative)',
			'refs/heads',
			'refs/remotes',
		]);
		return output
			.split('\n')
			.filter((line) => line.length > 0)
			.map((line) => {
				const [head, name, fullName, shortHash, relativeDate] = line.split('\x1f');
				return {
					name: name ?? '',
					fullName: fullName ?? '',
					shortHash: shortHash ?? '',
					relativeDate: relativeDate ?? '',
					isCurrent: head === '*',
					isRemote: (fullName ?? '').startsWith('refs/remotes/'),
				};
			})
			.filter((b) => !b.fullName.endsWith('/HEAD') && !b.name.endsWith('/HEAD'));
	} catch {
		return [];
	}
}

export async function getTags(repoPath: string): Promise<TagInfo[]> {
	try {
		const output = await runGit(repoPath, [
			'for-each-ref',
			'--sort=-creatordate',
			'--format=%(refname:short)%1f%(objectname:short)%1f%(creatordate:relative)',
			'refs/tags',
		]);
		return output
			.split('\n')
			.filter((line) => line.length > 0)
			.map((line) => {
				const [name, shortHash, relativeDate] = line.split('\x1f');
				return {
					name: name ?? '',
					shortHash: shortHash ?? '',
					relativeDate: relativeDate ?? '',
				};
			});
	} catch {
		return [];
	}
}

export async function getStashes(repoPath: string): Promise<StashInfo[]> {
	try {
		const output = await runGit(repoPath, ['stash', 'list', '--format=%gd%x1f%gs%x1f%ar']);
		return output
			.split('\n')
			.filter((line) => line.length > 0)
			.map((line) => {
				const [ref, message, relativeDate] = line.split('\x1f');
				return {
					ref: ref ?? '',
					message: message ?? '',
					relativeDate: relativeDate ?? '',
				};
			});
	} catch {
		return [];
	}
}

export async function checkoutBranch(repoPath: string, branch: BranchInfo): Promise<void> {
	if (branch.isRemote) {
		const slashIdx = branch.name.indexOf('/');
		const localName = slashIdx >= 0 ? branch.name.slice(slashIdx + 1) : branch.name;
		try {
			await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${localName}`]);
			await runGit(repoPath, ['checkout', localName]);
			return;
		} catch {
			// Local branch does not exist yet; create it tracking the remote branch.
		}
		await runGit(repoPath, ['checkout', '--track', branch.name]);
	} else {
		await runGit(repoPath, ['checkout', branch.name]);
	}
}

export async function createBranch(
	repoPath: string,
	name: string,
	startPoint?: string
): Promise<void> {
	const args = ['checkout', '-b', name];
	if (startPoint) {
		args.push(startPoint);
	}
	await runGit(repoPath, args);
}

export async function checkoutRef(repoPath: string, ref: string): Promise<void> {
	await runGit(repoPath, ['checkout', ref]);
}

export async function deleteBranch(repoPath: string, name: string, force = false): Promise<void> {
	await runGit(repoPath, ['branch', force ? '-D' : '-d', name]);
}

export async function stashPush(repoPath: string, message?: string): Promise<void> {
	const args = ['stash', 'push', '-u'];
	if (message && message.trim().length > 0) {
		args.push('-m', message.trim());
	}
	await runGit(repoPath, args);
}

export async function stashApply(repoPath: string, ref: string): Promise<void> {
	await runGit(repoPath, ['stash', 'apply', ref]);
}

export async function stashPop(repoPath: string, ref: string): Promise<void> {
	await runGit(repoPath, ['stash', 'pop', ref]);
}

export async function stashDrop(repoPath: string, ref: string): Promise<void> {
	await runGit(repoPath, ['stash', 'drop', ref]);
}

function parseNameStatusZ(output: string): ChangedFileInfo[] {
	const tokens = output.split('\0');
	const files: ChangedFileInfo[] = [];
	let i = 0;
	while (i < tokens.length) {
		const rawStatus = tokens[i++];
		if (!rawStatus) {
			continue;
		}
		const status = rawStatus.charAt(0) || 'M';
		if (status === 'R' || status === 'C') {
			const previousPath = tokens[i++] ?? '';
			const nextPath = tokens[i++] ?? '';
			if (nextPath) {
				files.push({ status, previousPath, path: nextPath });
			}
		} else {
			const filePath = tokens[i++] ?? '';
			if (filePath) {
				files.push({ status, path: filePath });
			}
		}
	}
	return files;
}

export async function getCommitFiles(repoPath: string, hash: string): Promise<ChangedFileInfo[]> {
	try {
		const output = await runGit(repoPath, [
			'diff-tree',
			'--no-commit-id',
			'--name-status',
			'-z',
			'-r',
			'-m',
			'--first-parent',
			'--root',
			hash,
		]);
		return parseNameStatusZ(output);
	} catch {
		return [];
	}
}

export async function getStashFiles(repoPath: string, ref: string): Promise<ChangedFileInfo[]> {
	try {
		const output = await runGit(repoPath, [
			'stash',
			'show',
			'--name-status',
			'-z',
			'--include-untracked',
			ref,
		]);
		return parseNameStatusZ(output);
	} catch {
		try {
			const output = await runGit(repoPath, ['stash', 'show', '--name-status', '-z', ref]);
			return parseNameStatusZ(output);
		} catch {
			return [];
		}
	}
}

export async function getFileContentAtRef(
	repoPath: string,
	ref: string,
	filePath: string
): Promise<string> {
	if (!ref) {
		return '';
	}
	const spec = ref === 'INDEX' ? `:${filePath}` : `${ref}:${filePath}`;
	try {
		return await runGit(repoPath, ['show', spec]);
	} catch {
		// For untracked files saved in a stash (-u), Git stores them in the 3rd parent (<stash>^3)
		if (ref.startsWith('stash@{') && !ref.includes('^')) {
			try {
				return await runGit(repoPath, ['show', `${ref}^3:${filePath}`]);
			} catch {
				return '';
			}
		}
		return '';
	}
}

export function parsePorcelainStatusZ(output: string): WorkingTreeChanges {
	const staged: WorkingFileChange[] = [];
	const unstaged: WorkingFileChange[] = [];
	const tokens = output.split('\0');
	let i = 0;

	while (i < tokens.length) {
		const entry = tokens[i++];
		if (!entry || entry.length < 4) {
			continue;
		}
		const indexStatus = entry.charAt(0);
		const workTreeStatus = entry.charAt(1);
		const filePath = entry.slice(3);
		let previousPath: string | undefined;

		if (indexStatus === 'R' || indexStatus === 'C' || workTreeStatus === 'R' || workTreeStatus === 'C') {
			previousPath = tokens[i++] || undefined;
		}

		if (indexStatus === '?' && workTreeStatus === '?') {
			unstaged.push({ path: filePath, status: '?', staged: false });
			continue;
		}
		if (indexStatus === '!' && workTreeStatus === '!') {
			continue;
		}
		if (indexStatus !== ' ' && indexStatus !== '?') {
			staged.push({
				path: filePath,
				previousPath: indexStatus === 'R' || indexStatus === 'C' ? previousPath : undefined,
				status: indexStatus,
				staged: true,
			});
		}
		if (workTreeStatus !== ' ' && workTreeStatus !== '?') {
			unstaged.push({
				path: filePath,
				previousPath: workTreeStatus === 'R' || workTreeStatus === 'C' ? previousPath : undefined,
				status: workTreeStatus,
				staged: false,
			});
		}
	}

	return { staged, unstaged };
}

export async function getWorkingTreeChanges(repoPath: string): Promise<WorkingTreeChanges> {
	try {
		const output = await runGit(repoPath, ['status', '--porcelain=v1', '-z', '-uall']);
		return parsePorcelainStatusZ(output);
	} catch {
		return { staged: [], unstaged: [] };
	}
}

export async function stageFile(repoPath: string, filePath: string): Promise<void> {
	await runGit(repoPath, ['add', '--', filePath]);
}

export async function stageAll(repoPath: string): Promise<void> {
	await runGit(repoPath, ['add', '-A']);
}

export async function unstageFile(repoPath: string, filePath: string): Promise<void> {
	try {
		await runGit(repoPath, ['reset', 'HEAD', '--', filePath]);
	} catch {
		// Unborn HEAD (initial commit not made yet)
		await runGit(repoPath, ['rm', '--cached', '--', filePath]);
	}
}

export async function unstageAll(repoPath: string): Promise<void> {
	try {
		await runGit(repoPath, ['reset', 'HEAD']);
	} catch {
		await runGit(repoPath, ['rm', '-r', '--cached', '.']);
	}
}

export async function discardFile(repoPath: string, file: WorkingFileChange): Promise<void> {
	if (file.status === '?') {
		await fs.rm(path.join(repoPath, file.path), { recursive: true, force: true });
	} else {
		await runGit(repoPath, ['checkout', '--', file.path]);
	}
}

export async function commitChanges(repoPath: string, message: string): Promise<void> {
	await runGit(repoPath, ['commit', '-m', message]);
}

export async function pushRepo(repoPath: string): Promise<string> {
	try {
		await runGit(repoPath, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{upstream}']);
		return await runGit(repoPath, ['push']);
	} catch {
		const branch = (await runGit(repoPath, ['rev-parse', '--abbrev-ref', 'HEAD'])).trim();
		if (!branch || branch === 'HEAD') {
			throw new Error('Cannot push detached HEAD without an upstream branch.');
		}
		return await runGit(repoPath, ['push', '-u', 'origin', branch]);
	}
}

export async function pullRepo(repoPath: string): Promise<string> {
	return await runGit(repoPath, ['pull']);
}

export async function fetchRepo(repoPath: string): Promise<string> {
	return await runGit(repoPath, ['fetch', '--prune']);
}

export async function getUnpushedCommits(repoPath: string, ref?: string): Promise<Set<string>> {
	const target = ref?.trim() || 'HEAD';
	// Remote tracking refs are already on the remote
	if (target.startsWith('refs/remotes/')) {
		return new Set();
	}
	if (target !== 'HEAD') {
		// Check if target is a remote branch (exists under refs/remotes/<target> and not refs/heads/<target>)
		try {
			await runGit(repoPath, ['show-ref', '--verify', '--quiet', `refs/heads/${target}`]);
		} catch {
			return new Set();
		}
	}

	const upstreamRef = target === 'HEAD' ? '@{upstream}' : `${target}@{upstream}`;
	try {
		const output = await runGit(repoPath, ['rev-list', `${upstreamRef}..${target}`]);
		return new Set(output.split('\n').map((s) => s.trim()).filter(Boolean));
	} catch {
		// No upstream configured: commits not reachable from any remote tracking ref
		try {
			const output = await runGit(repoPath, ['rev-list', target, '--not', '--remotes']);
			return new Set(output.split('\n').map((s) => s.trim()).filter(Boolean));
		} catch {
			return new Set();
		}
	}
}
