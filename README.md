# Claude Repo Manager

A local web portal for managing a folder full of GitHub repositories with **git**, **GitHub** (via the `gh` CLI) and **Claude Code**, with every action recorded in a searchable transaction log.

Point it at a root folder (e.g. `C:\Code\GitHub`). Every sub-folder that is a git repo shows up in the sidebar. Select one to:

| Tab | What you can do |
| --- | --- |
| **Changes** | See staged/unstaged/untracked files and diffs; stage, unstage or discard changes; commit (optionally push); stash/pop; ask Claude to commit |
| **History** | Browse commits on the current branch, any branch or all branches; search messages; view the full patch for a commit |
| **Branches** | See local and remote branches with upstream, ahead/behind and last commit; switch, create, delete, check out remote branches, open a PR |
| **Pull requests** | List, create, comment on and merge PRs (merge method and approval rules come from the repo); send a PR to Claude for review |
| **Issues** | List, create, comment on, close/reopen issues; "Work on this with Claude" |
| **Projects** | Kanban board for **GitHub Projects (v2)** that contain this repo's items, plus a **local board**. Drag cards between columns or change the stage from the card's menu. Stage-transition rules are enforced. |
| **Claude** | Run Claude Code (`claude -p`) in the repo with live streaming output, continue earlier sessions, stop a run. Claude reads the repo's `CLAUDE.md` and `.claude/settings.json` as usual. |
| **Activity** | Every transaction for the repo (git, GitHub, Claude, project, system) with the command, parameters, output, errors and the repo state afterwards; plus a timeline of status/branch snapshots |
| **Rules** | The repo's portal rules (editable), its `CLAUDE.md` and Claude settings |

The header always shows the current branch, upstream, ahead/behind and dirty state, with Fetch / Pull / Push / New branch buttons. **Activity log** in the top bar shows transactions across all repos and exports them as JSONL.

## Requirements

- Node.js **22.13+** (uses the built-in `node:sqlite`)
- `git`
- [`gh`](https://cli.github.com/), signed in (`gh auth login`). For GitHub Projects the token needs the `project` scope: `gh auth refresh -s project`
- [Claude Code](https://docs.claude.com/en/docs/claude-code) (`claude`) on your PATH and signed in

The **Settings** page shows whether each tool was found.

## Running

```bash
npm install
npm start -- --root "C:\Code\GitHub"
# open http://127.0.0.1:4280
```

Options: `--root <dir>` (or env `REPO_ROOT`; also settable in the UI and remembered), `--port 4280` (`PORT`), `--host 127.0.0.1` (`HOST`), `--data <dir>` (`PORTAL_DATA_DIR`, default `./data`).

> The portal runs git, gh and Claude Code on your machine with your credentials. It binds to `127.0.0.1` by default, rejects requests with a non-localhost `Host` header, and requires a custom header on every state-changing call, so other websites can't drive it. Don't expose it on a network interface.

## Transaction log

Everything is stored in `data/portal.db` (SQLite):

- **transactions**: one row per action: time, repo, type (`git`/`github`/`claude`/`project`/`system`), action, exact command line, parameters, status (`ok`/`error`/`blocked`/`running`/`stopped`), duration, output, error, and the branch/HEAD afterwards. Actions refused by repo rules are logged as `blocked`.
- **snapshots**: repo status and all local/remote branches with ahead/behind. One is taken after every action, before and after every Claude run, and on a schedule (default every 15 minutes, set in Settings), and stored only when something changed. Together they give the history of each repo's state, including changes made outside the portal.
- **claude_runs / claude_events**: every Claude Code run with its prompt, session id, permission mode, cost, turns, HEAD before/after and the full event stream, so a transcript can be replayed later.
- **local_items**: the local kanban board.

Read-only views (status, logs, diffs) are not logged; anything that changes a repo, GitHub or a board is.

## Repo rules

Each repo can include `.claude/portal-rules.json`. Commit it so everyone (and Claude) works to the same rules. Anything you leave out uses the defaults below. You can edit it from the **Rules** tab.

```jsonc
{
  "git": {
    "protectedBranches": ["main", "master"],
    "blockDirectCommitToProtected": false,   // refuse commits on protected branches
    "blockDirectPushToProtected": false,     // refuse pushes of protected branches
    "allowForcePush": false,                 // force push uses --force-with-lease when allowed
    "commitMessagePattern": null,            // e.g. "^(feat|fix|docs|chore|refactor|test)(\\(.+\\))?: .+"
    "branchNamePattern": null,               // e.g. "^(feature|fix|chore)/[a-z0-9._-]+$"
    "pullStrategy": "ff-only",               // ff-only | rebase | merge
    "requireCleanTreeToSwitch": false
  },
  "github": {
    "mergeMethod": "squash",
    "allowedMergeMethods": ["squash", "merge", "rebase"],
    "requireApprovalToMerge": false,
    "deleteBranchOnMerge": true
  },
  "projects": {
    "statusField": "Status",                 // single-select field used as the kanban columns
    "transitions": null,                     // null = any move. Otherwise e.g.:
    // { "Backlog": ["Ready"], "Ready": ["In progress", "Backlog"], "In progress": ["Done", "Ready"], "Done": [] }
    // "*" applies to stages not listed; "No Status" is the key for items without a stage.
    "localStages": ["Backlog", "Todo", "In Progress", "In Review", "Done"]
  },
  "claude": {
    "permissionMode": "acceptEdits",
    "allowedPermissionModes": ["plan", "default", "acceptEdits"],  // add "bypassPermissions" only if you mean it
    "allowedTools": [],                      // passed to --allowedTools, e.g. ["Bash(npm test:*)"]
    "disallowedTools": [],
    "model": null,
    "appendSystemPrompt": null
  }
}
```

On the kanban board, columns a card is not allowed to move to are dimmed while you drag, and the card's stage menu disables them. The server checks every rule again, so a blocked move is refused and logged whichever way it was attempted.

**Claude permissions:** runs are non-interactive (`claude -p`), so Claude can't stop and ask for approval. In `default` mode, edits and commands that need approval are denied, and the result lists the denied tool calls. `acceptEdits` lets Claude edit files. For anything else, use the repo's `.claude/settings.json` permission allow-list or the `allowedTools` rule.

## GitHub Projects

The Projects tab shows Projects (v2) linked to the repository, plus any of the owner's (user or org) projects that contain issues or PRs from this repo. By default a board shows only this repo's items; untick "only items from this repo" to see everything. The first 100 items of each project are loaded. Moving a card updates the project's `Status` field (or the field named in `projects.statusField`).

## Development

```bash
npm run dev    # restart on file changes
npm test       # rules engine + git parsing tests
```

Layout: `src/server.js` (entry), `src/routes.js` (API), `src/git.js`, `src/github.js`, `src/claude.js`, `src/board.js`, `src/rules.js`, `src/audit.js` (transaction log and snapshots), `src/db.js`; the UI is plain HTML/CSS/JS in `public/` with no build step.
