import type { BranchInfo } from './git';

export interface BranchTreeFolder {
	kind: 'folder';
	name: string;
	prefix: string;
	folders: BranchTreeFolder[];
	branches: BranchTreeLeaf[];
	totalBranches: number;
}

export interface BranchTreeLeaf {
	kind: 'branch';
	label: string;
	branch: BranchInfo;
}

interface MutableFolder {
	name: string;
	prefix: string;
	folderMap: Map<string, MutableFolder>;
	branches: BranchTreeLeaf[];
}

function finalizeFolder(node: MutableFolder): BranchTreeFolder {
	const folders = Array.from(node.folderMap.values())
		.map(finalizeFolder)
		.sort((a, b) => a.name.localeCompare(b.name));

	const branches = [...node.branches].sort((a, b) => {
		if (a.branch.isCurrent !== b.branch.isCurrent) {
			return a.branch.isCurrent ? -1 : 1;
		}
		return a.label.localeCompare(b.label);
	});

	const totalBranches =
		branches.length + folders.reduce((sum, folder) => sum + folder.totalBranches, 0);

	return {
		kind: 'folder',
		name: node.name,
		prefix: node.prefix,
		folders,
		branches,
		totalBranches,
	};
}

export function buildBranchTree(branches: BranchInfo[]): BranchTreeFolder {
	const root: MutableFolder = {
		name: '',
		prefix: '',
		folderMap: new Map(),
		branches: [],
	};

	for (const branch of branches) {
		const segments = branch.name.split('/').filter((s) => s.length > 0);
		if (segments.length === 0) {
			continue;
		}

		let current = root;
		for (let i = 0; i < segments.length - 1; i++) {
			const segment = segments[i];
			const nextPrefix = current.prefix ? `${current.prefix}/${segment}` : segment;
			let child = current.folderMap.get(segment);
			if (!child) {
				child = {
					name: segment,
					prefix: nextPrefix,
					folderMap: new Map(),
					branches: [],
				};
				current.folderMap.set(segment, child);
			}
			current = child;
		}

		current.branches.push({
			kind: 'branch',
			label: segments[segments.length - 1],
			branch,
		});
	}

	return finalizeFolder(root);
}
