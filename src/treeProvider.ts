import * as path from 'node:path';
import * as vscode from 'vscode';
import { BranchTreeFolder, buildBranchTree } from './branchTree';
import {
	buildBranchDecoUri,
	buildCommitDecoUri,
	buildFileDecoUri,
	buildRepoDecoUri,
} from './decorationProvider';
import {
	BranchInfo,
	ChangedFileInfo,
	CommitInfo,
	discoverRepos,
	getRepoInfo,
	RepoInfo,
	StashInfo,
	TagInfo,
	WorkingFileChange,
} from './git';
import { RepoCache } from './repoCache';

export type GitTillerNode =
	| RepoNode
	| GroupNode
	| ChangeScopeNode
	| WorkingFileNode
	| CommitNode
	| LoadMoreCommitsNode
	| BranchScopeNode
	| BranchFolderNode
	| BranchNode
	| TagNode
	| StashNode
	| ChangedFileNode;

export type GroupKind = 'changes' | 'commits' | 'branches' | 'tags' | 'stashes';

export class RepoNode extends vscode.TreeItem {
	readonly kind = 'repo' as const;
	constructor(public repo: RepoInfo) {
		super(repo.name, vscode.TreeItemCollapsibleState.Collapsed);
		this.id = `repo:${repo.path}`;
		this.contextValue = 'repo';
		this.applyRepoInfo(repo);
	}

	applyRepoInfo(repo: RepoInfo): void {
		this.repo = repo;
		const syncParts: string[] = [];
		if (repo.ahead > 0) {
			syncParts.push(`↑${repo.ahead}`);
		}
		if (repo.behind > 0) {
			syncParts.push(`↓${repo.behind}`);
		}
		this.description = syncParts.length > 0 ? `${repo.branch} ${syncParts.join(' ')}` : repo.branch;
		const statusNote = repo.isDirty ? ' (uncommitted changes)' : '';
		const syncNote =
			syncParts.length > 0 ? `\nAhead: ${repo.ahead}, Behind: ${repo.behind}` : '';
		this.tooltip = `${repo.path}\nBranch: ${repo.branch}${statusNote}${syncNote}`;
		this.iconPath = new vscode.ThemeIcon(
			'repo',
			new vscode.ThemeColor(
				repo.isDirty ? 'gitDecoration.modifiedResourceForeground' : 'charts.blue'
			)
		);
		this.resourceUri = buildRepoDecoUri(repo.path, repo.isDirty);
	}
}

export class GroupNode extends vscode.TreeItem {
	readonly kind = 'group' as const;
	constructor(
		public readonly parent: RepoNode,
		public readonly repoPath: string,
		public readonly groupKind: GroupKind,
		label: string,
		icon: string,
		colorId: string,
		contextValue: string,
		description?: string
	) {
		super(label, vscode.TreeItemCollapsibleState.Collapsed);
		this.id = `group:${repoPath}:${groupKind}`;
		if (description) {
			this.description = description;
		}
		this.iconPath = new vscode.ThemeIcon(icon, new vscode.ThemeColor(colorId));
		this.contextValue = contextValue;
	}
}

export class CommitNode extends vscode.TreeItem {
	readonly kind = 'commit' as const;
	constructor(
		public readonly parent: GroupNode | BranchNode,
		public readonly repoPath: string,
		public readonly commit: CommitInfo,
		public readonly isUnpushed = false
	) {
		super(commit.subject || '(no message)', vscode.TreeItemCollapsibleState.Collapsed);
		const prefix = isUnpushed ? '↑ ' : '';
		this.description = `${prefix}${commit.shortHash} · ${commit.author} · ${commit.relativeDate}`;
		this.tooltip = `${commit.hash}${isUnpushed ? ' (unpushed)' : ''}\n${commit.subject}\n${commit.author} (${commit.relativeDate})`;
		this.iconPath = new vscode.ThemeIcon(
			isUnpushed ? 'arrow-up' : 'git-commit',
			new vscode.ThemeColor(isUnpushed ? 'charts.orange' : 'charts.blue')
		);
		this.resourceUri = buildCommitDecoUri(repoPath, commit.hash, isUnpushed);
		this.contextValue = 'commit';
	}
}

