import * as path from 'node:path';
import * as vscode from 'vscode';
import {
	buildTillerUri,
	TILLER_SCHEME,
	TillerContentProvider,
} from './contentProvider';
import { TillerDecorationProvider } from './decorationProvider';
import { CommitGraphManager } from './graphPanel';
import { RepoWatcher } from './repoWatcher';
import {
	checkoutBranch,
	commitChanges,
	createBranch,
	deleteBranch,
	discardFile,
	fetchRepo,
	pullRepo,
	pushRepo,
	stageAll,
	stageFile,
	stashApply,
	stashDrop,
	stashPop,
	stashPush,
	unstageAll,
	unstageFile,
} from './git';
import {
	BranchNode,
	ChangedFileNode,
	ChangeScopeNode,
	CommitNode,
	TillerTreeProvider,
	GroupNode,
	LoadMoreCommitsNode,
	RepoNode,
	StashNode,
	WorkingFileNode,
} from './treeProvider';

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface TillerApi {
	provider: TillerTreeProvider;
	treeView: vscode.TreeView<import('./treeProvider').TillerNode>;
	graphManager: CommitGraphManager;
}

export function activate(context: vscode.ExtensionContext): TillerApi {
	const output = vscode.window.createOutputChannel('Tiller');
	const log = (message: string) => output.appendLine(`[${new Date().toISOString()}] ${message}`);
	log('Tiller activated');

	let provider: TillerTreeProvider;
	let graphManager: CommitGraphManager;
	let treeView: vscode.TreeView<import('./treeProvider').TillerNode>;

	const updateBadge = (repos: readonly import('./git').RepoInfo[]) => {
		if (!treeView) {
			return;
		}
		const totalChanges = repos.reduce((sum, r) => sum + r.changeCount, 0);
		treeView.badge =
			totalChanges > 0
				? {
						value: totalChanges,
						tooltip: `${totalChanges} uncommitted ${totalChanges === 1 ? 'change' : 'changes'}`,
					}
				: undefined;
	};

	const repoWatcher = new RepoWatcher((repoPath) => {
		void provider.refreshRepo(repoPath);
		void graphManager.refreshRepo(repoPath);
	}, log);
	provider = new TillerTreeProvider(log, (repos) => {
		void repoWatcher.syncRepos(repos.map((r) => r.path));
		updateBadge(repos);
	});
	graphManager = new CommitGraphManager(provider.cache, (repoPath) =>
		provider.refreshRepo(repoPath)
	);
	const contentProvider = new TillerContentProvider();
	const decorationProvider = new TillerDecorationProvider();

	treeView = vscode.window.createTreeView('tiller.repositories', {
		treeDataProvider: provider,
		showCollapseAll: true,
	});

	async function pickRepoPath(
		node?: RepoNode | GroupNode | ChangeScopeNode
	): Promise<{ repoPath: string; repoName?: string } | undefined> {
		if (node?.kind === 'repo') {
			return { repoPath: node.repo.path, repoName: node.repo.name };
		}
		if (node?.kind === 'group' || node?.kind === 'changeScope') {
			return { repoPath: node.repoPath };
		}
		const repos = provider.getDiscoveredRepos();
		if (repos.length === 1) {
			return { repoPath: repos[0].path, repoName: repos[0].name };
		}
		if (repos.length > 1) {
			const picked = await vscode.window.showQuickPick(
				repos.map((r) => ({
					label: r.name,
					description: r.branch,
					detail: r.path,
					repoPath: r.path,
					repoName: r.name,
				})),
				{ placeHolder: 'Select repository' }
			);
			if (picked) {
				return { repoPath: picked.repoPath, repoName: picked.repoName };
			}
		}
		return undefined;
	}

	const refreshUris = (uris: readonly vscode.Uri[]) => {
		const repoPaths = new Set<string>();
		for (const uri of uris) {
			const repoPath = provider.findRepoPathForUri(uri);
			if (repoPath) {
				repoPaths.add(repoPath);
			}
		}
		for (const repoPath of repoPaths) {
			void provider.refreshRepo(repoPath);
		}
	};

	context.subscriptions.push(
		output,
		repoWatcher,
		graphManager,
		treeView,
		vscode.workspace.registerTextDocumentContentProvider(TILLER_SCHEME, contentProvider),
		vscode.window.registerFileDecorationProvider(decorationProvider),
		vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()),
		vscode.workspace.onDidSaveTextDocument((doc) => refreshUris([doc.uri])),
		vscode.workspace.onDidCreateFiles((e) => refreshUris(e.files)),
		vscode.workspace.onDidDeleteFiles((e) => refreshUris(e.files)),
		vscode.workspace.onDidRenameFiles((e) =>
			refreshUris(e.files.flatMap((f) => [f.oldUri, f.newUri]))
		),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('tiller')) {
				provider.refresh();
			}
		}),
		vscode.commands.registerCommand('tiller.refresh', () => provider.refresh()),
		vscode.commands.registerCommand('tiller.openCommitGraph', async (node?: RepoNode | GroupNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			await graphManager.open(target.repoPath, target.repoName);
		}),
		vscode.commands.registerCommand('tiller.loadMoreCommits', (node: LoadMoreCommitsNode) => {
			if (node && node.kind === 'loadMoreCommits') {
				provider.loadMoreCommits(node);
			}
		}),
		vscode.commands.registerCommand('tiller.switchBranch', async (node?: RepoNode | GroupNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			const { repoPath } = target;
			const branches = await provider.cache.getBranches(repoPath);
			if (branches.length === 0) {
				vscode.window.showInformationMessage('No branches found in repository.');
				return;
			}
			const picked = await vscode.window.showQuickPick(
				branches.map((branch) => ({
					label: `${branch.isCurrent ? '$(check) ' : branch.isRemote ? '$(cloud) ' : '$(git-branch) '}${branch.name}`,
					description: `${branch.shortHash} · ${branch.relativeDate}`,
					branch,
				})),
				{ placeHolder: 'Switch to branch' }
			);
			if (!picked || picked.branch.isCurrent) {
				return;
			}
			try {
				await checkoutBranch(repoPath, picked.branch);
				await provider.refreshRepo(repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Switch branch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.checkoutBranch', async (node: BranchNode) => {
			if (!node || node.kind !== 'branch') {
				return;
			}
			try {
				await checkoutBranch(node.repoPath, node.branch);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Checkout failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.createBranch', async (node: GroupNode) => {
			if (!node || node.kind !== 'group') {
				return;
			}
			const name = await vscode.window.showInputBox({
				prompt: 'New branch name',
				placeHolder: 'feature/my-branch',
			});
			if (!name || !name.trim()) {
				return;
			}
			try {
				await createBranch(node.repoPath, name.trim());
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Create branch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.deleteBranch', async (node: BranchNode) => {
			if (!node || node.kind !== 'branch' || node.branch.isRemote) {
				return;
			}
			const choice = await vscode.window.showWarningMessage(
				`Delete branch "${node.branch.name}"?`,
				{ modal: true },
				'Delete',
				'Force Delete'
			);
			if (!choice) {
				return;
			}
			try {
				await deleteBranch(node.repoPath, node.branch.name, choice === 'Force Delete');
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Delete branch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.stashPush', async (node: GroupNode) => {
			if (!node || node.kind !== 'group') {
				return;
			}
			const message = await vscode.window.showInputBox({
				prompt: 'Stash message (optional)',
				placeHolder: 'WIP changes',
			});
			if (message === undefined) {
				return;
			}
			try {
				await stashPush(node.repoPath, message);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.stashApply', async (node: StashNode) => {
			if (!node || node.kind !== 'stash') {
				return;
			}
			try {
				await stashApply(node.repoPath, node.stash.ref);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Apply stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.stashPop', async (node: StashNode) => {
			if (!node || node.kind !== 'stash') {
				return;
			}
			try {
				await stashPop(node.repoPath, node.stash.ref);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Pop stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.stashDrop', async (node: StashNode) => {
			if (!node || node.kind !== 'stash') {
				return;
			}
			const choice = await vscode.window.showWarningMessage(
				`Drop ${node.stash.ref} (${node.stash.message})?`,
				{ modal: true },
				'Drop'
			);
			if (choice !== 'Drop') {
				return;
			}
			try {
				await stashDrop(node.repoPath, node.stash.ref);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Drop stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.openWorkingFileDiff', async (node: WorkingFileNode) => {
			if (!node || node.kind !== 'workingFile') {
				return;
			}
			const fileName = path.basename(node.file.path);
			const leftPath = node.file.previousPath ?? node.file.path;
			if (node.file.staged) {
				const leftUri = buildTillerUri(
					node.repoPath,
					node.file.status === 'A' ? '' : 'HEAD',
					leftPath
				);
				const rightUri = buildTillerUri(
					node.repoPath,
					node.file.status === 'D' ? '' : 'INDEX',
					node.file.path
				);
				await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (Staged)`);
			} else {
				const leftUri = buildTillerUri(
					node.repoPath,
					node.file.status === '?' ? '' : 'INDEX',
					leftPath
				);
				const rightUri =
					node.file.status === 'D'
						? buildTillerUri(node.repoPath, '', node.file.path)
						: vscode.Uri.file(path.join(node.repoPath, node.file.path));
				await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (Working Tree)`);
			}
		}),
		vscode.commands.registerCommand('tiller.openWorkingFile', async (node: WorkingFileNode) => {
			if (!node || node.kind !== 'workingFile' || node.file.status === 'D') {
				return;
			}
			const fileUri = vscode.Uri.file(path.join(node.repoPath, node.file.path));
			await vscode.window.showTextDocument(fileUri);
		}),
		vscode.commands.registerCommand('tiller.stageFile', async (node: WorkingFileNode) => {
			if (!node || node.kind !== 'workingFile') {
				return;
			}
			try {
				await stageFile(node.repoPath, node.file.path);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Stage failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.stageAll', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			try {
				await stageAll(target.repoPath);
				await provider.refreshRepo(target.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Stage all failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.unstageFile', async (node: WorkingFileNode) => {
			if (!node || node.kind !== 'workingFile') {
				return;
			}
			try {
				await unstageFile(node.repoPath, node.file.path);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Unstage failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.unstageAll', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			try {
				await unstageAll(target.repoPath);
				await provider.refreshRepo(target.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Unstage all failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.discardFile', async (node: WorkingFileNode) => {
			if (!node || node.kind !== 'workingFile' || node.file.staged) {
				return;
			}
			const action = node.file.status === '?' ? 'Delete File' : 'Discard Changes';
			const detail =
				node.file.status === '?'
					? `Permanently delete untracked file "${node.file.path}"?`
					: `Discard uncommitted changes to "${node.file.path}"?`;
			const choice = await vscode.window.showWarningMessage(detail, { modal: true }, action);
			if (choice !== action) {
				return;
			}
			try {
				await discardFile(node.repoPath, node.file);
				await provider.refreshRepo(node.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Discard failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.commit', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			const changes = await provider.cache.getWorkingTreeChanges(target.repoPath);
			if (changes.staged.length === 0) {
				if (changes.unstaged.length === 0) {
					vscode.window.showInformationMessage('There are no changes to commit.');
					return;
				}
				const choice = await vscode.window.showInformationMessage(
					'There are no staged changes. Stage all changes and commit?',
					{ modal: true },
					'Stage All & Commit'
				);
				if (choice !== 'Stage All & Commit') {
					return;
				}
				try {
					await stageAll(target.repoPath);
				} catch (error) {
					vscode.window.showErrorMessage(`Stage all failed: ${errorMessage(error)}`);
					return;
				}
			}

			const message = await vscode.window.showInputBox({
				prompt: 'Commit message',
				placeHolder: 'Describe your changes...',
			});
			if (!message || !message.trim()) {
				return;
			}
			try {
				await commitChanges(target.repoPath, message.trim());
				await provider.refreshRepo(target.repoPath);
				await graphManager.refreshRepo(target.repoPath);
			} catch (error) {
				vscode.window.showErrorMessage(`Commit failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.push', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Tiller: Pushing ${target.repoName ?? path.basename(target.repoPath)}...`,
					},
					async () => {
						await pushRepo(target.repoPath);
					}
				);
				await provider.refreshRepo(target.repoPath);
				await graphManager.refreshRepo(target.repoPath);
				vscode.window.setStatusBarMessage('Tiller: Push completed', 3000);
			} catch (error) {
				vscode.window.showErrorMessage(`Push failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.pull', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Tiller: Pulling ${target.repoName ?? path.basename(target.repoPath)}...`,
					},
					async () => {
						await pullRepo(target.repoPath);
					}
				);
				await provider.refreshRepo(target.repoPath);
				await graphManager.refreshRepo(target.repoPath);
				vscode.window.setStatusBarMessage('Tiller: Pull completed', 3000);
			} catch (error) {
				vscode.window.showErrorMessage(`Pull failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.fetch', async (node?: RepoNode | GroupNode | ChangeScopeNode) => {
			const target = await pickRepoPath(node);
			if (!target) {
				return;
			}
			try {
				await vscode.window.withProgress(
					{
						location: vscode.ProgressLocation.Notification,
						title: `Tiller: Fetching ${target.repoName ?? path.basename(target.repoPath)}...`,
					},
					async () => {
						await fetchRepo(target.repoPath);
					}
				);
				await provider.refreshRepo(target.repoPath);
				await graphManager.refreshRepo(target.repoPath);
				vscode.window.setStatusBarMessage('Tiller: Fetch completed', 3000);
			} catch (error) {
				vscode.window.showErrorMessage(`Fetch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('tiller.copyCommitHash', async (node: CommitNode) => {
			if (!node || node.kind !== 'commit') {
				return;
			}
			await vscode.env.clipboard.writeText(node.commit.hash);
		}),
		vscode.commands.registerCommand('tiller.openFileDiff', async (node: ChangedFileNode) => {
			if (!node || node.kind !== 'changedFile') {
				return;
			}
			const leftPath = node.file.previousPath ?? node.file.path;
			const leftUri = buildTillerUri(node.repoPath, node.baseRef, leftPath);
			const rightUri = buildTillerUri(node.repoPath, node.targetRef, node.file.path);
			await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, node.diffTitle);
		})
	);

	// Populate repositories, watchers, and the Activity Bar badge right after startup
	void provider.getChildren();

	return { provider, treeView, graphManager };
}

export function deactivate(): void {
	// Nothing to clean up
}
