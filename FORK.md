# About this fork

This is [Nick Vasilescu](https://github.com/nickvasilescu)'s fork of
[Hermes Agent](https://github.com/NousResearch/hermes-agent) by Nous Research (MIT). It changes
**Hermes Desktop** (`apps/desktop`) and extends the gateway for desktop workflows.

What it aims for: an inbox-zero desktop. Chats and agents take sidebar space only while they need
you, and several agents can work on the same codebase at once without getting in each other's way.
Many of the interaction patterns come from [T3 Code](https://github.com/pingdotgg/t3code) (MIT).

## What's different from upstream

**Computer · personal agents (opt in)**
- Connect external personal agents independently from the CLI workers and models they request.
  The Computer page supervises jobs, approvals, worktrees and handoffs; this does not add chat profiles.
  Setup, trust boundaries and the private-by-default Linux service: [Computer service](scripts/fork/personas/README.md).

**Cloud workspaces (opt in)**
- Open the workspace menu in a Git project to choose Local, New worktree or Cloud sandbox.
  Cloud requires this fork's native gateway and a separately installed terminal provider
  mapping that project to a repository and base branch. The stock gateway does not expose
  these methods. Updating the renderer alone leaves Cloud unavailable, not redirected to Local.
- A cloud chat uses its own remote checkout for terminal and file tools, Files, Review and Ship.
  The Mac folder identifies the project; local edits are not uploaded. Other tools and the
  gateway still run where configured. This is not isolation for the entire agent.
- Cloud Ship requires the gateway's GitHub CLI to verify classic branch protection on the
  base: no force pushes or deletions, enforced for administrators too. If that proof is
  unavailable, Ship stops before committing or pushing. It never changes repository settings.
- Starting work can incur charges. Usage shows reservations, not an invoice. Pause from
  **Cloud workspace** when done. Settling requests a pause for an attached session; a cold
  session relies on the provider's idle timeout. Neither deletes the disk. Retirement requires
  a provider that can verify and atomically retire the same paused disk. Back up work outside the merged revision
  before confirming deletion; paused disks can still cost money.

**Triage (Settle and Snooze)**
- Settle a chat when you're done with it, or Snooze it until later. Agents can be settled into a
  quiet line in the sidebar.
- Settling the chat you're in moves you to the next Inbox card.

**Inbox view**
- A T3-style Inbox in the redesigned sidebar: a fixed card order that never reshuffles on its own.
- ⌘1–9 opens the Nth card.
- Unsent new chats become draft cards.
- Bot Chats triage like any other chat.

**Chat menu (right-click or ⋯, after T3's thread menu)**
- Find in chat, Settle and Snooze on top; Regenerate title right after Rename.
- Copy ▸ path, branch, the chat as Markdown, its ID; New chat on <branch>; Continue with ▸ <agent>.
- Auto-settle ▸ Follow settings / Never: a chat set to Never is never settled automatically (when
  its PR merges or closes). Kept on the session row where the backend has `auto_settle`, else on
  this machine.
- Mark as unread waits for a finished reply; Archive is held while a chat runs.
- Shift+F10 or the Menu key opens a chat's menu from the keyboard.

**Single-chat mode**
- No tab strip by default: the sidebar is the one list of chats.
- Settings → Tab Strip brings upstream's tabs back.

**New chat landing**
- The heading names the project, and you can change the project from it.
- Clone a repo from GitHub.
- Under the composer: the folder, the branch and the approval mode.

**Upstream sync**
- A daily job, plus a status bar button, merges NousResearch's latest into the fork, checks it, and
  asks before applying. See "Staying current with upstream" below.

**Parallel worktree chats**
- Each new chat chooses **Local** (this checkout) or **New worktree**. With New worktree, the chat
  gets its own folder `<repo>/.worktrees/hermes-<id>` on its own branch `hermes/<id>` before its
  first turn, so parallel chats never share a checkout.
- The choice is remembered per project. In worktree mode, the branch pill picks the base branch.
- `.worktreeinclude` files are copied in (folders are symlinked), e.g. `.env` and `node_modules`.
- A lock keeps the stale-worktree sweep away from a tree while a chat with history uses it.
- Deleting a chat removes its worktree if the tree is clean and no other chat uses it. The branch
  and its commits are kept.
- **Same prompt, several models** (after T3 Code): the compare pill under a new chat's composer adds
  up to three more models. Sending starts one chat per model with the same first message, each in
  its own worktree in a git folder. The current model's chat opens; the others start in the
  background, and each Inbox card names its model. A model that fails says so in a toast.

**Ship control (commit, push, PR, merge)**
- A git button in the chat header always names the next step for the chat's checkout:
  Commit, push & PR → Push & create PR → Pull → Merge PR #n → Clean up.
- One click commits with a drafted message, pushes, and opens a PR with a drafted title and body.
- Pushing to the default branch asks first and offers a feature branch instead.
- A PR chip with a live CI dot opens the PR's checks, review state and conflicts.
- Merge deletes the branch on GitHub and can settle the chat and remove its worktree.
- Inbox cards show each chat's PR with the same CI dot. Needs `gh auth login` for PRs.
- For this fork's own hooks, opt in once in a trusted clone with
  `git config --local hermes.isolatedHooks true`. Desktop doesn't inherit a terminal's
  activation. If either development root is missing, matched Lefthook jobs use the
  worktree's Git directory for a private PM home and the clone's Git directory for
  cached tools. The first run can download dependencies. Checks still block on failure.
  Explicit pairs of `HERMES_HOME` and `HERMES_RUNTIME_DIR` take precedence. Turn it off
  with `git config --local --unset hermes.isolatedHooks`.

**Terminal drawer (after T3 Code)**
- The chat bar's bottom-panel button, right beside the right-panel one, opens the terminal in a drawer
  under the chat; the right panel keeps its own column. Ctrl+` and ⌘K "Toggle terminal" do the same.
- Each chat remembers whether its drawer was open. Drag the sash to resize it. A terminal showing
  as a right-panel tab comes down into the drawer when you press the button.
- The status bar's corner button is gone: open or close the bar from the chat bar's View ⌄ menu
  (or its keybind / ⌘K); while open, the chevron at its end collapses it.

**App icon**
- The macOS icon is the fork's own manga artwork (`assets/fork-app-icon.png`). To change it, replace
  that square image and run `scripts/fork/app-icon.py` with a Hermes runtime Python. It writes the dev
  Dock icon, `icon.icns` and the macOS 26 `icon.icon` package. Rerun it after upstream's
  `scripts/generate_icons.py`, which puts the Nous girl back.

## Branches

- `main`: upstream `main` plus every fork feature. This is what to build from.
- `feat/*`: work in progress. Each one merges into `main` when it's done.

## Staying current with upstream

Upstream moves fast (hundreds of commits a day). `scripts/fork/upstream-sync.mjs` brings it in
without risking your checkout:

```sh
node scripts/fork/upstream-sync.mjs status --fetch   # how far GitHub's main trails upstream
node scripts/fork/upstream-sync.mjs trial            # merge upstream/main onto origin/main in .worktrees/upstream-sync
node scripts/fork/upstream-sync.mjs verify           # install, typecheck, code checks, fork Python tests, desktop tests
node scripts/fork/upstream-sync.mjs visual           # screenshots of the fork's UI before and after the merge
node scripts/fork/upstream-sync.mjs apply            # push the merge to GitHub's main, then update local main and the checkout
node scripts/fork/upstream-sync.mjs clean            # drop the trial instead
```

- The merge is built on GitHub's `main` (`origin/main`), not your local `main`: fork PRs merge on
  GitHub, so the local copy is often behind. `trial` refuses while your local `main` has commits
  GitHub doesn't (push them or move them to a branch first). When GitHub's `main` moves on after a
  trial, the next `trial` merges it into the sync branch, keeping the fixes and conflict resolutions
  already committed there.
- `verify` re-runs any failing test file on its own first: one that passes then (a crashed worker,
  a timing race under load) is listed as flaky and doesn't block. The rest are re-run on plain
  upstream; files that fail there too count as upstream's, not the fork's, and don't block the
  merge either. A test worker that goes quiet for five minutes is killed and its file counts as
  failed (`scripts/fork/stall-guard.mjs`).
- `apply` refuses unless `verify` came out green and GitHub's `main` hasn't moved since the trial
  (rerun `trial` and `verify` then). It pushes first, so a rejected push changes nothing locally.
  git won't overwrite uncommitted work, and a feature branch with its own commits is left for you
  to merge `main` into.
- `visual` catches what tests can't: the merge quietly restyling the fork's UI (upstream renames a
  class the fork's CSS targets, moves a region, drops a font). It opens the same screens (new chat,
  a chat, Inbox, Usage, Computer, Settings) in hidden previews of GitHub's `main` and of the merge
  (`scripts/fork/visual-check.mjs`) and reports `same`, `changed` or `broken`, with base,
  candidate and diff screenshots in `.git/fork-sync/visual/report.html`. It never blocks `apply`:
  the verdict and pictures are for you to judge on the card.
- Tests: `tests-js/fork-upstream-sync.test.mjs` runs the script against throwaway repos.
- Pushing an upstream merge needs the `workflow` scope on your GitHub token, because upstream edits
  `.github/workflows`: `gh auth refresh -h github.com -s workflow`.

**Daily job.** A Hermes scheduled job named `Fork: upstream sync` runs trial, verify and visual
every morning. It fixes small breakages in fork code on the sync branch and files one Inbox card:
what's new, the check results, the visual verdict with screenshots of anything that changed, and any
fixes it made. Reply **merge** on the card to apply. If upstream has nothing new, it stays silent.

**Rail button (dev runs only).** A row at the foot of the redesigned rail, above Settings, shows
`Upstream · N` while GitHub's `main` is behind; click it to run the job now. While the job runs it reads
`Syncing upstream…`, then `Upstream ready` or `Upstream needs a look`; click either to open the
card. After a merge that changed the main process or dependencies, `Restart to apply` restarts the
dev app on the new code. With nothing to do, the row disappears. The same item goes on the status
bar when it's open. Code: `src/app/fork/` and `electron/fork-sync.ts`.

## Running the desktop app from source

See [`apps/desktop/README.md`](apps/desktop/README.md) and [`apps/desktop/BUILDING.md`](apps/desktop/BUILDING.md).
You can run a dev build next to an installed Hermes Agent app. Give it its own user-data
directory so the two don't share settings:

```sh
pnpm install --frozen-lockfile
cd apps/desktop
HERMES_DESKTOP_USER_DATA_DIR=$HOME/.hermes-dev-userdata pnpm run dev
```

## Hermes Dev (macOS)

This snapshot uses the official Electron 44.13.0 macOS archive for both the main app and previews.
The installer verifies the architecture-specific SHA-256 before extraction. It requires network
access to GitHub when rebuilding either bundle. There is no fallback to the npm runtime.
The source archive excludes Nix packaging. Only the macOS launcher below is supported.

One app for the fork, next to the official **Hermes Agent**: `/Applications/Hermes Dev.app`, with
the fork's icon in the Dock, ⌘Tab and Spotlight. It runs a production build of this checkout and
keeps itself current. Set it up once from the checkout (the official app supplies node, pnpm and the agent
runtime):

```sh
pnpm install --frozen-lockfile
node scripts/fork/dev-app.mjs install
```

- **Debugging.** The main Hermes Dev window disables remote debugging by default. Only use
  `node scripts/fork/dev-app.mjs install --enable-cdp` on a trusted development machine. This
  grants local debugging clients access to the running app on port 9333. Run the install command
  again without the flag to disable it. Explicit worktree previews still use CDP.
- **What it runs.** The checkout's `main`. Every 5 minutes an updater (a LaunchAgent) fast-forwards
  it to GitHub's `main`, where fork PRs merge. It never moves another branch, drops local commits or
  overwrites uncommitted edits: it skips and says why in `status`.
- **Restarts.** Renderer changes need a restart too, unless you used `start --dev` for hot reload.
  The updater waits while Hermes Dev is in front, and the rail's `Restart to apply` lets you choose
  when to restart. The updater stays a background job. Each app launch uses a separate, one-shot
  interactive `launchd` job so Electron never inherits the updater's CPU and I/O limits. Quitting
  removes that job; it doesn't start the app at login.
- **The app's Update button** runs this same updater right away and restarts the window when the
  update needs a restart. It never runs `hermes update` on the checkout: that command moves the
  checkout outside the dev app's updater and prunes `apps/desktop/node_modules`. If something does
  prune them anyway, `start` and `update` reinstall them. Preview windows never update.
- **Data.** It shares the official app's Hermes home (chats, profiles, gateway) and keeps its own
  window settings in `~/Library/Application Support/Hermes Dev`, with its logs and state.
- **Other branches.** `node scripts/fork/dev-app.mjs preview <worktree>` runs a chat's worktree for
  a live check without a second app: no Dock icon, a window that never shows or takes focus but
  answers CDP (the command prints its port), and it quits by itself after `--minutes` (default 20).
  `preview-stop <worktree>` ends it sooner.
- Also: `start`, `stop`, `restart`, `status`, `update`, `uninstall` (keeps the settings).

## Distribution notes

- The license stays MIT. Nous Research's copyright notice stays in `LICENSE`, and fork changes
  carry the same license.
- A build you distribute must use your own OAuth client IDs (for example Google), not Nous
  Research's.
- "Hermes" and "Nous Research" are their names. Don't present a build of this fork as an official
  Nous release.
