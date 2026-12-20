import * as assert from 'node:assert';
import * as path from 'node:path';
import * as vscode from 'vscode';
import type { GitTillerApi } from '../../src/extension';
import type {
	BranchFolderNode,
	BranchNode,
	BranchScopeNode,
	ChangedFileNode,
	CommitNode,
	GroupNode,
	RepoNode,
} from '../../src/treeProvider';

export async function run(): Promise<void> {
	const ext = vscode.extensions.getExtension<GitTillerApi>('arcmantle.gitgittiller');
	assert.ok(ext, 'Extension arcmantle.gitgittiller must be installed in Extension Development Host');

	// Focusing the view should activate the extension automatically
	await vscode.commands.executeCommand('gittiller.repositories.focus');
	const api = ext.isActive ? ext.exports : await ext.activate();
	assert.ok(ext.isActive, 'Extension must be active');
	assert.ok(api?.provider, 'Extension must export provider API');

	const folders = vscode.workspace.workspaceFolders ?? [];
	assert.ok(folders.length > 0, 'Workspace folder must be open in Extension Development Host');
	const rootRepoName = path.basename(folders[0].uri.fsPath);

	const rootNodes = (await api.provider.getChildren()) as RepoNode[];
	const repoNames = rootNodes.map((n) => n.repo.name);
	console.log('[vscode-test] Discovered repos:', repoNames);
	assert.ok(repoNames.includes(rootRepoName), `Expected ${rootRepoName} repo, got: ${repoNames.join(', ')}`);
	assert.ok(repoNames.includes('eye-share'), `Expected eye-share repo, got: ${repoNames.join(', ')}`);

	const eyeShare = rootNodes.find((n) => n.repo.name === 'eye-share')!;
	const groups = (await api.provider.getChildren(eyeShare)) as GroupNode[];
	assert.deepStrictEqual(
		groups.map((g) => g.groupKind),
		['changes', 'commits', 'branches', 'tags', 'stashes']
	);

	const commitsGroup = groups.find((g) => g.groupKind === 'commits')!;
	const commits = await api.provider.getChildren(commitsGroup);
	assert.ok(commits.length > 10, `Expected >10 commit nodes in eye-share, got ${commits.length}`);
	const firstCommit = commits[0] as CommitNode;
	assert.strictEqual(firstCommit.kind, 'commit');

	const branchesGroup = groups.find((g) => g.groupKind === 'branches')!;
	const branchScopes = (await api.provider.getChildren(branchesGroup)) as BranchScopeNode[];
	assert.deepStrictEqual(
		branchScopes.map((s) => s.scope),
		['local', 'remote']
	);
	const remoteScope = branchScopes.find((s) => s.scope === 'remote')!;
	const remoteChildren = await api.provider.getChildren(remoteScope);
	assert.strictEqual(
		remoteChildren.some((n) => n.kind === 'branch' && n.branch.name === 'origin'),
		false,
		'Symbolic ref origin/HEAD must not appear as a branch named origin'
	);
	const originFolder = remoteChildren.find(
		(f): f is BranchFolderNode => f.kind === 'branchFolder' && f.folder.name === 'origin'
	);
	assert.ok(originFolder, 'Expected origin remote folder under Remotes');
	const originChildren = await api.provider.getChildren(originFolder);
	assert.ok(
		originChildren.some((n) => n.kind === 'branchFolder'),
		'Expected prefix folders under origin remote'
	);
	const originMaster = originChildren.find(
		(n): n is BranchNode => n.kind === 'branch' && n.branch.name === 'origin/master'
	);
	assert.ok(originMaster, 'Expected origin/master branch node');
	const branchCommits = await api.provider.getChildren(originMaster);
	assert.ok(branchCommits.length > 10, `Expected commits when expanding origin/master, got ${branchCommits.length}`);
	assert.strictEqual(branchCommits[0].kind, 'commit');

	const tagsGroup = groups.find((g) => g.groupKind === 'tags')!;
	const tags = await api.provider.getChildren(tagsGroup);
	assert.ok(tags.length > 100, `Expected >100 tags in eye-share, got ${tags.length}`);

	// Verify reveal works in the actual VS Code TreeView UI
	await api.treeView.reveal(eyeShare, { expand: true, select: true });
	assert.strictEqual(api.treeView.visible, true, 'GitTiller treeView must be visible after focus and reveal');
	const expectedBadgeCount = rootNodes.reduce((sum, n) => sum + n.repo.changeCount, 0);
	assert.strictEqual(api.treeView.badge?.value ?? 0, expectedBadgeCount, 'Activity Bar badge must match total uncommitted changes');
	assert.strictEqual(api.treeView.selection.length, 1, 'Expected eye-share node to be selected in TreeView');
	assert.strictEqual((api.treeView.selection[0] as RepoNode).repo.name, 'eye-share');

	// Verify commit changed files and diff view on workspace root repo (which has full blobs locally)
	const rootRepo = rootNodes.find((n) => n.repo.name === rootRepoName)!;
	const rootGroups = (await api.provider.getChildren(rootRepo)) as GroupNode[];
	const rootCommitsGroup = rootGroups.find((g) => g.groupKind === 'commits')!;
	const rootCommits = await api.provider.getChildren(rootCommitsGroup);
	const latestRootCommit = rootCommits[0] as CommitNode;
	const commitFiles = (await api.provider.getChildren(latestRootCommit)) as ChangedFileNode[];
	assert.ok(commitFiles.length > 0, 'Expected changed files under latest root repo commit');
	assert.strictEqual(commitFiles[0].kind, 'changedFile');
	await vscode.commands.executeCommand('gittiller.openFileDiff', commitFiles[0]);

	// Verify Commit Graph webview opens cleanly for eye-share
	await vscode.commands.executeCommand('gittiller.openCommitGraph', eyeShare);
	const graphPanel = api.graphManager.getOpenPanel(eyeShare.repo.path);
	assert.ok(graphPanel, 'Expected Commit Graph webview panel to be open for eye-share');
	assert.strictEqual(graphPanel.title, 'Git Graph: eye-share');
	graphPanel.dispose();

	// Verify commands work in Extension Host
	await vscode.commands.executeCommand('gittiller.copyCommitHash', firstCommit);
	const clipboardText = await vscode.env.clipboard.readText();
	assert.strictEqual(clipboardText, firstCommit.commit.hash);

	await vscode.commands.executeCommand('gittiller.refresh');

	console.log('[vscode-test] All Extension Host checks passed!');
}
