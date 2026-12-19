import * as vscode from 'vscode';
import {
	BranchInfo,
	CommitInfo,
	discoverRepos,
	getBranches,
	getCommits,
	getStashes,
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
	| BranchNode
	| TagNode
	| StashNode;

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
		public readonly repoPath: string,
		public readonly commit: CommitInfo
	) {
		super(commit.subject || '(no message)', vscode.TreeItemCollapsibleState.None);
		this.description = `${commit.shortHash} · ${commit.author} · ${commit.relativeDate}`;
		this.tooltip = `${commit.hash}\n${commit.subject}\n${commit.author} (${commit.relativeDate})`;
		this.iconPath = new vscode.ThemeIcon('git-commit');
		this.contextValue = 'commit';
	}
}

export class LoadMoreCommitsNode extends vscode.TreeItem {
	readonly kind = 'loadMoreCommits' as const;
	constructor(public readonly repoPath: string) {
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

export class BranchNode extends vscode.TreeItem {
	readonly kind = 'branch' as const;
	constructor(
		public readonly repoPath: string,
		public readonly branch: BranchInfo
	) {
		super(branch.name, vscode.TreeItemCollapsibleState.None);
		this.description = `${branch.shortHash} · ${branch.relativeDate}`;
		this.tooltip = `${branch.fullName} (${branch.shortHash})`;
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
		public readonly repoPath: string,
		public readonly stash: StashInfo
	) {
		super(stash.message || stash.ref, vscode.TreeItemCollapsibleState.None);
		this.description = `${stash.ref} · ${stash.relativeDate}`;
		this.tooltip = `${stash.ref}: ${stash.message} (${stash.relativeDate})`;
		this.iconPath = new vscode.ThemeIcon('archive');
		this.contextValue = 'stash';
	}
}

export class GitViewTreeProvider implements vscode.TreeDataProvider<GitViewNode> {
	private readonly _onDidChangeTreeData = new vscode.EventEmitter<GitViewNode | undefined | void>();
	readonly onDidChangeTreeData = this._onDidChangeTreeData.event;

	private readonly commitLimits = new Map<string, number>();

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

	async getChildren(element?: GitViewNode): Promise<GitViewNode[]> {
		if (!element) {
			const folders = vscode.workspace.workspaceFolders ?? [];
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
			return repos.map((repo) => new RepoNode(repo));
		}

		if (element.kind === 'repo') {
			return [
				new GroupNode(element.repo.path, 'commits', 'Commits', 'history', 'commitsGroup'),
				new GroupNode(element.repo.path, 'branches', 'Branches', 'git-branch', 'branchesGroup'),
				new GroupNode(element.repo.path, 'tags', 'Tags', 'tag', 'tagsGroup'),
				new GroupNode(element.repo.path, 'stashes', 'Stashes', 'archive', 'stashesGroup'),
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
						(commit) => new CommitNode(element.repoPath, commit)
					);
					if (hasMore) {
						nodes.push(new LoadMoreCommitsNode(element.repoPath));
					}
					return nodes;
				}
				case 'branches': {
					const branches = await getBranches(element.repoPath);
					return branches.map((branch) => new BranchNode(element.repoPath, branch));
				}
				case 'tags': {
					const tags = await getTags(element.repoPath);
					return tags.map((tag) => new TagNode(element.repoPath, tag));
				}
				case 'stashes': {
					const stashes = await getStashes(element.repoPath);
					return stashes.map((stash) => new StashNode(element.repoPath, stash));
				}
			}
		}

		return [];
	}

	private getCommitsPageSize(): number {
		return vscode.workspace
			.getConfiguration('gitview')
			.get<number>('commitsPageSize', 50);
	}
}