export class LoadMoreCommitsNode extends vscode.TreeItem {
	readonly kind = 'loadMoreCommits' as const;
	constructor(
		public readonly parent: GroupNode | BranchNode,
		public readonly repoPath: string,
		public readonly ref?: string
	) {
		super('Load more commits...', vscode.TreeItemCollapsibleState.None);
		this.iconPath = new vscode.ThemeIcon('ellipsis', new vscode.ThemeColor('descriptionForeground'));
		this.contextValue = 'loadMoreCommits';
		this.command = {
			command: 'gittiller.loadMoreCommits',
			title: 'Load More Commits',
			arguments: [this],
		};
	}
}

export class BranchScopeNode extends vscode.TreeItem {
	readonly kind = 'branchScope' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string,
		public readonly scope: 'local' | 'remote',
		public readonly folder: BranchTreeFolder
	) {
		super(
			scope === 'local' ? 'Local' : 'Remotes',
			scope === 'local'
				? vscode.TreeItemCollapsibleState.Expanded
				: vscode.TreeItemCollapsibleState.Collapsed
		);
		this.description = String(folder.totalBranches);
		this.iconPath = new vscode.ThemeIcon(
			scope === 'local' ? 'git-branch' : 'cloud',
			new vscode.ThemeColor(scope === 'local' ? 'charts.green' : 'charts.blue')
		);
		this.contextValue = scope === 'local' ? 'localBranchesScope' : 'remoteBranchesScope';
	}
}

export class BranchFolderNode extends vscode.TreeItem {
	readonly kind = 'branchFolder' as const;
	constructor(
		public readonly parent: BranchScopeNode | BranchFolderNode,
		public readonly repoPath: string,
		public readonly folder: BranchTreeFolder,
		public readonly isRemoteRoot: boolean
	) {
		super(folder.name, vscode.TreeItemCollapsibleState.Collapsed);
		this.description = String(folder.totalBranches);
		this.tooltip = folder.prefix;
		this.iconPath = new vscode.ThemeIcon(
			isRemoteRoot ? 'remote' : 'folder',
			new vscode.ThemeColor(isRemoteRoot ? 'charts.blue' : 'charts.orange')
		);
		this.contextValue = 'branchFolder';
	}
}

export class BranchNode extends vscode.TreeItem {
	readonly kind = 'branch' as const;
	constructor(
		public readonly parent: BranchScopeNode | BranchFolderNode,
		public readonly repoPath: string,
		public readonly branch: BranchInfo,
		label: string
	) {
		super(label, vscode.TreeItemCollapsibleState.Collapsed);
		this.description = `${branch.shortHash} · ${branch.relativeDate}`;
		this.tooltip = `${branch.name} (${branch.shortHash})`;
		this.iconPath = new vscode.ThemeIcon(
			branch.isCurrent ? 'check' : branch.isRemote ? 'cloud' : 'git-branch',
			new vscode.ThemeColor(branch.isRemote ? 'charts.blue' : 'charts.green')
		);
		this.resourceUri = buildBranchDecoUri(repoPath, branch.name, branch.isCurrent);
		this.contextValue = branch.isCurrent
			? 'currentBranch'
			: branch.isRemote
				? 'remoteBranch'
				: 'localBranch';
	}
}

export class TagNode extends vscode.TreeItem {
	readonly kind = 'tag' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string,
		public readonly tag: TagInfo
	) {
		super(tag.name, vscode.TreeItemCollapsibleState.None);
		this.description = `${tag.shortHash} · ${tag.relativeDate}`;
		this.tooltip = `${tag.name} (${tag.shortHash})`;
		this.iconPath = new vscode.ThemeIcon('tag', new vscode.ThemeColor('charts.yellow'));
		this.contextValue = 'tag';
	}
}

export class StashNode extends vscode.TreeItem {
	readonly kind = 'stash' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string,
		public readonly stash: StashInfo
	) {
		super(stash.message || stash.ref, vscode.TreeItemCollapsibleState.Collapsed);
		this.description = `${stash.ref} · ${stash.relativeDate}`;
		this.tooltip = `${stash.ref}: ${stash.message} (${stash.relativeDate})`;
		this.iconPath = new vscode.ThemeIcon('archive', new vscode.ThemeColor('charts.purple'));
		this.contextValue = 'stash';
	}
}

function diffIconForStatus(status: string): vscode.ThemeIcon {
	switch (status) {
		case 'A':
			return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.addedResourceForeground'));
		case '?':
			return new vscode.ThemeIcon('diff-added', new vscode.ThemeColor('gitDecoration.untrackedResourceForeground'));
		case 'D':
			return new vscode.ThemeIcon('diff-removed', new vscode.ThemeColor('gitDecoration.deletedResourceForeground'));
		case 'R':
		case 'C':
			return new vscode.ThemeIcon('diff-renamed', new vscode.ThemeColor('gitDecoration.renamedResourceForeground'));
		default:
			return new vscode.ThemeIcon('diff-modified', new vscode.ThemeColor('gitDecoration.modifiedResourceForeground'));
	}
}

