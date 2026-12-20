# GitTiller

Lightweight VS Code extension for browsing workspace Git repositories, working tree changes, commits, branches, tags, stashes, and an interactive Commit Graph.

## Features

- **Workspace Repository Discovery**: Scans open workspace folders for Git repositories (with configurable `gittiller.maxScanDepth` and `gittiller.excludePaths`), showing current branch, dirty status, and ahead/behind counts (`↑N ↓M`).
- **Activity Bar Badge**: Displays the total number of uncommitted changes across discovered repositories on startup.
- **Working Tree Changes**: View Staged and Unstaged changes with Git status badges, open side-by-side diffs or jump directly to the file, stage/unstage individual files or all changes, discard changes, commit, push, pull, and fetch.
- **Branches**: Grouped into `Local` and `Remotes`, nested by `/` prefixes, expandable to inspect commits on any branch. Switch branches inline or via the fuzzy **Switch Branch...** QuickPick, create new branches, or delete local branches.
- **Commits, Tags & Stashes**: Paginated commit lists with expandable changed files and diffs, tags list, and full stash management (push, apply, pop, drop, and diff inspection).
- **Interactive Commit Graph**: Open `Git Graph: <repo>` in an editor tab for colored SVG branch/merge rails, ref pills (`HEAD`, local, remote, tag), resizable columns, per-column filters (Commit, Author, Date, SHA), keyboard navigation (`↑`/`↓`/`Esc`), resizable details/files drawer, commit checkout, and branch creation from any commit.

## Local Build & Install

```sh
bun install
bun run install:local
```

## Development & Tests

```sh
bun run typecheck
bun run test
bun run test:vscode
```
