import { describe, expect, it } from 'bun:test';
import { computeGraphLayout } from '../src/commitGraph';
import type { GraphCommitInfo } from '../src/git';

function makeCommit(hash: string, parents: string[]): GraphCommitInfo {
	return {
		hash,
		shortHash: hash.slice(0, 7),
		parents,
		refs: [],
		author: 'Test',
		authorEmail: 'test@example.com',
		relativeDate: '1 hour ago',
		isoDate: '2026-12-19T12:00:00Z',
		subject: `Commit ${hash}`,
		body: '',
	};
}

describe('computeGraphLayout', () => {
	it('lays out linear history in a single column', () => {
		const layout = computeGraphLayout([
			makeCommit('c3', ['c2']),
			makeCommit('c2', ['c1']),
			makeCommit('c1', []),
		]);

		expect(layout.maxColumns).toBe(1);
		expect(layout.rows.map((r) => r.column)).toEqual([0, 0, 0]);
		expect(layout.rows[0].topEdges).toEqual([]);
		expect(layout.rows[0].bottomEdges).toEqual([{ from: 0, to: 0, color: 0 }]);
		expect(layout.rows[2].bottomEdges).toEqual([]);
	});

	it('allocates a second lane for merge commits and reconnects at base commit', () => {
		// m merges f1 into c2, both descend from c1
		const layout = computeGraphLayout([
			makeCommit('m1', ['c2', 'f1']),
			makeCommit('f1', ['c1']),
			makeCommit('c2', ['c1']),
			makeCommit('c1', []),
		]);

		expect(layout.maxColumns).toBe(2);
		expect(layout.rows[0].isMerge).toBe(true);
		expect(layout.rows[0].column).toBe(0);
		expect(layout.rows[0].bottomEdges).toContainEqual({ from: 0, to: 1, color: 1 });

		// f1 is on lane 1, and connects to c1
		expect(layout.rows[1].column).toBe(1);
		// c2 is on lane 0, and connects into lane 1 (or lane 0) where c1 is expected
		expect(layout.rows[2].column).toBe(0);
		expect(layout.rows[3].commit.hash).toBe('c1');
		expect(layout.rows[3].bottomEdges).toEqual([]);
	});
});
