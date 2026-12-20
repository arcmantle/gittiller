import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { buildGitTillerUri } from './contentProvider';
import {
	commitChanges,
	discardFile,
	fetchRepo,
	pullRepo,
	pushRepo,
	RepoInfo,
	stageAll,
	stageFile,
	unstageAll,
	unstageFile,
	WorkingFileChange,
} from './git';
import type { RepoCache } from './repoCache';

type ChangesViewMessage =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'commit'; repoPath: string; message: string; push: boolean }
	| { type: 'stageFile'; repoPath: string; filePath: string }
	| { type: 'unstageFile'; repoPath: string; filePath: string }
	| { type: 'stageAll'; repoPath: string }
	| { type: 'unstageAll'; repoPath: string }
	| { type: 'discardFile'; repoPath: string; file: WorkingFileChange }
	| { type: 'openDiff'; repoPath: string; file: WorkingFileChange }
	| { type: 'openFile'; repoPath: string; filePath: string }
	| { type: 'push'; repoPath: string }
	| { type: 'pull'; repoPath: string }
	| { type: 'fetch'; repoPath: string }
	| { type: 'openGraph'; repoPath: string; repoName: string }
	| { type: 'switchBranch'; repoPath: string };

export async function openWorkingFileDiff(repoPath: string, file: WorkingFileChange): Promise<void> {
	const fileName = path.basename(file.path);
	const leftPath = file.previousPath ?? file.path;
	if (file.staged) {
		const leftUri = buildGitTillerUri(repoPath, file.status === 'A' ? '' : 'HEAD', leftPath);
		const rightUri = buildGitTillerUri(repoPath, file.status === 'D' ? '' : 'INDEX', file.path);
		await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (Staged)`);
	} else {
		const leftUri = buildGitTillerUri(repoPath, file.status === '?' ? '' : 'INDEX', leftPath);
		const rightUri =
			file.status === 'D'
				? buildGitTillerUri(repoPath, '', file.path)
				: vscode.Uri.file(path.join(repoPath, file.path));
		await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, `${fileName} (Working Tree)`);
	}
}

export class ChangesViewProvider implements vscode.WebviewViewProvider {
	private view: vscode.WebviewView | undefined;
	private repos: RepoInfo[] = [];

	constructor(
		private readonly cache: RepoCache,
		private readonly callbacks: {
			onRepoMutated: (repoPath: string) => Promise<void>;
			onRefreshAll: () => void;
			onOpenGraph: (repoPath: string, repoName: string) => Promise<void>;
			onSwitchBranch: (repoPath: string) => Promise<void>;
		}
	) {}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
		};
		webviewView.webview.html = renderChangesViewHtml(webviewView.webview.cspSource);
		webviewView.webview.onDidReceiveMessage((msg: ChangesViewMessage) => {
			void this.handleMessage(msg);
		});
		webviewView.onDidDispose(() => {
			if (this.view === webviewView) {
				this.view = undefined;
			}
		});
	}

	setRepos(repos: RepoInfo[]): void {
		this.repos = repos;
		void this.postState();
	}

	async focus(repoPath?: string): Promise<void> {
		await vscode.commands.executeCommand('gittiller.changes.focus');
		await this.postState();
		await this.view?.webview.postMessage({ type: 'focusInput', repoPath: repoPath ?? '' });
	}

	private async postState(feedback?: { repoPath: string; kind: 'ok' | 'error'; text: string }): Promise<void> {
		if (!this.view) {
			return;
		}
		const repoPayloads = await Promise.all(
			this.repos.map(async (r) => {
				const changes = await this.cache.getWorkingTreeChanges(r.path);
				return {
					name: r.name,
					path: r.path,
					branch: r.branch,
					isDirty: r.isDirty,
					changeCount: r.changeCount,
					ahead: r.ahead,
					behind: r.behind,
					staged: changes.staged,
					unstaged: changes.unstaged,
				};
			})
		);

		await this.view.webview.postMessage({
			type: 'state',
			repos: repoPayloads,
			feedback,
		});
	}

	private async handleMessage(msg: ChangesViewMessage): Promise<void> {
		switch (msg.type) {
			case 'ready': {
				await this.postState();
				break;
			}
			case 'refresh': {
				this.callbacks.onRefreshAll();
				break;
			}
			case 'openDiff': {
				await openWorkingFileDiff(msg.repoPath, msg.file);
				break;
			}
			case 'openFile': {
				const fileUri = vscode.Uri.file(path.join(msg.repoPath, msg.filePath));
				await vscode.window.showTextDocument(fileUri);
				break;
			}
			case 'openGraph': {
				await this.callbacks.onOpenGraph(msg.repoPath, msg.repoName);
				break;
			}
			case 'switchBranch': {
				await this.callbacks.onSwitchBranch(msg.repoPath);
				break;
			}
			case 'stageFile': {
				try {
					await stageFile(msg.repoPath, msg.filePath);
					await this.callbacks.onRepoMutated(msg.repoPath);
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Stage failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'unstageFile': {
				try {
					await unstageFile(msg.repoPath, msg.filePath);
					await this.callbacks.onRepoMutated(msg.repoPath);
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Unstage failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'stageAll': {
				try {
					await stageAll(msg.repoPath);
					await this.callbacks.onRepoMutated(msg.repoPath);
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Stage all failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'unstageAll': {
				try {
					await unstageAll(msg.repoPath);
					await this.callbacks.onRepoMutated(msg.repoPath);
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Unstage all failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'discardFile': {
				const action = msg.file.status === '?' ? 'Delete File' : 'Discard Changes';
				const detail =
					msg.file.status === '?'
						? `Permanently delete untracked file "${msg.file.path}"?`
						: `Discard uncommitted changes to "${msg.file.path}"?`;
				const choice = await vscode.window.showWarningMessage(detail, { modal: true }, action);
				if (choice !== action) {
					await this.postState();
					return;
				}
				try {
					await discardFile(msg.repoPath, msg.file);
					await this.callbacks.onRepoMutated(msg.repoPath);
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Discard failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'commit': {
				const trimmed = msg.message.trim();
				if (!trimmed) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: 'Enter a commit message first.',
					});
					return;
				}
				try {
					const changes = await this.cache.getWorkingTreeChanges(msg.repoPath);
					if (changes.staged.length === 0) {
						if (changes.unstaged.length === 0) {
							await this.postState({
								repoPath: msg.repoPath,
								kind: 'error',
								text: 'No changes to commit.',
							});
							return;
						}
						await stageAll(msg.repoPath);
					}
					await commitChanges(msg.repoPath, trimmed);
					if (msg.push) {
						await pushRepo(msg.repoPath);
					}
					await this.callbacks.onRepoMutated(msg.repoPath);
					await this.view?.webview.postMessage({ type: 'clearMessage', repoPath: msg.repoPath });
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'ok',
						text: msg.push ? 'Committed and pushed' : 'Committed',
					});
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Commit failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'push': {
				try {
					await pushRepo(msg.repoPath);
					await this.callbacks.onRepoMutated(msg.repoPath);
					await this.postState({ repoPath: msg.repoPath, kind: 'ok', text: 'Push completed' });
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Push failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'pull': {
				try {
					await pullRepo(msg.repoPath);
					await this.callbacks.onRepoMutated(msg.repoPath);
					await this.postState({ repoPath: msg.repoPath, kind: 'ok', text: 'Pull completed' });
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Pull failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'fetch': {
				try {
					await fetchRepo(msg.repoPath);
					await this.callbacks.onRepoMutated(msg.repoPath);
					await this.postState({ repoPath: msg.repoPath, kind: 'ok', text: 'Fetch completed' });
				} catch (error) {
					await this.postState({
						repoPath: msg.repoPath,
						kind: 'error',
						text: `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
		}
	}
}

