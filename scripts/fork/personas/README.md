# Computer · personal agents and CLI workers

The agent owns the request. A worker runs it. A model is a choice on that worker, not a property of the agent. The design follows pc.new's per-occupant credentials, observed activity, jobs and handoffs, without deploying its web dashboard, copying its state or requiring a Mac server.

A chat roster is not a Computer roster. Adding an agent here does not create a Hermes profile. An **active** agent made a tool call within the last minute. This is neither a persistent connection nor proof it owns the mouse. Jobs persist independently of the requesting client. `checkin` is self-reported. Orgo calls made outside this service aren't attributed. Screen reservations coordinate willing clients for 90 seconds; they never mint a grant or displace a person. The existing video and input relay remains separate.

## Private setup

Use a Linux account dedicated to this service, with Node 22.21 or later, Git, unprivileged user namespaces, and an up-to-date bubblewrap. Never run as root. The first run should use a disposable repository and the offline `check` worker. From the checkout:

```sh
BWRAP_PATH=/usr/bin/bwrap node --test scripts/fork/personas/*.test.mjs
umask 077
mkdir -p ~/.local/share/hermes-computer ~/.config/hermes-computer
install -m 600 scripts/fork/personas/*.mjs ~/.local/share/hermes-computer/
```

On Linux, create `~/.config/hermes-computer/service.json` (mode 0600). Replace the example UUID with the Computer page's exact target. Only add authorized trusted Git repositories. Use separate clones from your live deployment, and exclude secrets, production credentials and private build configuration from everything made accessible to a worker. Never reuse a project ID for a different repository while any grants or jobs remain.

```json
{
  "computerId": "aaaaaaaa-1111-2222-3333-444444444444",
  "bwrap": "/usr/bin/bwrap",
  "concurrency": 2,
  "timeoutMs": 3600000,
  "projects": [{"id": "sample", "name": "Sample", "path": "/srv/approved/sample"}],
  "workers": [
    {"id": "check", "name": "Git check", "kind": "check", "bin": "/usr/bin/git", "models": []},
    {"id": "codex", "name": "Codex", "kind": "codex", "bin": "/usr/local/bin/codex", "models": []},
    {"id": "claude", "name": "Claude Code", "kind": "claude", "bin": "/usr/local/bin/claude", "models": []},
    {"id": "gemini", "name": "Gemini CLI", "kind": "gemini", "bin": "/usr/local/bin/gemini", "models": []}
  ]
}
```

Worker kinds: `check`, `codex`, `claude`, `gemini`, `hermes`, `opencode`, `grok`. Configure only CLIs installed and authorized for this account. `models` lists extra permitted literal IDs for that CLI; empty or omitted job model selects the CLI default. A binary on disk isn't proof of account access, credits, model entitlement or support for a particular CLI version. Do not share a Hermes session token, a web login or an Orgo master key with a worker. Use dedicated, limited worker credentials; treat any credential available to code as readable by that code.

The sample intentionally supplies **no provider keys**. `check` runs a fixed offline Git status, regardless of the prompt. For a provider, set a worker-specific `env` object in the private Linux service file only, using a separate restricted key provisioned by your secret manager. Accepted names: Codex `CODEX_API_KEY` or `OPENAI_API_KEY`; Claude Code `ANTHROPIC_API_KEY`; Gemini `GEMINI_API_KEY` or `GOOGLE_API_KEY`; Grok `XAI_API_KEY`. OpenCode and Hermes accept a subset of provider keys including `OPENROUTER_API_KEY` (see `keys` in `runner.mjs`). No host home or interactive login is mounted. Use self-contained binaries or supported global npm installs, not home-dependent launchers. The worker must support noninteractive use and HTTPS proxying. Egress is limited to the configured provider addresses; that is not a billing limit or protection against sending source to that provider. Put hard spend limits on provider accounts, and apply OS CPU, process, memory and disk quotas on the worker account. Don't run untrusted repositories.

Run `node ~/.local/share/hermes-computer/main.mjs` under a service supervisor as the non-root account. Private by default: agent TCP on `127.0.0.1:19451`, owner socket `~/.local/state/hermes-computer/owner.sock` (0600), SQLite in its private parent. Neither a Hermes gateway restart nor a video relay change is needed. Stop this service with SIGTERM. Graceful shutdown stops workers. At restart interrupted and queued work fails closed instead of spending again; pending approvals remain. Worktrees are retained for review. Budget disk and remove old reviewed worktrees through Git, never while a job is live or a dependency is waiting. Back up SQLite with a consistent SQLite backup, not by copying just the main file while running.

On the Mac, create `~/.config/hermes-computer/connection.json` (mode 0600) with the **same** computer ID. Use a previously verified host with a pinned SSH host key, reachable privately. The agent token is not the SSH key. The Electron main process uses a fixed remote command and handles the one-time credential copy; the renderer never receives the bearer.

```json
{
  "computerId": "aaaaaaaa-1111-2222-3333-444444444444",
  "host": "computer.example.internal",
  "user": "worker",
  "identityFile": "/Users/me/.ssh/computer_ed25519"
}
```

The remote command expects `/usr/local/bin/node` and the installed `admin.mjs` relative to the remote user's home. The Unix socket is an **owner** interface; anyone with the same Unix user or root is an owner. Do not give external agents direct SSH, an owner shell, or broad Orgo credentials and expect this service to constrain them.

