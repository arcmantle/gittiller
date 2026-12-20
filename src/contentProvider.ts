import * as vscode from 'vscode';
import { getFileContentAtRef } from './git';

export const GITTILLER_SCHEME = 'gittiller';

export function buildGitTillerUri(repoPath: string, ref: string, filePath: string): vscode.Uri {
	const query = new URLSearchParams({
		repo: repoPath,
		ref,
		path: filePath,
	}).toString();

	return vscode.Uri.from({
		scheme: GITTILLER_SCHEME,
		path: `/${filePath}`,
		query,
	});
}

export class GitTillerContentProvider implements vscode.TextDocumentContentProvider {
	async provideTextDocumentContent(uri: vscode.Uri): Promise<string> {
		const params = new URLSearchParams(uri.query);
		const repoPath = params.get('repo') ?? '';
		const ref = params.get('ref') ?? '';
		const filePath = params.get('path') ?? '';
		if (!repoPath || !ref || !filePath) {
			return '';
		}
		return getFileContentAtRef(repoPath, ref, filePath);
	}
}
