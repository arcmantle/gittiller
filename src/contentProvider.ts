import * as vscode from 'vscode';
import { getFileContentAtRef } from './git';

export const TILLER_SCHEME = 'tiller';

export function buildTillerUri(repoPath: string, ref: string, filePath: string): vscode.Uri {
	const query = new URLSearchParams({
		repo: repoPath,
		ref,
		path: filePath,
	}).toString();

	return vscode.Uri.from({
		scheme: TILLER_SCHEME,
		path: `/${filePath}`,
		query,
	});
}

export class TillerContentProvider implements vscode.TextDocumentContentProvider {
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
