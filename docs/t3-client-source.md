# T3 client source in Hermes Desktop

The renderer adapter is `apps/desktop/src/app/fork/t3-client/index.ts`. It imports selected T3 Code client source at runtime; it does not launch a T3 app, embed its UI or speak MCP. The pin is [pingdotgg/t3code at e6d44cecc241c56f43027fdae2b35973043fbccb](https://github.com/pingdotgg/t3code/tree/e6d44cecc241c56f43027fdae2b35973043fbccb). The checked-in source builds without a T3 checkout or an npm release of the private `@t3tools/client-runtime` workspace.

This adapter is the presentation library. The [connected Inbox](t3-inbox.md) uses it in `apps/desktop/src/app/fork/work-threads/t3-inbox.tsx` and `t3-review.tsx`. **T3 owns the work.** `session.t3` supplies validated snapshots for the selected owner, environment and thread. Reconcile with the server after reconnect; do not infer completion, permission, run identity, queue position or Inbox filing from a display value. Hermes owns routing, personal chat, integrations, Inbox policy, translated labels and portal controls. No tokens, transport, persistence, replica store or command dispatch belong in this adapter.

## Portal handoff

Import from `@/app/fork/t3-client`, not `upstream/`. For example, with a gateway-provided summary and an already public progress message:

```ts
import { isT3ProtocolCompatible, t3ProgressPreview, t3ThreadStatus } from '@/app/fork/t3-client'

const supported = isT3ProtocolCompatible(orchestrationProtocolVersion)
const badge = supported ? t3ThreadStatus(summary) : 'unsupported'
const preview = supported && publicProgress ? t3ProgressPreview(publicProgress) : ''
```

- `isT3ProtocolCompatible(version: unknown)` checks the numeric **orchestration** protocol from the environment descriptor against the pinned contracts constant (`2`), not a package version or an MCP version. Missing or different versions do not match. Pass the value verified by the gateway, not a hardcoded fallback. The gateway must still check capabilities, permissions and wire shapes independently.
- `t3ThreadStatus(summary: T3ThreadSummary)` takes `status` (a T3 run status or `idle`). Preserve `latestRunId` (null for no run), `activityRunStatus`, `lastErrorClass`, `blockedOnThreadWait`, `connectionPhase`, `remoteWorking`, `pendingBackgroundTasks`, `pendingGuestMessageCount` and `pendingSubagentRequest` when available. A bare `idle` means no run; `idle` with a run ID or awaited work can show `waiting`.
  - From a V2 shell pass `pendingRuntimeRequest: { kind }` or `null`, not request contents. `user_input` is input, `auth_refresh` is not a prompt. Alternatively supply the gateway's `hasPendingApprovals` and `hasPendingUserInput` flags. A flattened list/detail's `waitingForInput` or positive `pendingRequestCount` is a generic input hint only when both `pendingRuntimeRequest` and `hasPendingUserInput` are absent. Never enable an action based on a count or badge.
  - The badge is `approval`, `input`, `request`, `connecting`, `reconnecting`, `offline`, `preparing`, `working`, `waiting`, `failed`, `limited`, `ready` or `unsupported` (unknown status or request kind). `ready` includes interrupted and cancelled; retain the server outcome separately. A queued run can have a `working` badge; this is not proof it started.
- `t3ProgressPreview(markdown: string)` formats an **already user-visible** progress or assistant update as a single plain-text line. It does not select messages or redact data. Never feed private reasoning, credentials or arbitrary tool payloads to it. Render the result as text, not HTML.
- `t3TurnDiffSections({ diff, repositories? }, rootName)` accepts a checkpoint patch and optional `{ name, repositoryPath, relativePath, diff }[]`. Use the project's display name for `rootName`. Sections have `key`, `name`, `repositoryPath` (null for root), `relativePath`, `diff` and `truncated`. Keep truncation visible. These paths are display metadata, not authority to open files.
- `orderT3ReviewFiles(files)` returns the original objects in T3 review order. `T3ReviewFile` requires `path`; optional `additionLines` and `deletionLines` from an existing parser allow import-aware ordering. Metadata alone gives tier and directory ordering. Call per repository on changed data, not per streamed token. Duplicate paths can represent distinct changes: do not key rows by path alone.

## Reuse boundary

All generated modules below live beside the adapter in `upstream/`. `shapes.ts` supplies only the fields the extracted functions read. No Effect implementation or mock provider is substituted.

| Runtime import | Source and adaptation |
| --- | --- |
| `status.generated.ts` | `packages/client-runtime/src/state/threadStatus.ts` (`resolveThreadListStatus`, `resolveThreadRequest`), `state/threadShell.ts` (expose `requestOf`), `state/models.ts` (activity and connection selectors, `shellRuntime`), `connection/presentation.ts` phase type and `packages/shared/src/orchestrationV2PendingBackgroundWork.ts`. The extractor keeps `shellRuntime`'s decisions and projects its final return object to `status` and `lastErrorClass`, avoiding provider metadata and decoded Effect dates. The adapter handles flattened activity and coarse hints from `packages/contracts/src/orchestratorMcp.ts`. Contracts `environment.ts`, `orchestrationV2.ts` and `providerPolicy.ts` supply the protocol, run statuses and allowed request kinds. |
| `progress.generated.ts` | The same `liveThoughtLine(sliceThoughtPreviewSource(...))` composition as T3's `TimelineWorkGroupRows.tsx`, using client-runtime `work-log/presentation.ts`, web `components/chat/TimelineWorkEntryRow.logic.ts` and shared `assistantCitations.ts`. Bounded lookahead avoids splitting a surrogate pair; the formatter preserves globstars and handles nested link destinations and CJK punctuation. |
| `checkpoint.generated.ts` | Client-runtime `state/threadRepositories.ts` groups patches with `turnDiffSections` as in web `DiffPanel.tsx`. The adapter applies the contracts `checkpointDiff.ts` truncation marker to each patch, not just the last in a concatenated view. |
| `diffFileOrder.generated.ts` | Byte-for-byte client-runtime `src/diffFileOrder.ts` as used in web `PullRequestCodeTab.tsx` and `DiffFileTree.tsx`. No local dependency sorter. |
| `DiffStatLabel.generated.tsx` | `formatCompactDiffCount` and `DiffStatLabel` from `apps/web/src/components/chat/DiffStatLabel.tsx`, exported by the adapter as `T3DiffStatLabel` for each file in the repository review. |

The private package's `connection/`, `rpc/client.ts`, `operations/commands.ts` and `state/review.ts` depend on T3's environment supervisor, authenticated Effect RPC sessions, reactive atoms and workspace contracts. Importing them wholesale would give the renderer a second transport and ownership model. `QueuedRunsControl.tsx`, `queuedRunEdit.ts` and `state/threadWorkflows.ts` require the full run/message projection for queue filtering, editing and promotion; `recentRuns` is not that projection. `work-log/threadFeed.ts` requires structured turn items. `useWorktreeSetup.ts` and `worktreeSetup.ts` reconcile live and recorded setup snapshots with dated messages and runs. Do not fabricate these inputs from summary text. Use the gateway for real operations and the existing Hermes design system for rendering; extend the pin only for a concrete consumer with the required fields.

## Verify and upgrade

From the Hermes root, with the repo's Node 26 and pnpm 12:

```sh
pnpm install --frozen-lockfile
node scripts/fork/t3-client-source.mjs --check
node --test scripts/fork/t3-client-source.test.mjs
pnpm --dir apps/desktop exec vitest run src/app/fork/t3-client
pnpm --dir apps/desktop run typecheck
pnpm --dir apps/desktop exec oxlint src/app/fork/t3-client
pnpm exec oxlint scripts/fork/t3-client-*.mjs
```

`--check` compares the entire generated directory, including the MIT notice, to `scripts/fork/t3-client-lock.json` (revision and SHA-256 per file). This detects local drift, not the authenticity of a changed lock. With a local T3 checkout at the pin, use `node scripts/fork/t3-client-source.mjs --check /path/to/t3code` to independently regenerate in memory and compare. The script checks HEAD and reads pinned Git blobs, not working copies. It never installs or runs the other app. The Node tests also exercise a wrong checkout and a minified Vite build. Vitest exercises the public adapter, not mocks. Desktop typechecking includes generated TS and checks the exhaustive run-status and request-kind cases.

To upgrade separately from Hermes, review the candidate revision, license, contract fields, selector dependencies and server compatibility. Update `revision` in `scripts/fork/t3-client-source.mjs` to the reviewed full commit, then run `node scripts/fork/t3-client-source.mjs --write /path/to/t3code` with that checkout at the exact revision. Review the generated diff and lock; adapt the named extraction list or the narrow shapes rather than editing generated code. Update the link above, rerun both checks and the tests, then verify the gateway/portal against a compatible server separately before rollout. A protocol change requires explicit review, not just a new hash.

T3 Code copyright (c) 2026 T3 Tools Inc., [MIT license](../apps/desktop/src/app/fork/t3-client/upstream/LICENSE.txt). The adapter imports the unmodified notice with `?url&no-inline` so Vite emits it even when minification drops legal comments. Keep that asset in distributions containing the adapter.
