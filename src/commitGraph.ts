import type { GraphCommitInfo } from './git';

export interface GraphEdge {
	from: number;
	to: number;
	color: number;
}

export interface GraphRow {
	commit: GraphCommitInfo;
	column: number;
	color: number;
	topEdges: GraphEdge[];
	bottomEdges: GraphEdge[];
	isMerge: boolean;
}

export interface GraphLayout {
	rows: GraphRow[];
	maxColumns: number;
}

interface LaneSlot {
	hash: string;
	color: number;
}

export function computeGraphLayout(commits: GraphCommitInfo[]): GraphLayout {
	const lanes: (LaneSlot | null)[] = [];
	let nextColor = 0;
	let maxColumns = 1;
	const rows: GraphRow[] = [];

	const allocateLane = (hash: string, color: number): number => {
		const freeIdx = lanes.indexOf(null);
		if (freeIdx !== -1) {
			lanes[freeIdx] = { hash, color };
			return freeIdx;
		}
		lanes.push({ hash, color });
		return lanes.length - 1;
	};

	const trimTrailingNulls = (): void => {
		while (lanes.length > 0 && lanes[lanes.length - 1] === null) {
			lanes.pop();
		}
	};

	for (const commit of commits) {
		const matchingIndices: number[] = [];
		for (let i = 0; i < lanes.length; i++) {
			if (lanes[i]?.hash === commit.hash) {
				matchingIndices.push(i);
			}
		}

		const topEdges: GraphEdge[] = [];
		const bottomEdges: GraphEdge[] = [];

		let column: number;
		let color: number;

		if (matchingIndices.length > 0) {
			column = matchingIndices[0];
			color = lanes[column]!.color;
			topEdges.push({ from: column, to: column, color });
			for (let m = 1; m < matchingIndices.length; m++) {
				const mergeFrom = matchingIndices[m];
				topEdges.push({ from: mergeFrom, to: column, color: lanes[mergeFrom]!.color });
				lanes[mergeFrom] = null;
			}
		} else {
			color = nextColor++;
			column = allocateLane(commit.hash, color);
		}

		// Pass-through rails for all other active lanes
		for (let i = 0; i < lanes.length; i++) {
			const slot = lanes[i];
			if (slot && i !== column) {
				topEdges.push({ from: i, to: i, color: slot.color });
				bottomEdges.push({ from: i, to: i, color: slot.color });
			}
		}

		// Route this commit's parents into the next row's lanes
		if (commit.parents.length === 0) {
			lanes[column] = null;
		} else {
			const [firstParent, ...extraParents] = commit.parents;
			const existingFirst = lanes.findIndex(
				(slot, idx) => idx !== column && slot?.hash === firstParent
			);
			if (existingFirst !== -1) {
				bottomEdges.push({ from: column, to: existingFirst, color });
				lanes[column] = null;
			} else {
				lanes[column] = { hash: firstParent, color };
				bottomEdges.push({ from: column, to: column, color });
			}

			for (const parentHash of extraParents) {
				const existingParent = lanes.findIndex((slot) => slot?.hash === parentHash);
				if (existingParent !== -1) {
					bottomEdges.push({
						from: column,
						to: existingParent,
						color: lanes[existingParent]!.color,
					});
				} else {
					const branchColor = nextColor++;
					const targetLane = allocateLane(parentHash, branchColor);
					bottomEdges.push({ from: column, to: targetLane, color: branchColor });
				}
			}
		}

		trimTrailingNulls();

		const rowMax = Math.max(
			column + 1,
			lanes.length,
			...topEdges.map((e) => Math.max(e.from, e.to) + 1),
			...bottomEdges.map((e) => Math.max(e.from, e.to) + 1)
		);
		if (rowMax > maxColumns) {
			maxColumns = rowMax;
		}

		rows.push({
			commit,
			column,
			color,
			topEdges,
			bottomEdges,
			isMerge: commit.parents.length > 1,
		});
	}

	return { rows, maxColumns };
}
