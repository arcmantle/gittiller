import * as crypto from 'node:crypto';
import * as vscode from 'vscode';
import {
	commitChanges,
	fetchRepo,
	pullRepo,
	pushRepo,
	RepoInfo,
	stageAll,
} from './git';
import type { RepoCache } from './repoCache';

type CommitViewMessage =
	| { type: 'ready' }
	| { type: 'selectRepo'; repoPath: string }
	| { type: 'commit'; repoPath: string; message: string; push: boolean }
	| { type: 'stageAll'; repoPath: string }
	| { type: 'push'; repoPath: string }
	| { type: 'pull'; repoPath: string }
	| { type: 'fetch'; repoPath: string };

export class CommitViewProvider implements vscode.WebviewViewProvider {
	private view: vscode.WebviewView | undefined;
	private repos: RepoInfo[] = [];
	private selectedRepoPath: string | undefined;

	constructor(
		private readonly cache: RepoCache,
		private readonly onRepoMutated: (repoPath: string) => Promise<void>
	) {}

	resolveWebviewView(webviewView: vscode.WebviewView): void {
		this.view = webviewView;
		webviewView.webview.options = {
			enableScripts: true,
		};
		webviewView.webview.html = renderCommitViewHtml(webviewView.webview.cspSource);
		webviewView.webview.onDidReceiveMessage((msg: CommitViewMessage) => {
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
		if (!this.selectedRepoPath || !repos.some((r) => r.path === this.selectedRepoPath)) {
			const preferred =
				repos.find((r) => r.isDirty || r.ahead > 0) ?? repos[0];
			this.selectedRepoPath = preferred?.path;
		}
		void this.postState();
	}

	selectRepo(repoPath: string): void {
		if (this.selectedRepoPath === repoPath) {
			return;
		}
		if (this.repos.some((r) => r.path === repoPath)) {
			this.selectedRepoPath = repoPath;
			void this.postState();
		}
	}

	async focus(repoPath?: string): Promise<void> {
		if (repoPath) {
			this.selectedRepoPath = repoPath;
		}
		await vscode.commands.executeCommand('gittiller.commit.focus');
		await this.postState();
		await this.view?.webview.postMessage({ type: 'focusInput' });
	}

	private async postState(feedback?: { kind: 'ok' | 'error'; text: string }): Promise<void> {
		if (!this.view) {
			return;
		}
		const activeRepo = this.repos.find((r) => r.path === this.selectedRepoPath);
		let stagedCount = 0;
		let unstagedCount = 0;
		if (activeRepo) {
			const changes = await this.cache.getWorkingTreeChanges(activeRepo.path);
			stagedCount = changes.staged.length;
			unstagedCount = changes.unstaged.length;
		}
		await this.view.webview.postMessage({
			type: 'state',
			repos: this.repos.map((r) => ({
				name: r.name,
				path: r.path,
				branch: r.branch,
				isDirty: r.isDirty,
				changeCount: r.changeCount,
				ahead: r.ahead,
				behind: r.behind,
			})),
			selectedRepoPath: this.selectedRepoPath ?? '',
			stagedCount,
			unstagedCount,
			feedback,
		});
	}

	private async handleMessage(msg: CommitViewMessage): Promise<void> {
		switch (msg.type) {
			case 'ready': {
				await this.postState();
				break;
			}
			case 'selectRepo': {
				this.selectedRepoPath = msg.repoPath;
				await this.postState();
				break;
			}
			case 'stageAll': {
				if (!msg.repoPath) {
					return;
				}
				try {
					await stageAll(msg.repoPath);
					await this.onRepoMutated(msg.repoPath);
					await this.postState({ kind: 'ok', text: 'Staged all changes' });
				} catch (error) {
					await this.postState({
						kind: 'error',
						text: `Stage failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'commit': {
				const repoPath = msg.repoPath || this.selectedRepoPath;
				const trimmed = msg.message.trim();
				if (!repoPath) {
					return;
				}
				if (!trimmed) {
					await this.postState({ kind: 'error', text: 'Enter a commit message first.' });
					return;
				}
				try {
					const changes = await this.cache.getWorkingTreeChanges(repoPath);
					if (changes.staged.length === 0) {
						if (changes.unstaged.length === 0) {
							await this.postState({ kind: 'error', text: 'No changes to commit.' });
							return;
						}
						await stageAll(repoPath);
					}
					await commitChanges(repoPath, trimmed);
					if (msg.push) {
						await pushRepo(repoPath);
					}
					await this.onRepoMutated(repoPath);
					await this.view?.webview.postMessage({ type: 'clearMessage', repoPath });
					await this.postState({
						kind: 'ok',
						text: msg.push ? 'Committed and pushed' : 'Committed',
					});
				} catch (error) {
					await this.postState({
						kind: 'error',
						text: `Commit failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'push': {
				if (!msg.repoPath) {
					return;
				}
				try {
					await pushRepo(msg.repoPath);
					await this.onRepoMutated(msg.repoPath);
					await this.postState({ kind: 'ok', text: 'Push completed' });
				} catch (error) {
					await this.postState({
						kind: 'error',
						text: `Push failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'pull': {
				if (!msg.repoPath) {
					return;
				}
				try {
					await pullRepo(msg.repoPath);
					await this.onRepoMutated(msg.repoPath);
					await this.postState({ kind: 'ok', text: 'Pull completed' });
				} catch (error) {
					await this.postState({
						kind: 'error',
						text: `Pull failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
			case 'fetch': {
				if (!msg.repoPath) {
					return;
				}
				try {
					await fetchRepo(msg.repoPath);
					await this.onRepoMutated(msg.repoPath);
					await this.postState({ kind: 'ok', text: 'Fetch completed' });
				} catch (error) {
					await this.postState({
						kind: 'error',
						text: `Fetch failed: ${error instanceof Error ? error.message : String(error)}`,
					});
				}
				break;
			}
		}
	}
}

export function renderCommitViewHtml(cspSource: string): string {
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
		padding: 8px 10px 10px;
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size, 13px);
		color: var(--vscode-foreground);
		background: transparent;
		display: flex;
		flex-direction: column;
		gap: 6px;
	}
	.repo-row {
		display: flex;
		align-items: center;
		gap: 6px;
	}
	select {
		width: 100%;
		background: var(--vscode-dropdown-background, var(--vscode-input-background));
		color: var(--vscode-dropdown-foreground, var(--vscode-input-foreground));
		border: 1px solid var(--vscode-dropdown-border, var(--vscode-input-border, rgba(128,128,128,0.3)));
		border-radius: 3px;
		padding: 4px 6px;
		font-family: inherit;
		font-size: 12px;
	}
	.status-line {
		font-size: 11px;
		color: var(--vscode-descriptionForeground, #888);
		display: flex;
		align-items: center;
		justify-content: space-between;
		gap: 6px;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	textarea {
		width: 100%;
		min-height: 76px;
		resize: vertical;
		background: var(--vscode-input-background);
		color: var(--vscode-input-foreground);
		border: 1px solid var(--vscode-input-border, rgba(128,128,128,0.3));
		border-radius: 3px;
		padding: 6px 8px;
		font-family: var(--vscode-editor-font-family, var(--vscode-font-family));
		font-size: 12px;
		line-height: 1.4;
	}
	textarea:focus {
		outline: 1px solid var(--vscode-focusBorder);
		border-color: var(--vscode-focusBorder);
	}
	.btn-row {
		display: flex;
		gap: 6px;
	}
	button {
		flex: 1;
		border: none;
		border-radius: 3px;
		padding: 5px 8px;
		font-family: inherit;
		font-size: 12px;
		cursor: pointer;
		white-space: nowrap;
		background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
		color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
	}
	button:hover:not(:disabled) {
		background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.35));
	}
	button.primary {
		background: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
		font-weight: 600;
	}
	button.primary:hover:not(:disabled) {
		background: var(--vscode-button-hoverBackground);
	}
	button:disabled {
		opacity: 0.45;
		cursor: default;
	}
	.sync-row button {
		padding: 4px 6px;
		font-size: 11px;
	}
	.feedback {
		font-size: 11px;
		padding: 4px 6px;
		border-radius: 3px;
		display: none;
		word-break: break-word;
	}
	.feedback.ok {
		display: block;
		background: rgba(63, 185, 80, 0.16);
		color: #3fb950;
	}
	.feedback.error {
		display: block;
		background: rgba(248, 81, 73, 0.16);
		color: #f85149;
	}
</style>
</head>
<body>
	<div class="repo-row">
		<select id="repoSelect" title="Target repository"></select>
	</div>
	<div class="status-line" id="statusLine">Loading repositories...</div>
	<textarea id="messageInput" placeholder="Message (⌘↵ / Ctrl+Enter to commit)"></textarea>
	<div class="btn-row">
		<button class="primary" id="commitBtn">Commit</button>
		<button id="commitPushBtn" title="Commit and push to remote">Commit &amp; Push</button>
	</div>
	<div class="btn-row sync-row">
		<button id="stageAllBtn" title="Stage all changes">Stage All</button>
		<button id="pushBtn" title="Push commits to remote">Push</button>
		<button id="pullBtn" title="Pull from remote">Pull</button>
		<button id="fetchBtn" title="Fetch from remote">Fetch</button>
	</div>
	<div class="feedback" id="feedback"></div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const repoSelect = document.getElementById('repoSelect');
		const statusLine = document.getElementById('statusLine');
		const messageInput = document.getElementById('messageInput');
		const commitBtn = document.getElementById('commitBtn');
		const commitPushBtn = document.getElementById('commitPushBtn');
		const stageAllBtn = document.getElementById('stageAllBtn');
		const pushBtn = document.getElementById('pushBtn');
		const pullBtn = document.getElementById('pullBtn');
		const fetchBtn = document.getElementById('fetchBtn');
		const feedbackEl = document.getElementById('feedback');

		const saved = vscode.getState() || {};
		const drafts = saved.drafts && typeof saved.drafts === 'object' ? saved.drafts : {};
		let selectedRepoPath = '';
		let busy = false;
		let feedbackTimer = null;

		function saveDrafts() {
			vscode.setState({ drafts });
		}

		function setBusy(nextBusy) {
			busy = nextBusy;
			const disabled = busy || !selectedRepoPath;
			commitBtn.disabled = disabled;
			commitPushBtn.disabled = disabled;
			stageAllBtn.disabled = disabled;
			pushBtn.disabled = disabled;
			pullBtn.disabled = disabled;
			fetchBtn.disabled = disabled;
		}

		function showFeedback(fb) {
			clearTimeout(feedbackTimer);
			if (!fb || !fb.text) {
				feedbackEl.className = 'feedback';
				feedbackEl.textContent = '';
				return;
			}
			feedbackEl.className = 'feedback ' + fb.kind;
			feedbackEl.textContent = fb.text;
			if (fb.kind === 'ok') {
				feedbackTimer = setTimeout(() => {
					feedbackEl.className = 'feedback';
					feedbackEl.textContent = '';
				}, 3500);
			}
		}

		function renderState(data) {
			setBusy(false);
			selectedRepoPath = data.selectedRepoPath || '';
			repoSelect.innerHTML = '';
			if (!data.repos || data.repos.length === 0) {
				const opt = document.createElement('option');
				opt.value = '';
				opt.textContent = 'No repositories found';
				repoSelect.appendChild(opt);
				statusLine.textContent = 'Open a folder with a Git repository';
				setBusy(false);
				return;
			}

			for (const r of data.repos) {
				const opt = document.createElement('option');
				opt.value = r.path;
				const suffix = r.changeCount > 0 ? ' (' + r.changeCount + ')' : '';
				opt.textContent = r.name + ' · ' + r.branch + suffix;
				repoSelect.appendChild(opt);
			}
			repoSelect.value = selectedRepoPath;
			messageInput.value = drafts[selectedRepoPath] || '';

			const active = data.repos.find((r) => r.path === selectedRepoPath);
			const parts = [
				data.stagedCount + ' staged',
				data.unstagedCount + ' unstaged',
			];
			if (active && active.ahead > 0) {
				parts.push('↑' + active.ahead);
			}
			if (active && active.behind > 0) {
				parts.push('↓' + active.behind);
			}
			statusLine.textContent = parts.join(' · ');

			pushBtn.textContent = active && active.ahead > 0 ? 'Push ↑' + active.ahead : 'Push';
			pullBtn.textContent = active && active.behind > 0 ? 'Pull ↓' + active.behind : 'Pull';

			if (data.feedback) {
				showFeedback(data.feedback);
			}
		}

		function doCommit(push) {
			if (busy || !selectedRepoPath) {
				return;
			}
			setBusy(true);
			vscode.postMessage({
				type: 'commit',
				repoPath: selectedRepoPath,
				message: messageInput.value,
				push,
			});
		}

		repoSelect.addEventListener('change', () => {
			selectedRepoPath = repoSelect.value;
			messageInput.value = drafts[selectedRepoPath] || '';
			vscode.postMessage({ type: 'selectRepo', repoPath: selectedRepoPath });
		});

		messageInput.addEventListener('input', () => {
			if (selectedRepoPath) {
				drafts[selectedRepoPath] = messageInput.value;
				saveDrafts();
			}
		});

		messageInput.addEventListener('keydown', (event) => {
			if ((event.metaKey || event.ctrlKey) && event.key === 'Enter') {
				event.preventDefault();
				doCommit(false);
			}
		});

		commitBtn.addEventListener('click', () => doCommit(false));
		commitPushBtn.addEventListener('click', () => doCommit(true));
		stageAllBtn.addEventListener('click', () => {
			if (!busy && selectedRepoPath) {
				setBusy(true);
				vscode.postMessage({ type: 'stageAll', repoPath: selectedRepoPath });
			}
		});
		pushBtn.addEventListener('click', () => {
			if (!busy && selectedRepoPath) {
				setBusy(true);
				vscode.postMessage({ type: 'push', repoPath: selectedRepoPath });
			}
		});
		pullBtn.addEventListener('click', () => {
			if (!busy && selectedRepoPath) {
				setBusy(true);
				vscode.postMessage({ type: 'pull', repoPath: selectedRepoPath });
			}
		});
		fetchBtn.addEventListener('click', () => {
			if (!busy && selectedRepoPath) {
				setBusy(true);
				vscode.postMessage({ type: 'fetch', repoPath: selectedRepoPath });
			}
		});

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (msg.type === 'state') {
				renderState(msg);
			} else if (msg.type === 'clearMessage') {
				delete drafts[msg.repoPath];
				saveDrafts();
				if (msg.repoPath === selectedRepoPath) {
					messageInput.value = '';
				}
			} else if (msg.type === 'focusInput') {
				messageInput.focus();
			}
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
}