export class ChangedFileNode extends vscode.TreeItem {
	readonly kind = 'changedFile' as const;
	constructor(
		public readonly parent: CommitNode | StashNode,
		public readonly repoPath: string,
		public readonly file: ChangedFileInfo,
		public readonly baseRef: string,
		public readonly targetRef: string,
		public readonly diffTitle: string
	) {
		const fileName = path.basename(file.path);
		const dirName = path.dirname(file.path);
		super(fileName, vscode.TreeItemCollapsibleState.None);
		this.description = dirName === '.' ? '' : dirName;
		this.tooltip = file.previousPath
			? `${file.status} ${file.previousPath} → ${file.path}`
			: `${file.status} ${file.path}`;
		this.iconPath = diffIconForStatus(file.status);
		this.resourceUri = buildFileDecoUri(repoPath, targetRef || baseRef, file.path, file.status);
		this.contextValue = 'changedFile';
		this.command = {
			command: 'gittiller.openFileDiff',
			title: 'Open File Diff',
			arguments: [this],
		};
	}
}

export class ChangeScopeNode extends vscode.TreeItem {
	readonly kind = 'changeScope' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string,
		public readonly scope: 'staged' | 'unstaged',
		public readonly files: WorkingFileChange[]
	) {
		super(
			scope === 'staged' ? 'Staged Changes' : 'Unstaged Changes',
			vscode.TreeItemCollapsibleState.Expanded
		);
		this.id = `changeScope:${repoPath}:${scope}`;
		this.description = String(files.length);
		this.iconPath = new vscode.ThemeIcon(
			scope === 'staged' ? 'check' : 'edit',
			new vscode.ThemeColor(
				scope === 'staged'
					? 'gitDecoration.addedResourceForeground'
					: 'gitDecoration.modifiedResourceForeground'
			)
		);
		this.contextValue = scope === 'staged' ? 'stagedScope' : 'unstagedScope';
	}
}

export class WorkingFileNode extends vscode.TreeItem {
	readonly kind = 'workingFile' as const;
	constructor(
		public readonly parent: ChangeScopeNode,
		public readonly repoPath: string,
		public readonly file: WorkingFileChange
	) {
		const fileName = path.basename(file.path);
		const dirName = path.dirname(file.path);
		super(fileName, vscode.TreeItemCollapsibleState.None);
		this.description = dirName === '.' ? '' : dirName;
		this.tooltip = file.previousPath
			? `${file.status} ${file.previousPath} → ${file.path}`
			: `${file.status} ${file.path}`;
		this.iconPath = diffIconForStatus(file.status);
		this.resourceUri = buildFileDecoUri(
			repoPath,
			file.staged ? 'STAGED' : 'WORKTREE',
			file.path,
			file.status
		);
		this.contextValue = file.staged ? 'stagedFile' : 'unstagedFile';
		this.command = {
			command: 'gittiller.openWorkingFileDiff',
			title: 'Open Working File Diff',
			arguments: [this],
		};
	}
}

