import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { computeGraphLayout, GraphLayout } from './commitGraph';
import { buildGitTillerUri } from './contentProvider';
import {
	ChangedFileInfo,
	checkoutRef,
	createBranch,
	getGraphCommits,
} from './git';
import type { RepoCache } from './repoCache';

const PAGE_SIZE = 150;

type WebviewMessage =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'filter'; ref: string; search: string; author: string; since: string; sha: string }
	| { type: 'loadMore' }
	| { type: 'selectCommit'; hash: string }
	| { type: 'copyHash'; hash: string }
	| { type: 'createBranchFromCommit'; hash: string; shortHash: string }
	| { type: 'checkoutCommit'; hash: string; shortHash: string }
	| { type: 'openDiff'; hash: string; shortHash: string; file: ChangedFileInfo };

interface PanelState {
	panel: vscode.WebviewPanel;
	repoPath: string;
	repoName: string;
	ref: string;
	search: string;
	author: string;
	since: string;
	sha: string;
	limit: number;
}

export class CommitGraphManager implements vscode.Disposable {
	private readonly panels = new Map<string, PanelState>();

	constructor(
		private readonly cache: RepoCache,
		private readonly onRepoMutated?: (repoPath: string) => Promise<void>
	) {}

	async open(repoPath: string, repoName?: string): Promise<vscode.WebviewPanel> {
		const existing = this.panels.get(repoPath);
		if (existing) {
			existing.panel.reveal(vscode.ViewColumn.Active);
			return existing.panel;
		}

		const name = repoName || path.basename(repoPath);
		const panel = vscode.window.createWebviewPanel(
			'gittiller.commitGraph',
			`Git Graph: ${name}`,
			vscode.ViewColumn.Active,
			{
				enableScripts: true,
				retainContextWhenHidden: true,
			}
		);

		const state: PanelState = {
			panel,
			repoPath,
			repoName: name,
			ref: '',
			search: '',
			author: '',
			since: '',
			sha: '',
			limit: PAGE_SIZE,
		};
		this.panels.set(repoPath, state);

		panel.onDidDispose(() => {
			this.panels.delete(repoPath);
		});

		panel.webview.onDidReceiveMessage((msg: WebviewMessage) => {
			void this.handleMessage(state, msg);
		});

		panel.webview.html = renderGraphHtml(panel.webview.cspSource, name);
		return panel;
	}

	async refreshRepo(repoPath: string): Promise<void> {
		const state = this.panels.get(repoPath);
		if (!state) {
			return;
		}
		await this.sendGraphData(state);
	}

	getOpenPanel(repoPath: string): vscode.WebviewPanel | undefined {
		return this.panels.get(repoPath)?.panel;
	}

	dispose(): void {
		for (const state of this.panels.values()) {
			state.panel.dispose();
		}
		this.panels.clear();
	}

	private async handleMessage(state: PanelState, msg: WebviewMessage): Promise<void> {
		switch (msg.type) {
			case 'ready':
			case 'refresh': {
				if (msg.type === 'refresh') {
					this.cache.invalidateRepo(state.repoPath);
				}
				await this.sendGraphData(state);
				break;
			}
			case 'filter': {
				state.ref = msg.ref;
				state.search = msg.search;
				state.author = msg.author;
				state.since = msg.since;
				state.sha = msg.sha;
				state.limit = PAGE_SIZE;
				await this.sendGraphData(state);
				break;
			}
			case 'loadMore': {
				state.limit += PAGE_SIZE;
				await this.sendGraphData(state);
				break;
			}
			case 'selectCommit': {
				const files = await this.cache.getCommitFiles(state.repoPath, msg.hash);
				await state.panel.webview.postMessage({
					type: 'commitFiles',
					hash: msg.hash,
					files,
				});
				break;
			}
			case 'copyHash': {
				await vscode.env.clipboard.writeText(msg.hash);
				vscode.window.setStatusBarMessage(`Copied ${msg.hash.slice(0, 8)}`, 2000);
				break;
			}
			case 'createBranchFromCommit': {
				const name = await vscode.window.showInputBox({
					prompt: `New branch name at ${msg.shortHash}`,
					placeHolder: 'feature/my-branch',
				});
				if (!name || !name.trim()) {
					return;
				}
				try {
					await createBranch(state.repoPath, name.trim(), msg.hash);
					if (this.onRepoMutated) {
						await this.onRepoMutated(state.repoPath);
					} else {
						this.cache.invalidateRepo(state.repoPath);
					}
					await this.sendGraphData(state);
				} catch (error) {
					vscode.window.showErrorMessage(
						`Create branch failed: ${error instanceof Error ? error.message : String(error)}`
					);
				}
				break;
			}
			case 'checkoutCommit': {
				const choice = await vscode.window.showWarningMessage(
					`Checkout commit ${msg.shortHash} (detached HEAD)?`,
					{ modal: true },
					'Checkout'
				);
				if (choice !== 'Checkout') {
					return;
				}
				try {
					await checkoutRef(state.repoPath, msg.hash);
					if (this.onRepoMutated) {
						await this.onRepoMutated(state.repoPath);
					} else {
						this.cache.invalidateRepo(state.repoPath);
					}
					await this.sendGraphData(state);
				} catch (error) {
					vscode.window.showErrorMessage(
						`Checkout failed: ${error instanceof Error ? error.message : String(error)}`
					);
				}
				break;
			}
			case 'openDiff': {
				const leftPath = msg.file.previousPath ?? msg.file.path;
				const baseRef = msg.file.status === 'A' ? '' : `${msg.hash}^`;
				const targetRef = msg.file.status === 'D' ? '' : msg.hash;
				const leftUri = buildGitTillerUri(state.repoPath, baseRef, leftPath);
				const rightUri = buildGitTillerUri(state.repoPath, targetRef, msg.file.path);
				const title = `${path.basename(msg.file.path)} (${msg.shortHash})`;
				await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
				break;
			}
		}
	}

