---
name: github
description: Do GitHub work from the shell with the authenticated `gh` CLI — read or change repos, branches, commits, pull requests, issues, labels, reviews, releases, gists and Actions runs. Use whenever a task needs anything from GitHub ("push this", "open a PR", "file an issue", "merge it", "check CI", "what broke", "comment on the PR", "cut a release") or needs to inspect another owner's repository. Keeps GitHub off the MCP tool list, so it costs almost no context until it is used.
---

# GitHub via the `gh` CLI

The container already has `gh` (`/home/vscode/.local/bin/gh`) signed in as the owner, so reads and writes
need no token in the task, no token in a file, and no MCP server on the tool list.

## Check auth first (one cheap call)

```bash
gh auth status                    # account + scopes; expect repo, workflow, admin:org
gh api user -q .login             # exactly who the token acts as
```

If it is not signed in: `gh auth login`, or export `GH_TOKEN` for the current command only. Never paste a
token into chat, a repo file or a commit.

## Read

```bash
gh repo view OWNER/REPO
gh issue list -R OWNER/REPO --state open --limit 20
gh pr list -R OWNER/REPO --state open
gh pr view 12 -R OWNER/REPO --json title,state,mergeable,statusCheckRollup
gh run list -R OWNER/REPO --limit 10
gh run view 12345 --log-failed
gh search code "needle" --repo OWNER/REPO
```

`gh api PATH` covers anything without a first-class command, e.g. `gh api repos/O/R/branches`.

## Write — the normal loop

```bash
git switch -c fix/short-name                # branch off the current default branch
# edit files...
git add -A && git commit -m "fix: ..."      # conventional, specific message
git push -u origin fix/short-name
gh pr create --fill --base main             # or --title/--body for anything non-trivial
gh pr comment 14 --body "..."               # keep review answers on the PR
gh pr merge 14 --squash --delete-branch     # only when asked, and CI is green
```

Issues:

```bash
gh issue create -R OWNER/REPO --title "..." --body-file /tmp/body.md --label bug
gh issue comment 7 -R OWNER/REPO --body "..."
gh issue edit 7 -R OWNER/REPO --add-label triage --add-assignee @me
gh issue close 7 -R OWNER/REPO --reason completed
```

Files without a local clone (git data API):

```bash
gh api -X PUT repos/O/R/contents/path/to/file \
  -f message="update path/to/file" \
  -f content="$(base64 -w0 path/to/file)" \
  -f branch=main
```

Releases and misc:

```bash
gh release create v1.2.3 --generate-notes
gh gist create notes.md --public
gh workflow run ci.yml -R OWNER/REPO
```

## Guardrails

- Never `git push --force` to `main`, `master` or a shared branch, and never rewrite someone else's commits.
- Confirm before anything destructive or public: deleting a repo or branch, merging, closing issues,
  publishing a release, or making a repo public.
- Do not commit secrets, tokens, `.env` bodies or large binaries.
- Use `--body-file` for long text so quoting cannot mangle it.
- Work on a branch and open a PR unless the owner said to push straight to the default branch.
- If `gh` is missing or unauthenticated in some environment, say so instead of inventing steps.

## Why a skill instead of the MCP server

`github-mcp-server` exposes 40 typed tools whose schemas cost roughly 29k tokens of context on every
request (115k characters; even a trimmed injection is ~1.3k). This skill costs ~60 tokens until it is
used and ~1.5k when it is, and covers the same operations. The launcher still exists at
`/workspace/agent-toolbox/mcp/gh_mcp.sh` (in the coordinator workspace) for clients that cannot run `gh` — for
example a shell sandbox with no network — so enable it per client rather than globally.
