import { promises as fs } from 'node:fs';
import * as path from 'node:path';
import * as vscode from 'vscode';

async function resolveWatchedGitDirs(repoPath: string): Promise<string[]> {
	const dotGit = path.join(repoPath, '.git');
	try {
		const stat = await fs.stat(dotGit);
		if (stat.isDirectory()) {
			return [dotGit];
		}
		if (stat.isFile()) {
			const content = await fs.readFile(dotGit, 'utf8');
			const match = content.match(/^gitdir:\s*(.+)$/m);
			if (match?.[1]) {
				const gitDir = path.resolve(repoPath, match[1].trim());
				const dirs = [gitDir];
				try {
					const commonDirRaw = await fs.readFile(path.join(gitDir, 'commondir'), 'utf8');
					const commonDir = path.resolve(gitDir, commonDirRaw.trim());
					if (commonDir !== gitDir) {
						dirs.push(commonDir);
					}
				} catch {
					// No separate commondir
				}
				return dirs;
			}
		}
	} catch {
		return [];
	}
	return [];
}

export class RepoWatcher implements vscode.Disposable {
	private readonly watchers = new Map<string, vscode.FileSystemWatcher[]>();
	private readonly debounceTimers = new Map<string, ReturnType<typeof setTimeout>>();
	private disposed = false;

	constructor(
		private readonly onChange: (repoPath: string) => void,
		private readonly log: (message: string) => void,
		private readonly debounceMs = 250
	) {}

	async syncRepos(repoPaths: string[]): Promise<void> {
		if (this.disposed) {
			return;
		}
		const desired = new Set(repoPaths);

		for (const [repoPath, repoWatchers] of this.watchers.entries()) {
			if (!desired.has(repoPath)) {
				for (const watcher of repoWatchers) {
					watcher.dispose();
				}
				this.watchers.delete(repoPath);
				const timer = this.debounceTimers.get(repoPath);
				if (timer) {
					clearTimeout(timer);
					this.debounceTimers.delete(repoPath);
				}
			}
		}

		await Promise.all(
			repoPaths
				.filter((repoPath) => !this.watchers.has(repoPath))
				.map(async (repoPath) => {
					const gitDirs = await resolveWatchedGitDirs(repoPath);
					if (gitDirs.length === 0 || this.disposed || this.watchers.has(repoPath)) {
						return;
					}
					const repoWatchers = gitDirs.map((gitDir) => {
						const pattern = new vscode.RelativePattern(
							vscode.Uri.file(gitDir),
							'{HEAD,index,packed-refs,refs/**,logs/refs/stash}'
						);
						const watcher = vscode.workspace.createFileSystemWatcher(pattern);
						const trigger = () => this.scheduleRefresh(repoPath);
						watcher.onDidChange(trigger);
						watcher.onDidCreate(trigger);
						watcher.onDidDelete(trigger);
						return watcher;
					});
					this.watchers.set(repoPath, repoWatchers);
					this.log(`watching .git metadata for ${repoPath}`);
				})
		);
	}

	private scheduleRefresh(repoPath: string): void {
		if (this.disposed) {
			return;
		}
		const existing = this.debounceTimers.get(repoPath);
		if (existing) {
			clearTimeout(existing);
		}
		const timer = setTimeout(() => {
			this.debounceTimers.delete(repoPath);
			if (!this.disposed) {
				this.onChange(repoPath);
			}
		}, this.debounceMs);
		this.debounceTimers.set(repoPath, timer);
	}

	dispose(): void {
		this.disposed = true;
		for (const timer of this.debounceTimers.values()) {
			clearTimeout(timer);
		}
		this.debounceTimers.clear();
		for (const repoWatchers of this.watchers.values()) {
			for (const watcher of repoWatchers) {
				watcher.dispose();
			}
		}
		this.watchers.clear();
	}
}
