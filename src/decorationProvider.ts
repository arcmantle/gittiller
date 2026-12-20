import * as vscode from 'vscode';

export const GITTILLER_DECO_SCHEME = 'gittiller-deco';

export function buildRepoDecoUri(repoPath: string, isDirty: boolean): vscode.Uri | undefined {
	if (!isDirty) {
		return undefined;
	}
	return vscode.Uri.from({
		scheme: GITTILLER_DECO_SCHEME,
		authority: 'repo',
		path: repoPath,
		query: 'dirty=1',
	});
}

export function buildBranchDecoUri(
	repoPath: string,
	branchName: string,
	isCurrent: boolean
): vscode.Uri | undefined {
	if (!isCurrent) {
		return undefined;
	}
	return vscode.Uri.from({
		scheme: GITTILLER_DECO_SCHEME,
		authority: 'branch',
		path: `${repoPath}/${branchName}`,
		query: 'current=1',
	});
}

export function buildCommitDecoUri(
	repoPath: string,
	hash: string,
	isUnpushed: boolean
): vscode.Uri | undefined {
	if (!isUnpushed) {
		return undefined;
	}
	return vscode.Uri.from({
		scheme: GITTILLER_DECO_SCHEME,
		authority: 'commit',
		path: `${repoPath}/${hash}`,
		query: 'unpushed=1',
	});
}

export function buildFileDecoUri(
	repoPath: string,
	ref: string,
	filePath: string,
	status: string
): vscode.Uri {
	return vscode.Uri.from({
		scheme: GITTILLER_DECO_SCHEME,
		authority: 'file',
		path: `${repoPath}/${ref}/${filePath}`,
		query: `status=${encodeURIComponent(status)}`,
	});
}

export class GitTillerDecorationProvider implements vscode.FileDecorationProvider {
	provideFileDecoration(uri: vscode.Uri): vscode.FileDecoration | undefined {
		if (uri.scheme !== GITTILLER_DECO_SCHEME) {
			return undefined;
		}
		const params = new URLSearchParams(uri.query);

		if (uri.authority === 'repo' && params.get('dirty') === '1') {
			return new vscode.FileDecoration(
				'●',
				'Uncommitted changes',
				new vscode.ThemeColor('gitDecoration.modifiedResourceForeground')
			);
		}

		if (uri.authority === 'branch' && params.get('current') === '1') {
			return new vscode.FileDecoration(
				'✓',
				'Current branch',
				new vscode.ThemeColor('charts.green')
			);
		}

		if (uri.authority === 'commit' && params.get('unpushed') === '1') {
			return new vscode.FileDecoration(
				'↑',
				'Unpushed commit',
				new vscode.ThemeColor('charts.orange')
			);
		}

		if (uri.authority === 'file') {
			const status = params.get('status') ?? 'M';
			switch (status) {
				case 'A':
					return new vscode.FileDecoration(
						'A',
						'Added',
						new vscode.ThemeColor('gitDecoration.addedResourceForeground')
					);
				case '?':
					return new vscode.FileDecoration(
						'U',
						'Untracked',
						new vscode.ThemeColor('gitDecoration.untrackedResourceForeground')
					);
				case 'D':
					return new vscode.FileDecoration(
						'D',
						'Deleted',
						new vscode.ThemeColor('gitDecoration.deletedResourceForeground')
					);
				case 'R':
					return new vscode.FileDecoration(
						'R',
						'Renamed',
						new vscode.ThemeColor('gitDecoration.renamedResourceForeground')
					);
				case 'C':
					return new vscode.FileDecoration(
						'C',
						'Copied',
						new vscode.ThemeColor('gitDecoration.addedResourceForeground')
					);
				default:
					return new vscode.FileDecoration(
						'M',
						'Modified',
						new vscode.ThemeColor('gitDecoration.modifiedResourceForeground')
					);
			}
		}

		return undefined;
	}
}