	private async sendGraphData(state: PanelState): Promise<void> {
		const [commitsRaw, branches, unpushedSet] = await Promise.all([
			getGraphCommits(state.repoPath, {
				limit: state.limit + 1,
				ref: state.ref || undefined,
				search: state.search || undefined,
				author: state.author || undefined,
				since: state.since || undefined,
				sha: state.sha || undefined,
			}),
			this.cache.getBranches(state.repoPath),
			this.cache.getUnpushedCommits(state.repoPath, state.ref || undefined),
		]);

		const hasMore = commitsRaw.length > state.limit;
		const commits = hasMore ? commitsRaw.slice(0, state.limit) : commitsRaw;
		const layout: GraphLayout = computeGraphLayout(commits);

		await state.panel.webview.postMessage({
			type: 'graphData',
			repoName: state.repoName,
			ref: state.ref,
			search: state.search,
			author: state.author,
			since: state.since,
			sha: state.sha,
			hasMore,
			unpushedHashes: Array.from(unpushedSet),
			branches: branches.map((b) => ({
				name: b.name,
				isCurrent: b.isCurrent,
				isRemote: b.isRemote,
			})),
			layout,
		});
	}
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, '&amp;')
		.replace(/</g, '&lt;')
		.replace(/>/g, '&gt;')
		.replace(/"/g, '&quot;');
}

