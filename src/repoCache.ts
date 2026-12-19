import {
	BranchInfo,
	ChangedFileInfo,
	CommitInfo,
	getBranches,
	getCommitFiles,
	getCommits,
	getStashes,
	getStashFiles,
	getTags,
	StashInfo,
	TagInfo,
} from './git';

interface RepoCacheEntry {
	branches?: Promise<BranchInfo[]>;
	tags?: Promise<TagInfo[]>;
	stashes?: Promise<StashInfo[]>;
	commits: Map<string, { limit: number; promise: Promise<CommitInfo[]> }>;
	commitFiles: Map<string, Promise<ChangedFileInfo[]>>;
	stashFiles: Map<string, Promise<ChangedFileInfo[]>>;
}

export class RepoCache {
	private readonly entries = new Map<string, RepoCacheEntry>();

	private getEntry(repoPath: string): RepoCacheEntry {
		let entry = this.entries.get(repoPath);
		if (!entry) {
			entry = {
				commits: new Map(),
				commitFiles: new Map(),
				stashFiles: new Map(),
			};
			this.entries.set(repoPath, entry);
		}
		return entry;
	}

	getBranches(repoPath: string): Promise<BranchInfo[]> {
		const entry = this.getEntry(repoPath);
		if (!entry.branches) {
			entry.branches = getBranches(repoPath);
		}
		return entry.branches;
	}

	getTags(repoPath: string): Promise<TagInfo[]> {
		const entry = this.getEntry(repoPath);
		if (!entry.tags) {
			entry.tags = getTags(repoPath);
		}
		return entry.tags;
	}

	getStashes(repoPath: string): Promise<StashInfo[]> {
		const entry = this.getEntry(repoPath);
		if (!entry.stashes) {
			entry.stashes = getStashes(repoPath);
		}
		return entry.stashes;
	}

	getCommits(repoPath: string, limit: number, ref?: string): Promise<CommitInfo[]> {
		const entry = this.getEntry(repoPath);
		const key = ref ?? 'HEAD';
		const existing = entry.commits.get(key);
		if (existing && existing.limit >= limit) {
			return existing.promise.then((commits) => commits.slice(0, limit));
		}
		const promise = getCommits(repoPath, limit, 0, ref);
		entry.commits.set(key, { limit, promise });
		return promise;
	}

	getCommitFiles(repoPath: string, hash: string): Promise<ChangedFileInfo[]> {
		const entry = this.getEntry(repoPath);
		let promise = entry.commitFiles.get(hash);
		if (!promise) {
			promise = getCommitFiles(repoPath, hash);
			entry.commitFiles.set(hash, promise);
		}
		return promise;
	}

	getStashFiles(repoPath: string, ref: string): Promise<ChangedFileInfo[]> {
		const entry = this.getEntry(repoPath);
		let promise = entry.stashFiles.get(ref);
		if (!promise) {
			promise = getStashFiles(repoPath, ref);
			entry.stashFiles.set(ref, promise);
		}
		return promise;
	}

	prefetchRepo(repoPath: string, commitsPageSize: number): void {
		void this.getCommits(repoPath, commitsPageSize + 1);
		void this.getBranches(repoPath);
		void this.getTags(repoPath);
		void this.getStashes(repoPath);
	}

	invalidateRepo(repoPath: string): void {
		const entry = this.entries.get(repoPath);
		if (!entry) {
			return;
		}
		entry.branches = undefined;
		entry.tags = undefined;
		entry.stashes = undefined;
		entry.commits.clear();
		entry.stashFiles.clear();
		// Keep entry.commitFiles because commit trees are immutable.
	}

	invalidateAll(): void {
		for (const repoPath of this.entries.keys()) {
			this.invalidateRepo(repoPath);
		}
	}
}