Pause sends a stop signal to the current worker process group, not every detached descendant. It is a convenience for the owner, not a security boundary. Use Stop or revoke the identity to terminate the sandbox, including descendants; a stopped run is not resumable. An inspection error is not equivalent to a clean tree. Retry inspection from job details rather than dispatching another paid run.

Before running a dependent job, an offline sandbox checks both the previous worktree and the new checkout. It rejects literal current worker credentials in paths or file content, symlinks, hard-linked files and special entries. A repository with these entries can run a standalone job but not a chain. Logs and previews mask exact configured values and discard incomplete records at size limits. These checks do not catch encoded or deliberately split secrets, previously removed keys or arbitrary sensitive data. Never trust a retained checkout with secrets, review artifacts before sharing them, and invalidate old keys at their provider before removing them from configuration.

## Storage and recovery

The owner snapshot prioritizes all open jobs and active grants, then fits recent history into a 200 KB response. It is not an archive. Settings are limited to 32 KiB serialized, active grants to 64 KiB in aggregate, and the roster to 32 non-revoked identities. The database retains the latest 2,000 events and 256 messages per sender; inbox reads return the latest 30. Each persona can retain 512 jobs, including cancelled requests. New submissions stop at the cap rather than unexpectedly losing worktree links or retry IDs. Back up the database and provision a fresh identity with separately reviewed grants before retiring a full one. Removing a worktree does not remove its job record.

If an older roster outgrows the snapshot, Desktop labels omitted access lists instead of treating them as empty permissions. Existing grants remain in force. Job supervision and revocation are still available, but Desktop cannot approve or launch work for an identity whose grants it cannot display. Reduce the roster by retiring unneeded identities and re-enrolling with narrower permissions.

For recovery from a partial revocation, open **Personas → Retry needed → Retry revocation**. This repeats `revoke` for the same ID. The private owner CLI accepts a single JSON object on stdin with `computerId`, `action` and `input` (for revoke, `{"id":"<persona-id>"}`). Check `snapshot` and verify no jobs for that identity remain pending, queued, running or paused. If storage is not writable, isolate the service and repair storage before restarting; a block held only in memory cannot survive a restart. Never run `create` or `rotate` from a logged terminal: their raw replies include the one-time credential.

## Agent connection

In Computer, add an agent, granting only the projects and workers it needs. After creation or rotation choose **Copy token** or (for published endpoints) **Copy MCP configuration** within 60 seconds, before leaving the dialog. Either consumes the same offer. The latter copies secret-bearing `mcpServers` JSON for compatible clients. Import privately, never into a shared file, chat or Orgo API key field. Otherwise configure the published URL with Streamable HTTP and the token as bearer auth. Use a separate identity per agent; verify with `desk_status`. The clipboard changes only on that separate click. Closing the dialog does not undo issuance. If you miss the one-time copy, rotate the credential and copy the replacement. Enroll it in the client's private secret settings, never a URL, prompt, issue or transcript. The service stores a digest. Rotate to invalidate an old credential. Revoke to invalidate it and cancel all open jobs for the agent. Clients must support authenticated Streamable HTTP MCP or HTTP POST with a bearer header. A vendor name alone does not prove support. On the same machine the private MCP address is `http://127.0.0.1:19451/mcp`.

For approved external access only, publish **the agent port only** using Orgo Public URLs with TLS, set `endpoint` to the exact returned HTTPS URL plus `/mcp` (for example `https://<assigned-host>.web.orgo.dev/mcp` or `https://<assigned-host>.orgo.dev/mcp`) in the service config, and start the service with `--public`. Both switches are required. Public mode accepts only authenticated MCP at `/mcp`, not REST. Restrict other network paths to this port; use an authenticated reverse proxy or private network instead where possible. No browser origins, URL credentials, broad shell, raw file API, arbitrary binary, admin actions or relay controls on this listener. The Orgo password interstitial needs a cookie in addition to agent authentication; don't assume every MCP client can supply it. Remove the mapping, remove `endpoint` and restart without `--public` to go private again.

- Call `desk_status` for your own project/worker/model IDs, `who_is_online` for peers and `inbox` for private messages. Use `checkin` to describe a task, ask a question or mark it done. Messages do not wake an external app.
- Call `job_start` with `project`, `worker`, `title`, `prompt`, and optionally `model`, stable `requestId` for retries and `after` for a prerequisite from the same persona/project. A persona cannot select a different identity. New external jobs need owner approval. A launch from Desktop is the owner's explicit dispatch on behalf of the selected agent; that agent can see its output.
- The owner reviews the prompt, project, model and worker in Computer **before approving**. Treat all messages, job titles, code, prompts and output as untrusted. No automatic push, PR, merge or deployment. `list_tasks`, `job_check`, `job_result` and `job_stop` only operate on the caller's work. Output is a bounded terminal tail, not an interactive shell. Don't send secrets; output and task text can be persisted and returned to the requester.
- `send_message`, `handoff_task` and `claim_task` coordinate work without transferring credentials or making somebody else's job readable. `request_screen` and `release_screen` are advisory only.
- Private loopback REST clients POST the same JSON arguments to `/v1/<tool-name>` with `Content-Type: application/json` and `Authorization: Bearer <agent-credential>`. Limits: 32 KiB request, 120 calls/minute per persona, 8 outstanding jobs per persona and 48 globally. Use a stable `requestId` and check status after a timeout instead of blindly repeating a submission.