export function renderChangesViewHtml(cspSource: string): string {
	const nonce = crypto.randomBytes(16).toString('base64');
	const csp = [
		`default-src 'none'`,
		`style-src ${cspSource} 'unsafe-inline'`,
		`script-src 'nonce-${nonce}'`,
	].join('; ');

	return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8" />
<meta http-equiv="Content-Security-Policy" content="${csp}" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<style>
	* { box-sizing: border-box; }
	body {
		margin: 0;
		padding: 0;
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size, 13px);
		color: var(--vscode-foreground);
		background: transparent;
		user-select: none;
	}
	.empty-state {
		padding: 14px 12px;
		color: var(--vscode-descriptionForeground, #888);
		font-size: 12px;
	}
	.repo-section {
		border-bottom: 1px solid var(--vscode-panel-border, rgba(128,128,128,0.2));
	}
	.repo-header {
		display: flex;
		align-items: center;
		gap: 5px;
		height: 26px;
		padding: 0 8px 0 6px;
		cursor: pointer;
		font-weight: 600;
		font-size: 12px;
	}
	.repo-header:hover {
		background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
	}
	.chevron {
		display: inline-block;
		width: 14px;
		text-align: center;
		font-size: 10px;
		color: var(--vscode-descriptionForeground, #888);
		flex-shrink: 0;
		transition: transform 0.1s ease;
	}
	.collapsed > .repo-header .chevron,
	.group-collapsed > .group-header .chevron {
		transform: rotate(-90deg);
	}
	.repo-name {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.repo-branch {
		color: var(--vscode-descriptionForeground, #888);
		font-weight: 400;
		font-size: 11px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 1;
	}
	.repo-actions, .group-actions, .file-actions {
		display: none;
		align-items: center;
		gap: 2px;
		flex-shrink: 0;
	}
	.repo-header:hover .repo-actions,
	.group-header:hover .group-actions,
	.file-row:hover .file-actions {
		display: inline-flex;
	}
	.icon-btn {
		background: transparent;
		color: var(--vscode-icon-foreground, var(--vscode-foreground));
		border: none;
		border-radius: 3px;
		width: 20px;
		height: 20px;
		padding: 0;
		display: inline-flex;
		align-items: center;
		justify-content: center;
		cursor: pointer;
		font-size: 12px;
		line-height: 1;
	}
	.icon-btn:hover {
		background: var(--vscode-toolbar-hoverBackground, rgba(128,128,128,0.25));
	}
	.count-badge {
		background: var(--vscode-badge-background, rgba(128,128,128,0.35));
		color: var(--vscode-badge-foreground, var(--vscode-foreground));
		border-radius: 10px;
		padding: 0 6px;
		font-size: 10px;
		line-height: 16px;
		font-weight: 600;
		flex-shrink: 0;
	}
	.repo-body {
		padding: 4px 10px 8px;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.collapsed > .repo-body {
		display: none;
	}
	.commit-box {
		width: 100%;
		min-height: 54px;
		resize: vertical;
		background: var(--vscode-input-background);
		color: var(--vscode-input-foreground);
		border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
		border-radius: 3px;
		padding: 5px 7px;
		font-family: var(--vscode-editor-font-family, var(--vscode-font-family));
		font-size: 12px;
		line-height: 1.35;
		user-select: text;
	}
	.commit-box:focus {
		outline: 1px solid var(--vscode-focusBorder);
		border-color: var(--vscode-focusBorder);
	}
	.commit-actions {
		display: flex;
		gap: 4px;
	}
	.btn {
		flex: 1;
		border: none;
		border-radius: 3px;
		padding: 4px 8px;
		font-family: inherit;
		font-size: 12px;
		cursor: pointer;
		white-space: nowrap;
		background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
		color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
	}
	.btn:hover:not(:disabled) {
		background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.35));
	}
	.btn.primary {
		background: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
		font-weight: 600;
	}
	.btn.primary:hover:not(:disabled) {
		background: var(--vscode-button-hoverBackground);
	}
	.btn.compact {
		flex: 0 0 auto;
		padding: 4px 8px;
	}
	.btn:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.feedback {
		font-size: 11px;
		padding: 3px 6px;
		border-radius: 3px;
		word-break: break-word;
	}
	.feedback.ok {
		background: rgba(63, 185, 80, 0.16);
		color: #3fb950;
	}
	.feedback.error {
		background: rgba(248, 81, 73, 0.16);
		color: #f85149;
	}
	.group {
		margin: 2px -10px 0;
	}
	.group-header {
		display: flex;
		align-items: center;
		gap: 5px;
		height: 22px;
		padding: 0 8px 0 12px;
		cursor: pointer;
		font-size: 11px;
		font-weight: 600;
		color: var(--vscode-sideBarSectionHeader-foreground, var(--vscode-foreground));
	}
	.group-header:hover {
		background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
	}
	.group-title {
		flex: 1;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.group-list {
		display: flex;
		flex-direction: column;
	}
	.group-collapsed > .group-list {
		display: none;
	}
	.file-row {
		display: flex;
		align-items: center;
		gap: 6px;
		height: 22px;
		padding: 0 8px 0 24px;
		cursor: pointer;
		font-size: 12px;
	}
	.file-row:hover {
		background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
	}
	.file-name {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		flex-shrink: 0;
		max-width: 65%;
	}
	.file-dir {
		color: var(--vscode-descriptionForeground, #888);
		font-size: 11px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		flex: 1;
	}
	.status-letter {
		font-size: 11px;
		font-weight: 700;
		width: 14px;
		text-align: center;
		flex-shrink: 0;
	}
	.status-A { color: var(--vscode-gitDecoration-addedResourceForeground, #73c991); }
	.status-U { color: var(--vscode-gitDecoration-untrackedResourceForeground, #73c991); }
	.status-M { color: var(--vscode-gitDecoration-modifiedResourceForeground, #e2c08d); }
	.status-D { color: var(--vscode-gitDecoration-deletedResourceForeground, #c74e39); }
	.status-R, .status-C { color: var(--vscode-gitDecoration-renamedResourceForeground, #73c991); }
	.show-more-row {
		padding: 4px 12px 4px 24px;
		font-size: 11px;
		color: var(--vscode-textLink-foreground, #3794ff);
		cursor: pointer;
	}
	.show-more-row:hover { text-decoration: underline; }
	.clean-toggle {
		padding: 8px 12px;
		font-size: 11px;
		color: var(--vscode-descriptionForeground, #888);
		cursor: pointer;
	}
	.clean-toggle:hover {
		color: var(--vscode-foreground);
		background: var(--vscode-list-hoverBackground, rgba(128,128,128,0.12));
	}
</style>
</head>
<body>
	<div id="root"><div class="empty-state">Loading repositories...</div></div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const rootEl = document.getElementById('root');
		const FILE_RENDER_CAP = 100;

		const saved = vscode.getState() || {};
		const drafts = saved.drafts && typeof saved.drafts === 'object' ? saved.drafts : {};
		const collapsedRepos = saved.collapsedRepos && typeof saved.collapsedRepos === 'object' ? saved.collapsedRepos : {};
		const collapsedGroups = saved.collapsedGroups && typeof saved.collapsedGroups === 'object' ? saved.collapsedGroups : {};
		let showClean = Boolean(saved.showClean);

		const expandedLists = new Set();
		const feedbackByRepo = new Map();
		let lastRepos = [];

		function persist() {
			vscode.setState({ drafts, collapsedRepos, collapsedGroups, showClean });
		}

		function splitPath(filePath) {
			const idx = filePath.lastIndexOf('/');
			if (idx === -1) {
				return { name: filePath, dir: '' };
			}
			return { name: filePath.slice(idx + 1), dir: filePath.slice(0, idx) };
		}

		function displayStatus(status) {
			return status === '?' ? 'U' : (status || 'M');
		}

		function makeIconBtn(label, title, onClick) {
			const btn = document.createElement('button');
			btn.className = 'icon-btn';
			btn.textContent = label;
			btn.title = title;
			btn.addEventListener('click', (e) => {
				e.stopPropagation();
				onClick();
			});
			return btn;
		}

		function renderFileGroup(repoPath, groupKey, title, files, isStaged) {
			const wrap = document.createElement('div');
			const key = repoPath + '::' + groupKey;
			const isCollapsed = Boolean(collapsedGroups[key]);
			wrap.className = 'group' + (isCollapsed ? ' group-collapsed' : '');

			const header = document.createElement('div');
			header.className = 'group-header';

			const chev = document.createElement('span');
			chev.className = 'chevron';
			chev.textContent = '▾';

			const titleEl = document.createElement('span');
			titleEl.className = 'group-title';
			titleEl.textContent = title;

			const actions = document.createElement('span');
			actions.className = 'group-actions';
			if (isStaged) {
				actions.appendChild(
					makeIconBtn('−', 'Unstage All Changes', () => {
						vscode.postMessage({ type: 'unstageAll', repoPath });
					})
				);
			} else {
				actions.appendChild(
					makeIconBtn('+', 'Stage All Changes', () => {
						vscode.postMessage({ type: 'stageAll', repoPath });
					})
				);
			}

			const count = document.createElement('span');
			count.className = 'count-badge';
			count.textContent = String(files.length);

			header.appendChild(chev);
			header.appendChild(titleEl);
			header.appendChild(actions);
			header.appendChild(count);
			header.addEventListener('click', () => {
				collapsedGroups[key] = !collapsedGroups[key];
				wrap.classList.toggle('group-collapsed', Boolean(collapsedGroups[key]));
				persist();
			});

			const list = document.createElement('div');
			list.className = 'group-list';

			const showAll = expandedLists.has(key);
			const visible = showAll ? files : files.slice(0, FILE_RENDER_CAP);

			for (const file of visible) {
				const row = document.createElement('div');
				row.className = 'file-row';
				row.title = file.previousPath ? file.previousPath + ' → ' + file.path : file.path;

				const { name, dir } = splitPath(file.path);
				const st = displayStatus(file.status);

				const nameEl = document.createElement('span');
				nameEl.className = 'file-name status-' + st;
				nameEl.textContent = name;

				const dirEl = document.createElement('span');
				dirEl.className = 'file-dir';
				dirEl.textContent = dir;

				const rowActions = document.createElement('span');
				rowActions.className = 'file-actions';
				if (file.status !== 'D') {
					rowActions.appendChild(
						makeIconBtn('↗', 'Open File', () => {
							vscode.postMessage({ type: 'openFile', repoPath, filePath: file.path });
						})
					);
				}
				if (isStaged) {
					rowActions.appendChild(
						makeIconBtn('−', 'Unstage Changes', () => {
							vscode.postMessage({ type: 'unstageFile', repoPath, filePath: file.path });
						})
					);
				} else {
					rowActions.appendChild(
						makeIconBtn('↺', 'Discard Changes', () => {
							vscode.postMessage({ type: 'discardFile', repoPath, file });
						})
					);
					rowActions.appendChild(
						makeIconBtn('+', 'Stage Changes', () => {
							vscode.postMessage({ type: 'stageFile', repoPath, filePath: file.path });
						})
					);
				}

				const badge = document.createElement('span');
				badge.className = 'status-letter status-' + st;
				badge.textContent = st;

				row.appendChild(nameEl);
				row.appendChild(dirEl);
				row.appendChild(rowActions);
				row.appendChild(badge);

				row.addEventListener('click', () => {
					vscode.postMessage({ type: 'openDiff', repoPath, file });
				});
				list.appendChild(row);
			}

			if (!showAll && files.length > FILE_RENDER_CAP) {
				const more = document.createElement('div');
				more.className = 'show-more-row';
				more.textContent = 'Show all ' + files.length + ' files...';
				more.addEventListener('click', () => {
					expandedLists.add(key);
					renderAll(lastRepos);
				});
				list.appendChild(more);
			}

			wrap.appendChild(header);
			wrap.appendChild(list);
			return wrap;
		}

		function renderRepoSection(repo) {
			const section = document.createElement('div');
			const hasActivity = repo.staged.length > 0 || repo.unstaged.length > 0 || repo.ahead > 0 || repo.behind > 0;
			const isCollapsed = collapsedRepos[repo.path] !== undefined ? Boolean(collapsedRepos[repo.path]) : !hasActivity;
			section.className = 'repo-section' + (isCollapsed ? ' collapsed' : '');
			section.dataset.repo = repo.path;

			const header = document.createElement('div');
			header.className = 'repo-header';

			const chev = document.createElement('span');
			chev.className = 'chevron';
			chev.textContent = '▾';

			const nameEl = document.createElement('span');
			nameEl.className = 'repo-name';
			nameEl.textContent = repo.name;
			nameEl.title = repo.path;

			const syncParts = [];
			if (repo.ahead > 0) syncParts.push('↑' + repo.ahead);
			if (repo.behind > 0) syncParts.push('↓' + repo.behind);
			const branchEl = document.createElement('span');
			branchEl.className = 'repo-branch';
			branchEl.textContent = syncParts.length > 0 ? repo.branch + ' ' + syncParts.join(' ') : repo.branch;

			const actions = document.createElement('span');
			actions.className = 'repo-actions';
			actions.appendChild(
				makeIconBtn('⇄', 'Switch Branch', () => {
					vscode.postMessage({ type: 'switchBranch', repoPath: repo.path });
				})
			);
			actions.appendChild(
				makeIconBtn('⎇', 'Open Commit Graph', () => {
					vscode.postMessage({ type: 'openGraph', repoPath: repo.path, repoName: repo.name });
				})
			);
			actions.appendChild(
				makeIconBtn('↓', 'Pull', () => {
					vscode.postMessage({ type: 'pull', repoPath: repo.path });
				})
			);
			actions.appendChild(
				makeIconBtn('↑', 'Push', () => {
					vscode.postMessage({ type: 'push', repoPath: repo.path });
				})
			);
			actions.appendChild(
				makeIconBtn('↻', 'Fetch', () => {
					vscode.postMessage({ type: 'fetch', repoPath: repo.path });
				})
			);

			header.appendChild(chev);
			header.appendChild(nameEl);
			header.appendChild(branchEl);
			header.appendChild(actions);

			if (repo.changeCount > 0) {
				const count = document.createElement('span');
				count.className = 'count-badge';
				count.textContent = String(repo.changeCount);
				header.appendChild(count);
			}

			header.addEventListener('click', () => {
				const next = !section.classList.contains('collapsed');
				collapsedRepos[repo.path] = next;
				section.classList.toggle('collapsed', next);
				persist();
			});

			const body = document.createElement('div');
			body.className = 'repo-body';

			const textarea = document.createElement('textarea');
			textarea.className = 'commit-box';
			textarea.dataset.repoInput = repo.path;
			textarea.placeholder = 'Message (⌘↵ to commit on "' + repo.branch + '")';
			textarea.value = drafts[repo.path] || '';
			textarea.addEventListener('input', () => {
				drafts[repo.path] = textarea.value;
				persist();
			});

			const doCommit = (push) => {
				vscode.postMessage({
					type: 'commit',
					repoPath: repo.path,
					message: textarea.value,
					push,
				});
			};

			textarea.addEventListener('keydown', (e) => {
				if ((e.metaKey || e.ctrlKey) && e.key === 'Enter') {
					e.preventDefault();
					doCommit(false);
				}
			});

			const btnRow = document.createElement('div');
			btnRow.className = 'commit-actions';

			const commitBtn = document.createElement('button');
			commitBtn.className = 'btn primary';
			commitBtn.textContent = 'Commit';
			commitBtn.addEventListener('click', () => doCommit(false));

			const commitPushBtn = document.createElement('button');
			commitPushBtn.className = 'btn compact';
			commitPushBtn.textContent = 'Commit & Push';
			commitPushBtn.title = 'Commit and push to remote';
			commitPushBtn.addEventListener('click', () => doCommit(true));

			btnRow.appendChild(commitBtn);
			btnRow.appendChild(commitPushBtn);

			if (repo.ahead > 0) {
				const pushBtn = document.createElement('button');
				pushBtn.className = 'btn compact';
				pushBtn.textContent = 'Push ↑' + repo.ahead;
				pushBtn.title = 'Push ' + repo.ahead + ' unpushed commit(s)';
				pushBtn.addEventListener('click', () => {
					vscode.postMessage({ type: 'push', repoPath: repo.path });
				});
				btnRow.appendChild(pushBtn);
			}

			body.appendChild(textarea);
			body.appendChild(btnRow);

			const fb = feedbackByRepo.get(repo.path);
			if (fb && fb.text) {
				const fbEl = document.createElement('div');
				fbEl.className = 'feedback ' + fb.kind;
				fbEl.textContent = fb.text;
				body.appendChild(fbEl);
			}

			if (repo.staged.length > 0) {
				body.appendChild(renderFileGroup(repo.path, 'staged', 'Staged Changes', repo.staged, true));
			}
			if (repo.unstaged.length > 0) {
				body.appendChild(renderFileGroup(repo.path, 'unstaged', 'Changes', repo.unstaged, false));
			}

			section.appendChild(header);
			section.appendChild(body);
			return section;
		}

		function renderAll(repos) {
			lastRepos = repos;
			const activeEl = document.activeElement;
			const focusedRepo = activeEl && activeEl.dataset ? activeEl.dataset.repoInput : null;
			const selStart = focusedRepo && typeof activeEl.selectionStart === 'number' ? activeEl.selectionStart : null;
			const selEnd = focusedRepo && typeof activeEl.selectionEnd === 'number' ? activeEl.selectionEnd : null;

			rootEl.innerHTML = '';
			if (!repos || repos.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'empty-state';
				empty.textContent = 'No Git repositories found in open workspace folders.';
				rootEl.appendChild(empty);
				return;
			}

			const activeRepos = repos.filter(
				(r) => r.staged.length > 0 || r.unstaged.length > 0 || r.ahead > 0 || r.behind > 0
			);
			const cleanRepos = repos.filter(
				(r) => r.staged.length === 0 && r.unstaged.length === 0 && r.ahead === 0 && r.behind === 0
			);

			const frag = document.createDocumentFragment();
			if (activeRepos.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'empty-state';
				empty.textContent = 'No uncommitted changes.';
				frag.appendChild(empty);
			} else {
				for (const repo of activeRepos) {
					frag.appendChild(renderRepoSection(repo));
				}
			}

			if (cleanRepos.length > 0) {
				const toggle = document.createElement('div');
				toggle.className = 'clean-toggle';
				toggle.textContent =
					(showClean ? '▾ Hide ' : '▸ Show ') +
					cleanRepos.length +
					' clean ' +
					(cleanRepos.length === 1 ? 'repository' : 'repositories');
				toggle.addEventListener('click', () => {
					showClean = !showClean;
					persist();
					renderAll(lastRepos);
				});
				frag.appendChild(toggle);

				if (showClean) {
					for (const repo of cleanRepos) {
						frag.appendChild(renderRepoSection(repo));
					}
				}
			}

			rootEl.appendChild(frag);

			if (focusedRepo) {
				const nextInput = rootEl.querySelector('textarea[data-repo-input="' + CSS.escape(focusedRepo) + '"]');
				if (nextInput) {
					nextInput.focus();
					if (selStart !== null && selEnd !== null) {
						nextInput.setSelectionRange(selStart, selEnd);
					}
				}
			}
		}

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (msg.type === 'state') {
				if (msg.feedback && msg.feedback.repoPath) {
					feedbackByRepo.set(msg.feedback.repoPath, msg.feedback);
					if (msg.feedback.kind === 'ok') {
						const rp = msg.feedback.repoPath;
						setTimeout(() => {
							if (feedbackByRepo.get(rp) === msg.feedback) {
								feedbackByRepo.delete(rp);
								renderAll(lastRepos);
							}
						}, 3500);
					}
				}
				renderAll(msg.repos || []);
			} else if (msg.type === 'clearMessage') {
				delete drafts[msg.repoPath];
				persist();
				const input = rootEl.querySelector('textarea[data-repo-input="' + CSS.escape(msg.repoPath) + '"]');
				if (input) {
					input.value = '';
				}
			} else if (msg.type === 'focusInput') {
				const target = msg.repoPath
					? rootEl.querySelector('textarea[data-repo-input="' + CSS.escape(msg.repoPath) + '"]')
					: rootEl.querySelector('textarea.commit-box');
				if (target) {
					const section = target.closest('.repo-section');
					if (section && section.classList.contains('collapsed')) {
						section.classList.remove('collapsed');
						collapsedRepos[section.dataset.repo] = false;
						persist();
					}
					target.focus();
				}
			}
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
}
