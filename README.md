# Merge Requests for GitLab

Review self-hosted GitLab merge requests in [Orca](https://orca.dev). This fork of [ablause/orca-github-pull-requests](https://github.com/ablause/orca-github-pull-requests) keeps the original sidebar, tabs, file tree and review tools, with light and dark colors from [GitHub Primer](https://github.com/primer/primitives).

![GitLab merge request panel with expanded checks](assets/cover.png)

## Install

Use Orca 1.4.260 or newer and a current [GitLab CLI](https://gitlab.com/gitlab-org/cli). The worker uses the host returned by `glab config get host` or `GITLAB_HOST` in Orca’s environment. For a new setup, replace the example hostname with yours.

```sh
glab auth login --hostname gitlab.example.com
glab config set host gitlab.example.com --global
glab api --hostname gitlab.example.com user --jq .username
orca plugin install darklabs9/orca-gitlab-merge-requests
```

Review Orca’s access prompt before enabling the **GitLab** panel. The plugin uses your existing CLI account. It supports one HTTPS GitLab host at a time. The workspace origin must match that host. SSH and HTTPS remotes and nested groups are supported.

## Review a change

- Switch workspaces to follow the checked-out branch. Open the project list or your review requests, authored merge requests and assigned issues. GitLab uses `!42` for a merge request and `#42` for an issue.
- Expand the status row for approvals, jobs, discussions and conflicts. The project decides the merge strategy and whether squash is optional. Merge and approval requests include the displayed commit SHA. GitLab enforces permissions and project rules.
- Reply to threads, resolve discussions, comment, approve or request changes. The availability of review actions depends on the GitLab version, license and your role. A review and its optional note are separate requests.
- Inspect the file tree, inline patches and commits. **Fix with agent** drafts an editable prompt from job logs or review threads. Inspect it for sensitive data before sending it to your chosen agent.

![Changed files and their line-numbered diffs](assets/screenshot-status.png)

## Access and limits

This is a trusted worker with full local access. It invokes Git, glab and Orca, reads workspace, terminal and agent context, stores pending questions, and resolves references against the configured GitLab server. It can create or remove worktrees and send text to terminals through the corresponding controls. It only loads HTTPS images on the configured host. Private uploads may require a CLI token accessible through glab and a recent GitLab upload API. Large images use macOS sips.

Same-project branches support checkout. Fork branches require manual checkout. GitLab has no GitHub admin bypass or separate “not planned” close action here. Updating a behind branch uses a confirmed rebase. The project list shows up to 50 rows per view. The panel requests up to 300 files, commits and jobs and 100 notes per discussion. GitLab diff limits may hide patches or reduce line totals. Very large reviews can exceed Orca’s message limit.

## Development

```sh
npm ci
orca plugin types . --json
npm run check
orca plugin test . --json
orca plugin check . --json
```

Screenshots use sample data. The upstream MIT license is preserved in [LICENSE](LICENSE). Bundled Preact, htm and Lucide assets retain their licenses in `src/vendor`.
