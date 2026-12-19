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

async function scanDir(dir: string, depth: number, maxDepth: number, found: Set<string>): Promise<void> {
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
			.filter((entry) => entry.isDirectory() && !IGNORED_DIRS.has(entry.name))
			.map((entry) => scanDir(path.join(dir, entry.name), depth + 1, maxDepth, found))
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

	let isDirty = false;
	try {
		const status = await runGit(repoPath, ['status', '--porcelain']);
		isDirty = status.trim().length > 0;
	} catch {
		// Bare or no-checkout repository may not have a working tree
	}

	return {
		name: path.basename(repoPath),
		path: repoPath,
		branch,
		isDirty,
	};
}

export async function discoverRepos(roots: string[], maxDepth = 3): Promise<RepoInfo[]> {
	const found = new Set<string>();
	await Promise.all(roots.map((root) => scanDir(root, 0, maxDepth, found)));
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
			.filter((b) => !b.name.endsWith('/HEAD'));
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

export async function createBranch(repoPath: string, name: string): Promise<void> {
	await runGit(repoPath, ['checkout', '-b', name]);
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
	try {
		return await runGit(repoPath, ['show', `${ref}:${filePath}`]);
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
