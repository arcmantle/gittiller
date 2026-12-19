import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

async function resolveGitDir(repoPath: string): Promise<string | undefined> {
	const dotGit = path.join(repoPath, '.git');
	try {
		const stat = await fs.stat(dotGit);
		if (stat.isDirectory()) {
			return dotGit;
		}
		if (stat.isFile()) {
			const content = await fs.readFile(dotGit, 'utf8');
			const match = content.match(/^gitdir:\s*(.+)$/m);
			if (match?.[1]) {
				return path.resolve(repoPath, match[1].trim());
			}
		}
	} catch {
		return undefined;
	}
	return undefined;
}

export class RepoWatcher implements vscode.Disposable {
	private readonly watchers = new Map<string, vscode.FileSystemWatcher>();
	private debounceTimer: ReturnType<typeof setTimeout> | undefined;
	private disposed = false;

	constructor(
		private readonly onChange: () => void,
		private readonly log: (message: string) => void,
		private readonly debounceMs = 250
	) {}

	async syncRepos(repoPaths: string[]): Promise<void> {
		if (this.disposed) {
			return;
		}
		const desired = new Set(repoPaths);

		for (const [repoPath, watcher] of this.watchers.entries()) {
			if (!desired.has(repoPath)) {
				watcher.dispose();
				this.watchers.delete(repoPath);
			}
		}

		await Promise.all(
			repoPaths
				.filter((repoPath) => !this.watchers.has(repoPath))
				.map(async (repoPath) => {
					const gitDir = await resolveGitDir(repoPath);
					if (!gitDir || this.disposed || this.watchers.has(repoPath)) {
						return;
					}
					const pattern = new vscode.RelativePattern(
						vscode.Uri.file(gitDir),
						'{HEAD,index,packed-refs,refs/**,logs/refs/stash}'
					);
					const watcher = vscode.workspace.createFileSystemWatcher(pattern);
					const trigger = () => this.scheduleRefresh();
					watcher.onDidChange(trigger);
					watcher.onDidCreate(trigger);
					watcher.onDidDelete(trigger);
					this.watchers.set(repoPath, watcher);
					this.log(`watching .git metadata for ${repoPath}`);
				})
		);
	}

	private scheduleRefresh(): void {
		if (this.disposed) {
			return;
		}
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
		}
		this.debounceTimer = setTimeout(() => {
			this.debounceTimer = undefined;
			if (!this.disposed) {
				this.onChange();
			}
		}, this.debounceMs);
	}

	dispose(): void {
		this.disposed = true;
		if (this.debounceTimer) {
			clearTimeout(this.debounceTimer);
			this.debounceTimer = undefined;
		}
		for (const watcher of this.watchers.values()) {
			watcher.dispose();
		}
		this.watchers.clear();
	}
}
