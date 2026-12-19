import * as path from 'node:path';
import { runTests } from '@vscode/test-electron';

async function main(): Promise<void> {
	const extensionDevelopmentPath = path.resolve(__dirname, '../..');
	const extensionTestsPath = path.resolve(extensionDevelopmentPath, 'dist/test/suite.js');
	const workspacePath = path.resolve(extensionDevelopmentPath, '.vscode/dev.code-workspace');

	const vscodeExecutablePath =
		process.env.VSCODE_EXECUTABLE_PATH ??
		'/Applications/Visual Studio Code.app/Contents/MacOS/Code';

	await runTests({
		vscodeExecutablePath,
		extensionDevelopmentPath,
		extensionTestsPath,
		launchArgs: [
			workspacePath,
			'--disable-extensions',
		],
	});
}

main().catch((err) => {
	console.error('VS Code extension tests failed:', err);
	process.exit(1);
});
