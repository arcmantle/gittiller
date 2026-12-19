import * as path from 'node:path';
import * as vscode from 'vscode';
import { BranchTreeFolder, buildBranchTree } from './branchTree';
import {
	BranchInfo,
	ChangedFileInfo,
	CommitInfo,
	discoverRepos,
	getBranches,
	getCommitFiles,
	getCommits,
	getStashes,
	getStashFiles,
	getTags,
	RepoInfo,
	StashInfo,
	TagInfo,
} from './git';

export type GitViewNode =
	| RepoNode
	| GroupNode
	| CommitNode
	| LoadMoreCommitsNode
	| BranchScopeNode
	| BranchFolderNode
	| BranchNode
	| TagNode
	| StashNode
	| ChangedFileNode;

export type GroupKind = 'commits' | 'branches' | 'tags' | 'stashes';

export class RepoNode extends vscode.TreeItem {
	readonly kind = 'repo' as const;
	constructor(public readonly repo: RepoInfo) {
		super(repo.name, vscode.TreeItemCollapsibleState.Collapsed);
		this.description = repo.isDirty ? `${repo.branch} *` : repo.branch;
		this.tooltip = `${repo.path}\nBranch: ${repo.branch}${repo.isDirty ? ' (uncommitted changes)' : ''}`;
		this.iconPath = new vscode.ThemeIcon('repo');
		this.contextValue = 'repo';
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
		contextValue: string
	) {
		super(label, vscode.TreeItemCollapsibleState.Collapsed);
		this.iconPath = new vscode.ThemeIcon(icon);
		this.contextValue = contextValue;
	}
}

export class CommitNode extends vscode.TreeItem {
	readonly kind = 'commit' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string,
		public readonly commit: CommitInfo
	) {
		super(commit.subject || '(no message)', vscode.TreeItemCollapsibleState.Collapsed);
		this.description = `${commit.shortHash} · ${commit.author} · ${commit.relativeDate}`;
		this.tooltip = `${commit.hash}\n${commit.subject}\n${commit.author} (${commit.relativeDate})`;
		this.iconPath = new vscode.ThemeIcon('git-commit');
		this.contextValue = 'commit';
	}
}

export class LoadMoreCommitsNode extends vscode.TreeItem {
	readonly kind = 'loadMoreCommits' as const;
	constructor(
		public readonly parent: GroupNode,
		public readonly repoPath: string
	) {
		super('Load more commits...', vscode.TreeItemCollapsibleState.None);
		this.iconPath = new vscode.ThemeIcon('ellipsis');
		this.contextValue = 'loadMoreCommits';
		this.command = {
			command: 'gitview.loadMoreCommits',
			title: 'Load More Commits',
			arguments: [repoPath],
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
		this.iconPath = new vscode.ThemeIcon(scope === 'local' ? 'git-branch' : 'cloud');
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
		this.iconPath = new vscode.ThemeIcon(isRemoteRoot ? 'remote' : 'folder');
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
		super(label, vscode.TreeItemCollapsibleState.None);
		this.description = `${branch.shortHash} · ${branch.relativeDate}`;
		this.tooltip = `${branch.name} (${branch.shortHash})`;
		this.iconPath = new vscode.ThemeIcon(
			branch.isCurrent ? 'check' : branch.isRemote ? 'cloud' : 'git-branch'
		);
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
		this.iconPath = new vscode.ThemeIcon('tag');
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
		this.iconPath = new vscode.ThemeIcon('archive');
		this.contextValue = 'stash';
	}
}

function diffIconForStatus(status: string): string {
	switch (status) {
		case 'A':
		case '?':
			return 'diff-added';
		case 'D':
			return 'diff-removed';
		case 'R':
		case 'C':
			return 'diff-renamed';
		default:
			return 'diff-modified';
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
		this.description = dirName === '.' ? file.status : `${file.status} · ${dirName}`;
		this.tooltip = file.previousPath
			? `${file.status} ${file.previousPath} → ${file.path}`
			: `${file.status} ${file.path}`;
		this.iconPath = new vscode.ThemeIcon(diffIconForStatus(file.status));
		this.contextValue = 'changedFile';
		this.command = {
			command: 'gitview.openFileDiff',
			title: 'Open File Diff',
			arguments: [this],
		};
	}
}

export class GitViewTreeProvider implements vscode.TreeDataProvider<GitViewNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<GitViewNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private readonly commitLimits = new Map<string, number>();

	constructor(
		private readonly log: (message: string) => void,
		private readonly onReposDiscovered?: (repoPaths: string[]) => void
	) {}

	refresh(node?: GitViewNode): void {
		this._onDidChangeTreeData.fire(node);
	}