export function renderGraphHtml(cspSource: string, repoName: string): string {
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
<title>Git Graph: ${escapeHtml(repoName)}</title>
<style>
	:root {
		--row-height: 28px;
		--lane-width: 16px;
		--col-graph: 64px;
		--col-author: 160px;
		--col-date: 120px;
		--col-sha: 84px;
		--details-height: 240px;
		--details-split: 44%;
		--border: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
		--sash-hover: var(--vscode-sash-hoverBorder, #007fd4);
		--muted: var(--vscode-descriptionForeground, #888);
		--hover-bg: var(--vscode-list-hoverBackground, rgba(128, 128, 128, 0.12));
		--selected-bg: var(--vscode-list-activeSelectionBackground, rgba(0, 122, 204, 0.28));
		--selected-fg: var(--vscode-list-activeSelectionForeground, inherit);
	}
	* { box-sizing: border-box; }
	body {
		margin: 0;
		padding: 0;
		height: 100vh;
		display: flex;
		flex-direction: column;
		font-family: var(--vscode-font-family);
		font-size: var(--vscode-font-size, 13px);
		color: var(--vscode-foreground);
		background: var(--vscode-editor-background);
		overflow: hidden;
	}
	body.resizing-col { cursor: col-resize; user-select: none; }
	body.resizing-row { cursor: row-resize; user-select: none; }
	.toolbar {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 8px 12px;
		border-bottom: 1px solid var(--border);
		background: var(--vscode-sideBar-background, var(--vscode-editor-background));
		flex-shrink: 0;
	}
	.repo-title {
		font-weight: 600;
		margin-right: 4px;
		white-space: nowrap;
	}
	select, input[type="search"] {
		background: var(--vscode-input-background);
		color: var(--vscode-input-foreground);
		border: 1px solid var(--vscode-input-border, var(--border));
		border-radius: 3px;
		padding: 3px 6px;
		font-size: inherit;
		font-family: inherit;
		min-width: 0;
	}
	.toolbar select { max-width: 260px; padding: 4px 8px; }
	button {
		background: var(--vscode-button-secondaryBackground, rgba(128,128,128,0.2));
		color: var(--vscode-button-secondaryForeground, var(--vscode-foreground));
		border: none;
		border-radius: 3px;
		padding: 4px 10px;
		font-size: inherit;
		font-family: inherit;
		cursor: pointer;
	}
	button:hover {
		background: var(--vscode-button-secondaryHoverBackground, rgba(128,128,128,0.35));
	}
	button.primary {
		background: var(--vscode-button-background);
		color: var(--vscode-button-foreground);
	}
	button.primary:hover {
		background: var(--vscode-button-hoverBackground);
	}
	.count {
		margin-left: auto;
		color: var(--muted);
		font-size: 12px;
		white-space: nowrap;
	}
	.main {
		flex: 1;
		display: flex;
		flex-direction: column;
		min-height: 0;
	}
	.table-wrap {
		flex: 1;
		overflow: auto;
		min-height: 80px;
	}
	.header-row, .filter-row, .commit-row {
		display: grid;
		grid-template-columns: var(--col-graph) minmax(160px, 1fr) var(--col-author) var(--col-date) var(--col-sha);
		align-items: center;
		padding: 0 12px;
	}
	.sticky-head {
		position: sticky;
		top: 0;
		z-index: 3;
		background: var(--vscode-editor-background);
	}
	.header-row {
		height: 26px;
		font-size: 11px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--muted);
		border-bottom: 1px solid var(--border);
	}
	.header-cell {
		position: relative;
		height: 100%;
		display: flex;
		align-items: center;
		padding-right: 8px;
		overflow: hidden;
		white-space: nowrap;
		text-overflow: ellipsis;
		user-select: none;
	}
	.header-cell.align-right {
		justify-content: flex-end;
		padding-right: 0;
	}
	.col-resizer {
		position: absolute;
		top: 0;
		right: 0;
		width: 6px;
		height: 100%;
		cursor: col-resize;
		z-index: 4;
	}
	.col-resizer::after {
		content: '';
		position: absolute;
		top: 4px;
		bottom: 4px;
		right: 2px;
		width: 1px;
		background: var(--border);
		transition: background 0.1s ease, width 0.1s ease;
	}
	.col-resizer:hover::after,
	.col-resizer.active::after {
		width: 2px;
		background: var(--sash-hover);
	}
	.filter-row {
		height: 30px;
		gap: 0;
		border-bottom: 1px solid var(--border);
		background: var(--vscode-sideBar-background, var(--vscode-editor-background));
	}
	.filter-cell {
		display: flex;
		align-items: center;
		padding-right: 6px;
		min-width: 0;
	}
	.filter-cell:last-child { padding-right: 0; }
	.filter-cell input,
	.filter-cell select {
		width: 100%;
		height: 22px;
		font-size: 12px;
		padding: 1px 5px;
	}
	.filter-cell input.active-filter,
	.filter-cell select.active-filter {
		border-color: var(--sash-hover);
	}
	.clear-filters-btn {
		display: none;
		padding: 2px 6px;
		font-size: 11px;
		height: 22px;
		white-space: nowrap;
	}
	.clear-filters-btn.visible { display: inline-block; }
	.commit-row {
		height: var(--row-height);
		cursor: pointer;
		border-bottom: 1px solid rgba(128, 128, 128, 0.07);
	}
	.commit-row:hover { background: var(--hover-bg); }
	.commit-row.selected {
		background: var(--selected-bg);
		color: var(--selected-fg);
	}
	.graph-cell {
		height: var(--row-height);
		overflow: hidden;
		display: flex;
		align-items: center;
	}
	.subject-cell {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		padding-right: 10px;
	}
	.subject-text {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.refs {
		display: inline-flex;
		align-items: center;
		gap: 4px;
		flex-shrink: 0;
	}
	.pill {
		font-size: 11px;
		line-height: 16px;
		padding: 0 6px;
		border-radius: 10px;
		font-weight: 600;
		white-space: nowrap;
		max-width: 180px;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.pill-head {
		background: #2ea043;
		color: #ffffff;
	}
	.pill-local {
		background: rgba(63, 185, 80, 0.18);
		color: #3fb950;
		border: 1px solid rgba(63, 185, 80, 0.45);
	}
	.pill-remote {
		background: rgba(56, 139, 253, 0.18);
		color: #58a6ff;
		border: 1px solid rgba(56, 139, 253, 0.45);
	}
	.pill-tag {
		background: rgba(210, 153, 34, 0.2);
		color: #e3b341;
		border: 1px solid rgba(210, 153, 34, 0.5);
	}
	.pill-unpushed {
		background: rgba(249, 115, 22, 0.2);
		color: #fb923c;
		border: 1px solid rgba(249, 115, 22, 0.55);
	}
	.author-cell, .date-cell {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
		color: var(--muted);
		padding-right: 8px;
	}
	.commit-row.selected .author-cell,
	.commit-row.selected .date-cell,
	.commit-row.selected .sha-cell {
		color: var(--selected-fg);
	}
	.sha-cell {
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 12px;
		color: var(--muted);
		text-align: right;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.load-more-wrap {
		padding: 12px;
		text-align: center;
	}
	.details-resizer {
		height: 5px;
		cursor: row-resize;
		background: transparent;
		border-top: 1px solid var(--border);
		flex-shrink: 0;
		display: none;
		position: relative;
	}
	.details-resizer.open { display: block; }
	.details-resizer:hover,
	.details-resizer.active {
		background: var(--sash-hover);
		border-top-color: var(--sash-hover);
	}
	.details {
		height: var(--details-height);
		min-height: 110px;
		background: var(--vscode-sideBar-background, var(--vscode-editor-background));
		display: none;
		flex-direction: column;
		flex-shrink: 0;
	}
	.details.open { display: flex; }
	.details-header {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 6px 12px;
		border-bottom: 1px solid var(--border);
	}
	.details-title {
		font-weight: 600;
		flex: 1;
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.details-body {
		flex: 1;
		display: flex;
		min-height: 0;
		overflow: hidden;
	}
	.meta-pane {
		width: var(--details-split);
		min-width: 140px;
		padding: 10px 12px;
		overflow: auto;
		flex-shrink: 0;
	}
	.details-v-resizer {
		width: 5px;
		cursor: col-resize;
		border-left: 1px solid var(--border);
		flex-shrink: 0;
	}
	.details-v-resizer:hover,
	.details-v-resizer.active {
		background: var(--sash-hover);
		border-left-color: var(--sash-hover);
	}
	.files-pane {
		flex: 1;
		min-width: 160px;
		padding: 10px 12px;
		overflow: auto;
	}
	.meta-row {
		margin-bottom: 4px;
		color: var(--muted);
		font-size: 12px;
	}
	.meta-row strong { color: var(--vscode-foreground); }
	.commit-body {
		margin-top: 8px;
		white-space: pre-wrap;
		font-family: var(--vscode-editor-font-family, monospace);
		font-size: 12px;
		line-height: 1.45;
	}
	.file-item {
		display: flex;
		align-items: center;
		gap: 8px;
		padding: 4px 6px;
		border-radius: 3px;
		cursor: pointer;
	}
	.file-item:hover { background: var(--hover-bg); }
	.status-badge {
		display: inline-flex;
		align-items: center;
		justify-content: center;
		width: 18px;
		height: 18px;
		border-radius: 3px;
		font-size: 11px;
		font-weight: 700;
		flex-shrink: 0;
	}
	.status-A { background: rgba(63, 185, 80, 0.2); color: #3fb950; }
	.status-M { background: rgba(210, 153, 34, 0.2); color: #e3b341; }
	.status-D { background: rgba(248, 81, 73, 0.2); color: #f85149; }
	.status-R, .status-C { background: rgba(56, 139, 253, 0.2); color: #58a6ff; }
	.file-path {
		white-space: nowrap;
		overflow: hidden;
		text-overflow: ellipsis;
	}
	.empty {
		padding: 24px;
		text-align: center;
		color: var(--muted);
	}
</style>
</head>
<body>
	<div class="toolbar">
		<span class="repo-title" id="repoTitle">${escapeHtml(repoName)}</span>
		<select id="branchSelect" title="Filter by branch">
			<option value="">All Branches</option>
		</select>
		<button id="refreshBtn">Refresh</button>
		<button class="clear-filters-btn" id="clearFiltersBtn" title="Clear all column filters">Clear Filters</button>
		<span class="count" id="commitCount">Loading...</span>
	</div>
	<div class="main" id="mainContainer">
		<div class="table-wrap" id="tableWrap">
			<div class="sticky-head">
				<div class="header-row">
					<div class="header-cell">
						Graph
						<div class="col-resizer" data-resize="graph" title="Drag to resize Graph column (double-click to auto-fit)"></div>
					</div>
					<div class="header-cell">
						Commit
						<div class="col-resizer" data-resize="commit-author" title="Drag to resize Commit / Author columns"></div>
					</div>
					<div class="header-cell">
						Author
						<div class="col-resizer" data-resize="author-date" title="Drag to resize Author / Date columns"></div>
					</div>
					<div class="header-cell">
						Date
						<div class="col-resizer" data-resize="date-sha" title="Drag to resize Date / SHA columns"></div>
					</div>
					<div class="header-cell align-right">SHA</div>
				</div>
				<div class="filter-row">
					<div class="filter-cell"></div>
					<div class="filter-cell">
						<input type="search" id="filterCommit" placeholder="Filter commit message..." />
					</div>
					<div class="filter-cell">
						<input type="search" id="filterAuthor" placeholder="Filter author..." />
					</div>
					<div class="filter-cell">
						<select id="filterDate" title="Filter by date">
							<option value="">Any date</option>
							<option value="1 day ago">Last 24h</option>
							<option value="7 days ago">Last 7d</option>
							<option value="30 days ago">Last 30d</option>
							<option value="90 days ago">Last 90d</option>
							<option value="1 year ago">Last year</option>
						</select>
					</div>
					<div class="filter-cell">
						<input type="search" id="filterSha" placeholder="SHA..." />
					</div>
				</div>
			</div>
			<div id="rows"></div>
			<div class="load-more-wrap" id="loadMoreWrap" style="display:none">
				<button id="loadMoreBtn">Load More Commits</button>
			</div>
		</div>
		<div class="details-resizer" id="detailsResizer" title="Drag to resize details panel"></div>
		<div class="details" id="details">
			<div class="details-header">
				<span class="details-title" id="detailsTitle"></span>
				<button id="createBranchBtn" title="Create branch from this commit">Create Branch...</button>
				<button id="checkoutCommitBtn" title="Checkout this commit (detached HEAD)">Checkout</button>
				<button id="copyShaBtn">Copy SHA</button>
				<button id="closeDetailsBtn" title="Close (Esc)">×</button>
			</div>
			<div class="details-body" id="detailsBody">
				<div class="meta-pane" id="metaPane"></div>
				<div class="details-v-resizer" id="detailsVResizer" title="Drag to resize details split"></div>
				<div class="files-pane" id="filesPane"></div>
			</div>
		</div>
	</div>
	<script nonce="${nonce}">
		const vscode = acquireVsCodeApi();
		const COLORS = [
			'#4fc1ff',
			'#73c991',
			'#e5c07b',
			'#c678dd',
			'#f47067',
			'#56b6c2',
			'#ff9e64',
			'#a9dc76'
		];
		const ROW_H = 28;
		const LANE_W = 16;
		const PAD_X = 10;

		const mainContainer = document.getElementById('mainContainer');
		const branchSelect = document.getElementById('branchSelect');
		const filterCommit = document.getElementById('filterCommit');
		const filterAuthor = document.getElementById('filterAuthor');
		const filterDate = document.getElementById('filterDate');
		const filterSha = document.getElementById('filterSha');
		const clearFiltersBtn = document.getElementById('clearFiltersBtn');
		const refreshBtn = document.getElementById('refreshBtn');
		const commitCount = document.getElementById('commitCount');
		const rowsEl = document.getElementById('rows');
		const loadMoreWrap = document.getElementById('loadMoreWrap');
		const loadMoreBtn = document.getElementById('loadMoreBtn');
		const detailsResizer = document.getElementById('detailsResizer');
		const detailsEl = document.getElementById('details');
		const detailsBody = document.getElementById('detailsBody');
		const detailsVResizer = document.getElementById('detailsVResizer');
		const detailsTitle = document.getElementById('detailsTitle');
		const mreateBranchBtn = document.getElementById('createBranchBtn');
		const checkoutCommitBtn = document.getElementById('checkoutCommitBtn');
		const cetaPane = document.getElementById('metaPane');
		const filesPane = document.getElementById('filesPane');
		const copyShaBtn = document.getElementById('copyShaBtn');
		const closeDetailsBtn = document.getElementById('closeDetailsBtn');

		const savedState = vscode.getState() || {};
		const layoutState = {
			colGraph: typeof savedState.colGraph === 'number' ? savedState.colGraph : null,
			colAuthor: typeof savedState.colAuthor === 'number' ? savedState.colAuthor : 160,
			colDate: typeof savedState.colDate === 'number' ? savedState.colDate : 120,
			colSha: typeof savedState.colSha === 'number' ? savedState.colSha : 84,
			detailsHeight: typeof savedState.detailsHeight === 'number' ? savedState.detailsHeight : 240,
			detailsSplit: typeof savedState.detailsSplit === 'number' ? savedState.detailsSplit : 44,
		};

		let autoGraphWidth = 64;
		let currentRows = [];
		let selectedCommit = null;
		let filterTimer = null;

		function persistLayout() {
			vscode.setState({ ...layoutState });
		}

		function applyLayoutVars() {
			const root = document.documentElement;
			root.style.setProperty('--col-graph', (layoutState.colGraph ?? autoGraphWidth) + 'px');
			root.style.setProperty('--col-author', layoutState.colAuthor + 'px');
			root.style.setProperty('--col-date', layoutState.colDate + 'px');
			root.style.setProperty('--col-sha', layoutState.colSha + 'px');
			root.style.setProperty('--details-height', layoutState.detailsHeight + 'px');
			root.style.setProperty('--details-split', layoutState.detailsSplit + '%');
		}
		applyLayoutVars();

		function clamp(val, min, max) {
			return Math.max(min, Math.min(max, val));
		}

		// Column resize handles
		for (const handle of document.querySelectorAll('.col-resizer')) {
			const kind = handle.dataset.resize;
			if (kind === 'graph') {
				handle.addEventListener('dblclick', () => {
					layoutState.colGraph = null;
					applyLayoutVars();
					persistLayout();
				});
			}
			handle.addEventListener('mousedown', (event) => {
				event.preventDefault();
				const startX = event.clientX;
				const startGraph = layoutState.colGraph ?? autoGraphWidth;
				const startAuthor = layoutState.colAuthor;
				const startDate = layoutState.colDate;
				const startSha = layoutState.colSha;

				handle.classList.add('active');
				document.body.classList.add('resizing-col');

				const onMove = (e) => {
					const dx = e.clientX - startX;
					if (kind === 'graph') {
						layoutState.colGraph = clamp(startGraph + dx, 44, 420);
					} else if (kind === 'commit-author') {
						layoutState.colAuthor = clamp(startAuthor - dx, 70, 420);
					} else if (kind === 'author-date') {
						const minAuthor = 70;
						const minDate = 70;
						const maxDx = startDate - minDate;
						const minDx = minAuthor - startAuthor;
						const applied = clamp(dx, minDx, maxDx);
						layoutState.colAuthor = startAuthor + applied;
						layoutState.colDate = startDate - applied;
					} else if (kind === 'date-sha') {
						const minDate = 70;
						const minSha = 60;
						const maxDx = startSha - minSha;
						const minDx = minDate - startDate;
						const applied = clamp(dx, minDx, maxDx);
						layoutState.colDate = startDate + applied;
						layoutState.colSha = startSha - applied;
					}
					applyLayoutVars();
				};

				const onUp = () => {
					handle.classList.remove('active');
					document.body.classList.remove('resizing-col');
					window.removeEventListener('mousemove', onMove);
					window.removeEventListener('mouseup', onUp);
					persistLayout();
				};

				window.addEventListener('mousemove', onMove);
				window.addEventListener('mouseup', onUp);
			});
		}

		// Bottom details panel vertical resizer
		detailsResizer.addEventListener('mousedown', (event) => {
			event.preventDefault();
			const startY = event.clientY;
			const startHeight = detailsEl.getBoundingClientRect().height;
			const maxHeight = Math.max(160, mainContainer.getBoundingClientRect().height - 100);

			detailsResizer.classList.add('active');
			document.body.classList.add('resizing-row');

			const onMove = (e) => {
				const dy = startY - e.clientY;
				layoutState.detailsHeight = clamp(Math.round(startHeight + dy), 110, Math.round(maxHeight));
				applyLayoutVars();
			};

			const onUp = () => {
				detailsResizer.classList.remove('active');
				document.body.classList.remove('resizing-row');
				window.removeEventListener('mousemove', onMove);
				window.removeEventListener('mouseup', onUp);
				persistLayout();
			};

			window.addEventListener('mousemove', onMove);
			window.addEventListener('mouseup', onUp);
		});

		// Details horizontal split resizer (meta vs files)
		detailsVResizer.addEventListener('mousedown', (event) => {
			event.preventDefault();
			const rect = detailsBody.getBoundingClientRect();
			if (rect.width <= 0) {
				return;
			}
			detailsVResizer.classList.add('active');
			document.body.classList.add('resizing-col');

			const onMove = (e) => {
				const pct = ((e.clientX - rect.left) / rect.width) * 100;
				layoutState.detailsSplit = clamp(Math.round(pct * 10) / 10, 20, 80);
				applyLayoutVars();
			};

			const onUp = () => {
				detailsVResizer.classList.remove('active');
				document.body.classList.remove('resizing-col');
				window.removeEventListener('mousemove', onMove);
				window.removeEventListener('mouseup', onUp);
				persistLayout();
			};

			window.addEventListener('mousemove', onMove);
			window.addEventListener('mouseup', onUp);
		});

		function colorFor(idx) {
			return COLORS[idx % COLORS.length];
		}

		function laneX(col) {
			return PAD_X + col * LANE_W;
		}

		function svgEdge(x1, y1, x2, y2, color) {
			if (x1 === x2) {
				return '<line x1="' + x1 + '" y1="' + y1 + '" x2="' + x2 + '" y2="' + y2 + '" stroke="' + color + '" stroke-width="2" />';
			}
			const midY = (y1 + y2) / 2;
			const d = 'M ' + x1 + ' ' + y1 + ' C ' + x1 + ' ' + midY + ', ' + x2 + ' ' + midY + ', ' + x2 + ' ' + y2;
			return '<path d="' + d + '" fill="none" stroke="' + color + '" stroke-width="2" />';
		}

		function renderRowSvg(row, svgWidth) {
			const cy = ROW_H / 2;
			let parts = '';
			for (const e of row.topEdges) {
				parts += svgEdge(laneX(e.from), 0, laneX(e.to), cy, colorFor(e.color));
			}
			for (const e of row.bottomEdges) {
				parts += svgEdge(laneX(e.from), cy, laneX(e.to), ROW_H, colorFor(e.color));
			}
			const cx = laneX(row.column);
			const nodeColor = colorFor(row.color);
			if (row.isMerge) {
				parts += '<circle cx="' + cx + '" cy="' + cy + '" r="4.5" fill="var(--vscode-editor-background)" stroke="' + nodeColor + '" stroke-width="2.2" />';
			} else {
				parts += '<circle cx="' + cx + '" cy="' + cy + '" r="4" fill="' + nodeColor + '" />';
			}
			return '<svg width="' + svgWidth + '" height="' + ROW_H + '" viewBox="0 0 ' + svgWidth + ' ' + ROW_H + '">' + parts + '</svg>';
		}

		function renderBranches(branches, selectedRef) {
			branchSelect.innerHTML = '';
			const allOpt = document.createElement('option');
			allOpt.value = '';
			allOpt.textContent = 'All Branches';
			branchSelect.appendChild(allOpt);

			const local = branches.filter((b) => !b.isRemote);
			const remote = branches.filter((b) => b.isRemote);

			if (local.length > 0) {
				const grp = document.createElement('optgroup');
				grp.label = 'Local';
				for (const b of local) {
					const opt = document.createElement('option');
					opt.value = b.name;
					opt.textContent = b.isCurrent ? '✓ ' + b.name : b.name;
					grp.appendChild(opt);
				}
				branchSelect.appendChild(grp);
			}
			if (remote.length > 0) {
				const grp = document.createElement('optgroup');
				grp.label = 'Remotes';
				for (const b of remote) {
					const opt = document.createElement('option');
					opt.value = b.name;
					opt.textContent = b.name;
					grp.appendChild(opt);
				}
				branchSelect.appendChild(grp);
			}
			branchSelect.value = selectedRef || '';
		}

		function renderGraph(data) {
			currentRows = data.layout.rows;
			const cols = Math.max(1, data.layout.maxColumns);
			autoGraphWidth = Math.max(48, PAD_X * 2 + (cols - 1) * LANE_W + 12);
			applyLayoutVars();
			const svgWidth = Math.max(autoGraphWidth, layoutState.colGraph ?? autoGraphWidth);

			renderBranches(data.branches, data.ref);
			updateFilterIndicators();
			commitCount.textContent = currentRows.length + (data.hasMore ? '+' : '') + ' commits';
			loadMoreWrap.style.display = data.hasMore ? 'block' : 'none';

			rowsEl.innerHTML = '';
			if (currentRows.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'empty';
				empty.textContent = 'No commits match the current filter.';
				rowsEl.appendChild(empty);
				return;
			}

			const unpushedSet = new Set(data.unpushedHashes || []);
			const frag = document.createDocumentFragment();
			for (const row of currentRows) {
				const c = row.commit;
				const isUnpushed = unpushedSet.has(c.hash);
				const el = document.createElement('div');
				el.className = 'commit-row' + (selectedCommit && selectedCommit.hash === c.hash ? ' selected' : '');
				el.dataset.hash = c.hash;

				const graphCell = document.createElement('div');
				graphCell.className = 'graph-cell';
				graphCell.innerHTML = renderRowSvg(row, svgWidth);

				const subjectCell = document.createElement('div');
				subjectCell.className = 'subject-cell';

				if ((c.refs && c.refs.length > 0) || isUnpushed) {
					const refsEl = document.createElement('span');
					refsEl.className = 'refs';
					if (isUnpushed) {
						const pill = document.createElement('span');
						pill.className = 'pill pill-unpushed';
						pill.textContent = '↑ unpushed';
						pill.title = 'Commit has not been pushed to upstream';
						refsEl.appendChild(pill);
					}
					for (const ref of c.refs || []) {
						const pill = document.createElement('span');
						pill.className = 'pill pill-' + ref.kind;
						pill.textContent = ref.name;
						pill.title = ref.name;
						refsEl.appendChild(pill);
					}
					subjectCell.appendChild(refsEl);
				}

				const subjectText = document.createElement('span');
				subjectText.className = 'subject-text';
				subjectText.textContent = c.subject || '(no message)';
				subjectText.title = c.subject || '';
				subjectCell.appendChild(subjectText);

				const authorCell = document.createElement('div');
				authorCell.className = 'author-cell';
				authorCell.textContent = c.author;
				authorCell.title = c.authorEmail ? c.author + ' <' + c.authorEmail + '>' : c.author;

				const dateCell = document.createElement('div');
				dateCell.className = 'date-cell';
				dateCell.textContent = c.relativeDate;
				dateCell.title = c.isoDate;

				const shaCell = document.createElement('div');
				shaCell.className = 'sha-cell';
				shaCell.textContent = c.shortHash;
				shaCell.title = c.hash;

				el.appendChild(graphCell);
				el.appendChild(subjectCell);
				el.appendChild(authorCell);
				el.appendChild(dateCell);
				el.appendChild(shaCell);

				el.addEventListener('click', () => selectCommit(c, el));
				frag.appendChild(el);
			}
			rowsEl.appendChild(frag);
		}

		function selectCommit(commit, rowEl) {
			selectedCommit = commit;
			for (const el of rowsEl.querySelectorAll('.commit-row.selected')) {
				el.classList.remove('selected');
			}
			if (rowEl) {
				rowEl.classList.add('selected');
			}
			detailsResizer.classList.add('open');
			detailsEl.classList.add('open');
			detailsTitle.textContent = commit.subject || '(no message)';

			metaPane.innerHTML = '';
			const addMeta = (label, value) => {
				const div = document.createElement('div');
				div.className = 'meta-row';
				const strong = document.createElement('strong');
				strong.textContent = label + ': ';
				div.appendChild(strong);
				div.appendChild(document.createTextNode(value));
				metaPane.appendChild(div);
			};
			addMeta('SHA', commit.hash);
			addMeta('Author', commit.authorEmail ? commit.author + ' <' + commit.authorEmail + '>' : commit.author);
			addMeta('Date', commit.isoDate + ' (' + commit.relativeDate + ')');
			if (commit.parents.length > 0) {
				addMeta('Parents', commit.parents.map((p) => p.slice(0, 8)).join(', '));
			}
			if (commit.body) {
				const bodyEl = document.createElement('div');
				bodyEl.className = 'commit-body';
				bodyEl.textContent = commit.body;
				metaPane.appendChild(bodyEl);
			}

			filesPane.innerHTML = '<div class="meta-row">Loading changed files...</div>';
			vscode.postMessage({ type: 'selectCommit', hash: commit.hash });
		}

		function renderFiles(hash, files) {
			if (!selectedCommit || selectedCommit.hash !== hash) {
				return;
			}
			filesPane.innerHTML = '';
			const heading = document.createElement('div');
			heading.className = 'meta-row';
			heading.innerHTML = '<strong>Changed Files (' + files.length + ')</strong>';
			filesPane.appendChild(heading);

			if (files.length === 0) {
				const empty = document.createElement('div');
				empty.className = 'meta-row';
				empty.textContent = 'No changed files.';
				filesPane.appendChild(empty);
				return;
			}

			for (const file of files) {
				const item = document.createElement('div');
				item.className = 'file-item';
				const badge = document.createElement('span');
				badge.className = 'status-badge status-' + (file.status || 'M');
				badge.textContent = file.status || 'M';
				const pathEl = document.createElement('span');
				pathEl.className = 'file-path';
				pathEl.textContent = file.previousPath ? file.previousPath + ' → ' + file.path : file.path;
				pathEl.title = pathEl.textContent;
				item.appendChild(badge);
				item.appendChild(pathEl);
				item.addEventListener('click', () => {
					vscode.postMessage({
						type: 'openDiff',
						hash: selectedCommit.hash,
						shortHash: selectedCommit.shortHash,
						file,
					});
				});
				filesPane.appendChild(item);
			}
		}

		function updateFilterIndicators() {
			const hasCommit = filterCommit.value.trim().length > 0;
			const hasAuthor = filterAuthor.value.trim().length > 0;
			const hasDate = filterDate.value.length > 0;
			const hasSha = filterSha.value.trim().length > 0;
			filterCommit.classList.toggle('active-filter', hasCommit);
			filterAuthor.classList.toggle('active-filter', hasAuthor);
			filterDate.classList.toggle('active-filter', hasDate);
			filterSha.classList.toggle('active-filter', hasSha);
			clearFiltersBtn.classList.toggle(
				'visible',
				hasCommit || hasAuthor || hasDate || hasSha || branchSelect.value.length > 0
			);
		}

		function applyFilter() {
			updateFilterIndicators();
			vscode.postMessage({
				type: 'filter',
				ref: branchSelect.value,
				search: filterCommit.value,
				author: filterAuthor.value,
				since: filterDate.value,
				sha: filterSha.value,
			});
		}

		function scheduleFilter() {
			updateFilterIndicators();
			clearTimeout(filterTimer);
			filterTimer = setTimeout(applyFilter, 250);
		}

		function closeDetails() {
			detailsResizer.classList.remove('open');
			detailsEl.classList.remove('open');
			selectedCommit = null;
			for (const el of rowsEl.querySelectorAll('.commit-row.selected')) {
				el.classList.remove('selected');
			}
		}

		branchSelect.addEventListener('change', applyFilter);
		filterDate.addEventListener('change', applyFilter);
		filterCommit.addEventListener('input', scheduleFilter);
		filterAuthor.addEventListener('input', scheduleFilter);
		filterSha.addEventListener('input', scheduleFilter);
		clearFiltersBtn.addEventListener('click', () => {
			branchSelect.value = '';
			filterCommit.value = '';
			filterAuthor.value = '';
			filterDate.value = '';
			filterSha.value = '';
			applyFilter();
		});
		refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
		loadMoreBtn.addEventListener('click', () => vscode.postMessage({ type: 'loadMore' }));
		copyShaBtn.addEventListener('click', () => {
			if (selectedCommit) {
				vscode.postMessage({ type: 'copyHash', hash: selectedCommit.hash });
			}
		});
		createBranchBtn.addEventListener('click', () => {
			if (selectedCommit) {
				vscode.postMessage({
					type: 'createBranchFromCommit',
					hash: selectedCommit.hash,
					shortHash: selectedCommit.shortHash,
				});
			}
		});
		checkoutCommitBtn.addEventListener('click', () => {
			if (selectedCommit) {
				vscode.postMessage({
					type: 'checkoutCommit',
					hash: selectedCommit.hash,
					shortHash: selectedCommit.shortHash,
				});
			}
		});
		closeDetailsBtn.addEventListener('click', closeDetails);

		window.addEventListener('keydown', (event) => {
			const tag = document.activeElement && document.activeElement.tagName;
			const inInput = tag === 'INPUT' || tag === 'SELECT' || tag === 'TEXTAREA';
			if (event.key === 'Escape') {
				if (inInput) {
					document.activeElement.blur();
				} else if (selectedCommit) {
					closeDetails();
				}
				return;
			}
			if (inInput || currentRows.length === 0) {
				return;
			}
			if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
				event.preventDefault();
				const idx = selectedCommit
					? currentRows.findIndex((r) => r.commit.hash === selectedCommit.hash)
					: -1;
				const nextIdx =
					event.key === 'ArrowDown'
						? idx < currentRows.length - 1
							? idx + 1
							: currentRows.length - 1
						: idx > 0
							? idx - 1
							: 0;
				const nextCommit = currentRows[nextIdx].commit;
				const nextEl = rowsEl.querySelector('[data-hash="' + nextCommit.hash + '"]');
				selectCommit(nextCommit, nextEl);
				if (nextEl) {
					nextEl.scrollIntoView({ block: 'nearest' });
				}
			}
		});

		window.addEventListener('message', (event) => {
			const msg = event.data;
			if (msg.type === 'graphData') {
				renderGraph(msg);
			} else if (msg.type === 'commitFiles') {
				renderFiles(msg.hash, msg.files);
			}
		});

		vscode.postMessage({ type: 'ready' });
	</script>
</body>
</html>`;
}
