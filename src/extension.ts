import * as vscode from 'vscode';
import {
	buildGitViewUri,
	GITVIEW_SCHEME,
	GitViewContentProvider,
} from './contentProvider';
import { RepoWatcher } from './repoWatcher';
import {
	checkoutBranch,
	createBranch,
	deleteBranch,
	stashApply,
	stashDrop,
	stashPop,
	stashPush,
} from './git';
import {
	BranchNode,
	ChangedFileNode,
	CommitNode,
	GitViewTreeProvider,
	GroupNode,
	StashNode,
} from './treeProvider';

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

export interface GitViewApi {
	provider: GitViewTreeProvider;
	treeView: vscode.TreeView<import('./treeProvider').GitViewNode>;
}

export function activate(context: vscode.ExtensionContext): GitViewApi {
	const output = vscode.window.createOutputChannel('GitView');
	const log = (message: string) => output.appendLine(`[${new Date().toISOString()}] ${message}`);
	log('GitView activated');

	let provider: GitViewTreeProvider;
	const repoWatcher = new RepoWatcher(() => provider.refresh(), log);
	provider = new GitViewTreeProvider(log, (repoPaths) => {
		void repoWatcher.syncRepos(repoPaths);
	});
	const contentProvider = new GitViewContentProvider();

	const treeView = vscode.window.createTreeView('gitview.repositories', {
		treeDataProvider: provider,
		showCollapseAll: true,
	});

	context.subscriptions.push(
		output,
		repoWatcher,
		treeView,
		vscode.workspace.registerTextDocumentContentProvider(GITVIEW_SCHEME, contentProvider),
		vscode.workspace.onDidChangeWorkspaceFolders(() => provider.refresh()),
		vscode.workspace.onDidChangeConfiguration((e) => {
			if (e.affectsConfiguration('gitview')) {
				provider.refresh();
			}
		}),
		vscode.commands.registerCommand('gitview.refresh', () => provider.refresh()),
		vscode.commands.registerCommand('gitview.loadMoreCommits', (repoPath: string) => {
			if (typeof repoPath === 'string') {
				provider.loadMoreCommits(repoPath);
			}
		}),
		vscode.commands.registerCommand('gitview.checkoutBranch', async (node: BranchNode) => {
			if (!node || node.kind !== 'branch') {
				return;
			}
			try {
				await checkoutBranch(node.repoPath, node.branch);
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Checkout failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.createBranch', async (node: GroupNode) => {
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
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Create branch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.deleteBranch', async (node: BranchNode) => {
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
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Delete branch failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.stashPush', async (node: GroupNode) => {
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
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.stashApply', async (node: StashNode) => {
			if (!node || node.kind !== 'stash') {
				return;
			}
			try {
				await stashApply(node.repoPath, node.stash.ref);
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Apply stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.stashPop', async (node: StashNode) => {
			if (!node || node.kind !== 'stash') {
				return;
			}
			try {
				await stashPop(node.repoPath, node.stash.ref);
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Pop stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.stashDrop', async (node: StashNode) => {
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
				provider.refresh();
			} catch (error) {
				vscode.window.showErrorMessage(`Drop stash failed: ${errorMessage(error)}`);
			}
		}),
		vscode.commands.registerCommand('gitview.copyCommitHash', async (node: CommitNode) => {
			if (!node || node.kind !== 'commit') {
				return;
			}
			await vscode.env.clipboard.writeText(node.commit.hash);
		}),
		vscode.commands.registerCommand('gitview.openFileDiff', async (node: ChangedFileNode) => {
			if (!node || node.kind !== 'changedFile') {
				return;
			}
			const leftPath = node.file.previousPath ?? node.file.path;
			const leftUri = buildGitViewUri(node.repoPath, node.baseRef, leftPath);
			const rightUri = buildGitViewUri(node.repoPath, node.targetRef, node.file.path);
			await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, node.diffTitle);
		})
	);

	return { provider, treeView };
}

export function deactivate(): void {
	// Nothing to clean up
}