	loadMoreCommits(repoPath: string): void {
		const pageSize = this.getCommitsPageSize();
		const current = this.commitLimits.get(repoPath) ?? pageSize;
		this.commitLimits.set(repoPath, current + pageSize);
		this.refresh();
	}

	getTreeItem(element: GitViewNode): vscode.TreeItem {
		return element;
	}

	getParent(element: GitViewNode): GitViewNode | undefined {
		if (element.kind === 'repo') {
			return undefined;
		}
		return element.parent;
	}

	async getChildren(element?: GitViewNode): Promise<GitViewNode[]> {
		try {
			if (!element) {
				const folders = vscode.workspace.workspaceFolders ?? [];
				this.log(`getChildren(root): ${folders.length} workspace folder(s)`);
				if (folders.length === 0) {
					return [];
				}
				const maxDepth = vscode.workspace
					.getConfiguration('gitview')
					.get<number>('maxScanDepth', 3);
				const repos = await discoverRepos(
					folders.map((f) => f.uri.fsPath),
					maxDepth
				);
				this.log(`discovered ${repos.length} repo(s): ${repos.map((r) => r.name).join(', ')}`);
				this.onReposDiscovered?.(repos.map((r) => r.path));
				return repos.map((repo) => new RepoNode(repo));
			}

			if (element.kind === 'repo') {
				return [
					new GroupNode(element, element.repo.path, 'commits', 'Commits', 'history', 'commitsGroup'),
					new GroupNode(element, element.repo.path, 'branches', 'Branches', 'git-branch', 'branchesGroup'),
					new GroupNode(element, element.repo.path, 'tags', 'Tags', 'tag', 'tagsGroup'),
					new GroupNode(element, element.repo.path, 'stashes', 'Stashes', 'archive', 'stashesGroup'),
				];
			}

			if (element.kind === 'group') {
				switch (element.groupKind) {
					case 'commits': {
						const limit = this.commitLimits.get(element.repoPath) ?? this.getCommitsPageSize();
						const commits = await getCommits(element.repoPath, limit + 1, 0);
						const hasMore = commits.length > limit;
						const visible = hasMore ? commits.slice(0, limit) : commits;
						const nodes: GitViewNode[] = visible.map(
							(commit) => new CommitNode(element, element.repoPath, commit)
						);
						if (hasMore) {
							nodes.push(new LoadMoreCommitsNode(element, element.repoPath));
						}
						return nodes;
					}
					case 'branches': {
						const branches = await getBranches(element.repoPath);
						const local = branches.filter((b) => !b.isRemote);
						const remote = branches.filter((b) => b.isRemote);
						const nodes: GitViewNode[] = [];
						if (local.length > 0) {
							nodes.push(new BranchScopeNode(element, element.repoPath, 'local', buildBranchTree(local)));
						}
						if (remote.length > 0) {
							nodes.push(new BranchScopeNode(element, element.repoPath, 'remote', buildBranchTree(remote)));
						}
						return nodes;
					}
					case 'tags': {
						const tags = await getTags(element.repoPath);
						return tags.map((tag) => new TagNode(element, element.repoPath, tag));
					}
					case 'stashes': {
						const stashes = await getStashes(element.repoPath);
						return stashes.map((stash) => new StashNode(element, element.repoPath, stash));
					}
				}
			}

			if (element.kind === 'branchScope') {
				return this.folderChildren(element, element.repoPath, element.folder, element.scope === 'remote');
			}

			if (element.kind === 'branchFolder') {
				return this.folderChildren(element, element.repoPath, element.folder, false);
			}

			if (element.kind === 'commit') {
				const files = await getCommitFiles(element.repoPath, element.commit.hash);
				return files.map((file) => {
					const baseRef = file.status === 'A' ? '' : `${element.commit.hash}^`;
					const targetRef = file.status === 'D' ? '' : element.commit.hash;
					const title = `${path.basename(file.path)} (${element.commit.shortHash})`;
					return new ChangedFileNode(element, element.repoPath, file, baseRef, targetRef, title);
				});
			}

			if (element.kind === 'stash') {
				const files = await getStashFiles(element.repoPath, element.stash.ref);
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

	private folderChildren(
		parent: BranchScopeNode | BranchFolderNode,
		repoPath: string,
		folder: BranchTreeFolder,
		childrenAreRemoteRoots: boolean
	): GitViewNode[] {
		const folderNodes: GitViewNode[] = folder.folders.map(
			(child) => new BranchFolderNode(parent, repoPath, child, childrenAreRemoteRoots)
		);
		const branchNodes: GitViewNode[] = folder.branches.map(
			(leaf) => new BranchNode(parent, repoPath, leaf.branch, leaf.label)
		);
		return [...folderNodes, ...branchNodes];
	}

	private getCommitsPageSize(): number {
		return vscode.workspace
			.getConfiguration('gitview')
			.get<number>('commitsPageSize', 50);
	}
}