export class GitTillerTreeProvider implements vscode.TreeDataProvider<GitTillerNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<GitTillerNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	readonly cache = new RepoCache();
	private readonly commitLimits = new Map<string, number>();
	private readonly repoNodes = new Map<string, RepoNode>();

	constructor(
		private readonly log: (message: string) => void,
		private readonly onReposChanged?: (repos: RepoInfo[]) => void
	) {}

	getDiscoveredRepos(): RepoInfo[] {
		return Array.from(this.repoNodes.values()).map((node) => node.repo);
	}

	findRepoPathForUri(uri: vscode.Uri): string | undefined {
		if (uri.scheme !== 'file') {
			return undefined;
		}
		const fsPath = path.resolve(uri.fsPath);
		let bestMatch: string | undefined;
		for (const repoPath of this.repoNodes.keys()) {
			const normalized = path.resolve(repoPath);
			if (
				fsPath === normalized ||
				fsPath.startsWith(normalized + path.sep)
			) {
				if (!bestMatch || normalized.length > bestMatch.length) {
					bestMatch = repoPath;
				}
			}
		}
		return bestMatch;
	}

	refresh(node?: GitTillerNode): void {
		if (!node) {
			this.cache.invalidateAll();
		}
		this._onDidChangeTreeData.fire(node);
	}

	async refreshRepo(repoPath: string): Promise<void> {
		this.cache.invalidateRepo(repoPath);
		const repoNode = this.repoNodes.get(repoPath);
		if (!repoNode) {
			this._onDidChangeTreeData.fire();
			return;
		}
		const info = await getRepoInfo(repoPath);
		repoNode.applyRepoInfo(info);
		this.cache.prefetchRepo(repoPath, this.getCommitsPageSize());
		this.onReposChanged?.(this.getDiscoveredRepos());
		this._onDidChangeTreeData.fire(repoNode);
	}

	loadMoreCommits(node: LoadMoreCommitsNode): void {
		const pageSize = this.getCommitsPageSize();
		const key = this.commitLimitKey(node.repoPath, node.ref);
		const current = this.commitLimits.get(key) ?? pageSize;
		this.commitLimits.set(key, current + pageSize);
		this._onDidChangeTreeData.fire(node.parent);
	}

	getTreeItem(element: GitTillerNode): vscode.TreeItem {
		return element;
	}

	getParent(element: GitTillerNode): GitTillerNode | undefined {
		if (element.kind === 'repo') {
			return undefined;
		}
		return element.parent;
	}

	async getChildren(element?: GitTillerNode): Promise<GitTillerNode[]> {
		try {
			if (!element) {
				const folders = vscode.workspace.workspaceFolders ?? [];
				this.log(`getChildren(root): ${folders.length} workspace folder(s)`);
				if (folders.length === 0) {
					this.onReposChanged?.([]);
					this.repoNodes.clear();
					return [];
				}
				const config = vscode.workspace.getConfiguration('gittiller');
				const maxDepth = config.get<number>('maxScanDepth', 3);
				const excludePaths = config.get<string[]>('excludePaths', []);
				const repos = await discoverRepos(
					folders.map((f) => f.uri.fsPath),
					maxDepth,
					excludePaths
				);
				this.log(`discovered ${repos.length} repo(s): ${repos.map((r) => r.name).join(', ')}`);
				const pageSize = this.getCommitsPageSize();
				const nodes: RepoNode[] = [];
				const seen = new Set<string>();
				for (const repo of repos) {
					seen.add(repo.path);
					let node = this.repoNodes.get(repo.path);
					if (node) {
						node.applyRepoInfo(repo);
					} else {
						node = new RepoNode(repo);
						this.repoNodes.set(repo.path, node);
					}
					nodes.push(node);
					this.cache.prefetchRepo(repo.path, pageSize);
				}
				for (const existingPath of this.repoNodes.keys()) {
					if (!seen.has(existingPath)) {
						this.repoNodes.delete(existingPath);
					}
				}
				this.onReposChanged?.(repos);
				return nodes;
			}

			if (element.kind === 'repo') {
				this.cache.prefetchRepo(element.repo.path, this.getCommitsPageSize());
				return [
					new GroupNode(
						element,
						element.repo.path,
						'changes',
						'Changes',
						'diff',
						'gitDecoration.modifiedResourceForeground',
						'changesGroup',
						element.repo.changeCount > 0 ? String(element.repo.changeCount) : undefined
					),
					new GroupNode(
						element,
						element.repo.path,
						'commits',
						'Commits',
						'history',
						'charts.blue',
						'commitsGroup',
						element.repo.ahead > 0 ? `↑${element.repo.ahead}` : undefined
					),
					new GroupNode(element, element.repo.path, 'branches', 'Branches', 'git-branch', 'charts.green', 'branchesGroup'),
					new GroupNode(element, element.repo.path, 'tags', 'Tags', 'tag', 'charts.yellow', 'tagsGroup'),
					new GroupNode(element, element.repo.path, 'stashes', 'Stashes', 'archive', 'charts.purple', 'stashesGroup'),
				];
			}

			if (element.kind === 'group') {
				switch (element.groupKind) {
					case 'changes': {
						const changes = await this.cache.getWorkingTreeChanges(element.repoPath);
						const nodes: GitTillerNode[] = [];
						if (changes.staged.length > 0) {
							nodes.push(new ChangeScopeNode(element, element.repoPath, 'staged', changes.staged));
						}
						if (changes.unstaged.length > 0) {
							nodes.push(new ChangeScopeNode(element, element.repoPath, 'unstaged', changes.unstaged));
						}
						return nodes;
					}
					case 'commits': {
						return this.buildCommitNodes(element, element.repoPath);
					}
					case 'branches': {
						const branches = await this.cache.getBranches(element.repoPath);
						const local = branches.filter((b) => !b.isRemote);
						const remote = branches.filter((b) => b.isRemote);
						const nodes: GitTillerNode[] = [];
						if (local.length > 0) {
							nodes.push(new BranchScopeNode(element, element.repoPath, 'local', buildBranchTree(local)));
						}
						if (remote.length > 0) {
							nodes.push(new BranchScopeNode(element, element.repoPath, 'remote', buildBranchTree(remote)));
						}
						return nodes;
					}
					case 'tags': {
						const tags = await this.cache.getTags(element.repoPath);
						return tags.map((tag) => new TagNode(element, element.repoPath, tag));
					}
					case 'stashes': {
						const stashes = await this.cache.getStashes(element.repoPath);
						return stashes.map((stash) => new StashNode(element, element.repoPath, stash));
					}
				}
			}

			if (element.kind === 'changeScope') {
				return element.files.map((file) => new WorkingFileNode(element, element.repoPath, file));
			}

			if (element.kind === 'branchScope') {
				return this.folderChildren(element, element.repoPath, element.folder, element.scope === 'remote');
			}

			if (element.kind === 'branchFolder') {
				return this.folderChildren(element, element.repoPath, element.folder, false);
			}

			if (element.kind === 'branch') {
				return this.buildCommitNodes(element, element.repoPath, element.branch.name);
			}

			if (element.kind === 'commit') {
				const files = await this.cache.getCommitFiles(element.repoPath, element.commit.hash);
				return files.map((file) => {
					const baseRef = file.status === 'A' ? '' : `${element.commit.hash}^`;
					const targetRef = file.status === 'D' ? '' : element.commit.hash;
					const title = `${path.basename(file.path)} (${element.commit.shortHash})`;
					return new ChangedFileNode(element, element.repoPath, file, baseRef, targetRef, title);
				});
			}

			if (element.kind === 'stash') {
				const files = await this.cache.getStashFiles(element.repoPath, element.stash.ref);
				return files.map((file) => {
					const baseRef = file.status === 'A' || file.status === '?' ? '' : `${element.stash.ref}^1`;
					const targetRef = file.status === 'D' ? '' : element.stash.ref;
					const title = `${path.basename(file.path)} (${element.stash.ref})`;
					return new ChangedFileNode(element, element.repoPath, file, baseRef, targetRef, title);
				});
			}

			return [];
		} catch (error) {
			this.log(`getChildren error: ${error instanceof Error ? error.stack ?? error.message : String(error)}`);
			return [];
		}
	}

	private commitLimitKey(repoPath: string, ref?: string): string {
		return `${repoPath}:${ref ?? 'HEAD'}`;
	}

	private async buildCommitNodes(
		parent: GroupNode | BranchNode,
		repoPath: string,
		ref?: string
	): Promise<GitTillerNode[]> {
		const limit = this.commitLimits.get(this.commitLimitKey(repoPath, ref)) ?? this.getCommitsPageSize();
		const [commits, unpushed] = await Promise.all([
			this.cache.getCommits(repoPath, limit + 1, ref),
			this.cache.getUnpushedCommits(repoPath, ref),
		]);
		const hasMore = commits.length > limit;
		const visible = hasMore ? commits.slice(0, limit) : commits;
		const nodes: GitTillerNode[] = visible.map(
			(commit) => new CommitNode(parent, repoPath, commit, unpushed.has(commit.hash))
		);
		if (hasMore) {
			nodes.push(new LoadMoreCommitsNode(parent, repoPath, ref));
		}
		return nodes;
	}

	private folderChildren(
		parent: BranchScopeNode | BranchFolderNode,
		repoPath: string,
		folder: BranchTreeFolder,
		childrenAreRemoteRoots: boolean
	): GitTillerNode[] {
		const folderNodes: GitTillerNode[] = folder.folders.map(
			(child) => new BranchFolderNode(parent, repoPath, child, childrenAreRemoteRoots)
		);
		const branchNodes: GitTillerNode[] = folder.branches.map(
			(leaf) => new BranchNode(parent, repoPath, leaf.branch, leaf.label)
		);
		return [...folderNodes, ...branchNodes];
	}

	private getCommitsPageSize(): number {
		return vscode.workspace
			.getConfiguration('gittiller')
			.get<number>('commitsPageSize', 50);
	}
}
