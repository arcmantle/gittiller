import * as crypto from 'node:crypto';
import * as path from 'node:path';
import * as vscode from 'vscode';
import { computeGraphLayout, GraphLayout } from './commitGraph';
import { buildGitViewUri } from './contentProvider';
import { ChangedFileInfo, getGraphCommits } from './git';
import type { RepoCache } from './repoCache';

const PAGE_SIZE = 150;

type WebviewMessage =
	| { type: 'ready' }
	| { type: 'refresh' }
	| { type: 'filter'; ref: string; search: string }
	| { type: 'loadMore' }
	| { type: 'selectCommit'; hash: string }
	| { type: 'copyHash'; hash: string }
	| { type: 'openDiff'; hash: string; shortHash: string; file: ChangedFileInfo };

interface PanelState {
	panel: vscode.WebviewPanel;
	repoPath: string;
	repoName: string;
	ref: string;
	search: string;
	limit: number;
}

export class CommitGraphManager implements vscode.Disposable {
	private readonly panels = new Map<string, PanelState>();

	constructor(private readonly cache: RepoCache) {}

	async open(repoPath: string, repoName?: string): Promise<vscode.WebviewPanel> {
		const existing = this.panels.get(repoPath);
		if (existing) {
			existing.panel.reveal(vscode.ViewColumn.Active);
			return existing.panel;
		}

		const name = repoName || path.basename(repoPath);
		const panel = vscode.window.createWebviewPanel(
			'gitview.commitGraph',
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
			limit: PAGE_SIZE,
		};
		this.panels.set(repoPath, state);

		panel.onDidDispose(() => {
			this.panels.delete(repoPath);
		});

		panel.webview.onDidReceiveMessage((msg: WebviewMessage) => {
			void this.handleMessage(state, msg);
		});

		panel.webview.html = renderHtml(panel.webview, name);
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
			case 'openDiff': {
				const leftPath = msg.file.previousPath ?? msg.file.path;
				const baseRef = msg.file.status === 'A' ? '' : `${msg.hash}^`;
				const targetRef = msg.file.status === 'D' ? '' : msg.hash;
				const leftUri = buildGitViewUri(state.repoPath, baseRef, leftPath);
				const rightUri = buildGitViewUri(state.repoPath, targetRef, msg.file.path);
				const title = `${path.basename(msg.file.path)} (${msg.shortHash})`;
				await vscode.commands.executeCommand('vscode.diff', leftUri, rightUri, title);
				break;
			}
		}
	}

	private async sendGraphData(state: PanelState): Promise<void> {
		const [commitsRaw, branches] = await Promise.all([
			getGraphCommits(state.repoPath, {
				limit: state.limit + 1,
				ref: state.ref || undefined,
				search: state.search || undefined,
			}),
			this.cache.getBranches(state.repoPath),
		]);

		const hasMore = commitsRaw.length > state.limit;
		const commits = hasMore ? commitsRaw.slice(0, state.limit) : commitsRaw;
		const layout: GraphLayout = computeGraphLayout(commits);

		await state.panel.webview.postMessage({
			type: 'graphData',
			repoName: state.repoName,
			ref: state.ref,
			search: state.search,
			hasMore,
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

function renderHtml(webview: vscode.Webview, repoName: string): string {
	const nonce = crypto.randomBytes(16).toString('base64');
	const csp = [
		`default-src 'none'`,
		`style-src ${webview.cspSource} 'unsafe-inline'`,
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
		--border: var(--vscode-panel-border, rgba(128, 128, 128, 0.25));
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
		padding: 4px 8px;
		font-size: inherit;
		font-family: inherit;
	}
	select { max-width: 240px; }
	input[type="search"] { flex: 1; min-width: 140px; max-width: 340px; }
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
		min-height: 0;
	}
	.header-row, .commit-row {
		display: grid;
		grid-template-columns: var(--graph-col, 48px) minmax(260px, 1fr) 150px 115px 78px;
		align-items: center;
		padding: 0 12px;
	}
	.header-row {
		position: sticky;
		top: 0;
		z-index: 2;
		height: 26px;
		font-size: 11px;
		font-weight: 600;
		text-transform: uppercase;
		letter-spacing: 0.04em;
		color: var(--muted);
		background: var(--vscode-editor-background);
		border-bottom: 1px solid var(--border);
	}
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
		overflow: visible;
		display: flex;
		align-items: center;
	}
	.subject-cell {
		display: flex;
		align-items: center;
		gap: 6px;
		min-width: 0;
		padding-right: 12px;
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
	}
	.load-more-wrap {
		padding: 12px;
		text-align: center;
	}
	.details {
		height: 36%;
		min-height: 160px;
		border-top: 1px solid var(--border);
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
		padding: 8px 12px;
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
		display: grid;
		grid-template-columns: minmax(220px, 1fr) minmax(260px, 1.3fr);
		min-height: 0;
		overflow: hidden;
	}
	.meta-pane, .files-pane {
		padding: 10px 12px;
		overflow: auto;
	}
	.meta-pane {
		border-right: 1px solid var(--border);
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
		<input type="search" id="searchInput" placeholder="Search commit messages..." />
		<button id="refreshBtn">Refresh</button>
		<span class="count" id="commitCount">Loading...</span>
	</div>
	<div class="main">
		<div class="table-wrap" id="tableWrap">
			<div class="header-row">
				<div>Graph</div>
				<div>Commit</div>
				<div>Author</div>
				<div>Date</div>
				<div style="text-align:right">SHA</div>
			</div>
			<div id="rows"></div>
			<div class="load-more-wrap" id="loadMoreWrap" style="display:none">
				<button id="loadMoreBtn">Load More Commits</button>
			</div>
		</div>
		<div class="details" id="details">
			<div class="details-header">
				<span class="details-title" id="detailsTitle"></span>
				<button id="copyShaBtn">Copy SHA</button>
				<button id="closeDetailsBtn" title="Close">×</button>
			</div>
			<div class="details-body">
				<div class="meta-pane" id="metaPane"></div>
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

		const branchSelect = document.getElementById('branchSelect');
		const searchInput = document.getElementById('searchInput');
		const refreshBtn = document.getElementById('refreshBtn');
		const commitCount = document.getElementById('commitCount');
		const rowsEl = document.getElementById('rows');
		const loadMoreWrap = document.getElementById('loadMoreWrap');
		const loadMoreBtn = document.getElementById('loadMoreBtn');
		const detailsEl = document.getElementById('details');
		const detailsTitle = document.getElementById('detailsTitle');
		const metaPane = document.getElementById('metaPane');
		const filesPane = document.getElementById('filesPane');
		const copyShaBtn = document.getElementById('copyShaBtn');
		const closeDetailsBtn = document.getElementById('closeDetailsBtn');

		let currentRows = [];
		let selectedCommit = null;
		let searchTimer = null;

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
			const graphWidth = Math.max(48, PAD_X * 2 + (cols - 1) * LANE_W + 12);
			document.documentElement.style.setProperty('--graph-col', graphWidth + 'px');

			renderBranches(data.branches, data.ref);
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

			const frag = document.createDocumentFragment();
			for (const row of currentRows) {
				const c = row.commit;
				const el = document.createElement('div');
				el.className = 'commit-row' + (selectedCommit && selectedCommit.hash === c.hash ? ' selected' : '');
				el.dataset.hash = c.hash;

				const graphCell = document.createElement('div');
				graphCell.className = 'graph-cell';
				graphCell.innerHTML = renderRowSvg(row, graphWidth);

				const subjectCell = document.createElement('div');
				subjectCell.className = 'subject-cell';

				if (c.refs && c.refs.length > 0) {
					const refsEl = document.createElement('span');
					refsEl.className = 'refs';
					for (const ref of c.refs) {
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

		function applyFilter() {
			vscode.postMessage({
				type: 'filter',
				ref: branchSelect.value,
				search: searchInput.value,
			});
		}

		branchSelect.addEventListener('change', applyFilter);
		searchInput.addEventListener('input', () => {
			clearTimeout(searchTimer);
			searchTimer = setTimeout(applyFilter, 250);
		});
		refreshBtn.addEventListener('click', () => vscode.postMessage({ type: 'refresh' }));
		loadMoreBtn.addEventListener('click', () => vscode.postMessage({ type: 'loadMore' }));
		copyShaBtn.addEventListener('click', () => {
			if (selectedCommit) {
				vscode.postMessage({ type: 'copyHash', hash: selectedCommit.hash });
			}
		});
		closeDetailsBtn.addEventListener('click', () => {
			detailsEl.classList.remove('open');
			selectedCommit = null;
			for (const el of rowsEl.querySelectorAll('.commit-row.selected')) {
				el.classList.remove('selected');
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
