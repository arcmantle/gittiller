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
	getUnpushedCommits,
	getWorkingTreeChanges,
	StashInfo,
	TagInfo,
	WorkingTreeChanges,
} from './git';

interface RepoCacheEntry {
	workingTree?: Promise<WorkingTreeChanges>;
	branches?: Promise<BranchInfo[]>;
	tags?: Promise<TagInfo[]>;
	stashes?: Promise<StashInfo[]>;
	commits: Map<string, { limit: number; promise: Promise<CommitInfo[]> }>;
	unpushedCommits: Map<string, Promise<Set<string>>>;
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
				unpushedCommits: new Map(),
				commitFiles: new Map(),
				stashFiles: new Map(),
			};
			this.entries.set(repoPath, entry);
		}
		return entry;
	}

	getUnpushedCommits(repoPath: string, ref?: string): Promise<Set<string>> {
		const entry = this.getEntry(repoPath);
		const key = ref ?? 'HEAD';
		let promise = entry.unpushedCommits.get(key);
		if (!promise) {
			promise = getUnpushedCommits(repoPath, ref);
			entry.unpushedCommits.set(key, promise);
		}
		return promise;
	}

	getWorkingTreeChanges(repoPath: string): Promise<WorkingTreeChanges> {
		const entry = this.getEntry(repoPath);
		if (!entry.workingTree) {
			entry.workingTree = getWorkingTreeChanges(repoPath);
		}
		return entry.workingTree;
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
		void this.getWorkingTreeChanges(repoPath);
		void this.getCommits(repoPath, commitsPageSize + 1);
		void this.getUnpushedCommits(repoPath);
		void this.getBranches(repoPath);
		void this.getTags(repoPath);
		void this.getStashes(repoPath);
	}

	invalidateRepo(repoPath: string): void {
		const entry = this.entries.get(repoPath);
		if (!entry) {
			return;
		}
		entry.workingTree = undefined;
		entry.branches = undefined;
		entry.tags = undefined;
		entry.stashes = undefined;
		entry.commits.clear();
		entry.unpushedCommits.clear();
		entry.stashFiles.clear();
		// Keep entry.commitFiles because commit trees are immutable.
	}

	invalidateAll(): void {
		for (const repoPath of this.entries.keys()) {
			this.invalidateRepo(repoPath);
		}
	}
}
