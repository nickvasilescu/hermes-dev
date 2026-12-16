"""Shared method names whose canonical session wire differs from standalone serve.

Reuse upstream authority-only value shapes; these overrides do not widen METHODS.
"""
from typing import Literal

from pydantic import Field, RootModel, model_validator

from .base import JsonValue, Params, Result
from .common import CanonicalClientIdentity, LinkedPr, ProfileParams, TranscriptMessage
from .connectors_operation import ConnectionRequestPayload
from .sessions import OpenRequestEntry, TodoState
from .canonical import (AdmissionStatus, CanonicalClientLabel, CanonicalSessionRef, PromptResponseResult,
                        SessionInventoryFields)
from .registry import canonical_method


class CanonicalSessionParams(ProfileParams):
    session_id: str


class CanonicalCreateParams(ProfileParams):
    request_id: str | None = None
    # Echo a complete workspace.targets selection, or omit all three for the profile's terminal.
    execution_target: str | None = None
    execution_repository: str | None = None
    execution_base: str | None = None
    source: Literal['cli', 'tui', 'gui', 'acp', 'tool', 'oneshot'] = 'cli'
    cwd: str | None = None
    # The sessions-row ``cwd`` when it differs from the execution ``cwd`` (the classic CLI records
    # main's stamp: the launch dir, ``""`` = none); ``cwd`` stays where the tools run.
    row_cwd: str | None = None
    # Explicit project id stamped on the new sessions row (row metadata only; never enters policy/prompt).
    project_id: str | None = None
    model: str | None = None
    provider: str | None = None
    base_url: str | None = None
    api_key: str | None = None
    toolsets: list[str] | None = None
    reasoning: str | None = None
    max_turns: int | str | None = None
    ignore_rules: bool = False
    yolo: bool = False
    safe_mode: bool = False
    ignore_user_config: bool = False
    skills: list[str] | None = None
    checkpoints: bool = False
    accept_hooks: bool = False
    pass_session_id: bool = False
    editor: dict[str, JsonValue] | None = None
    title: str | None = None
    hidden: bool = False
    follow_profile_config: bool | None = None
    service_tier: str | None = None
    cwd_explicit: bool | None = None
    # Wall-clock budget per run in seconds (the classic CLI's `--run-budget`).
    run_budget: float | None = None
    # The classic CLI's `-v`: the session agent's status lines are not quieted.
    verbose: bool = False
    # A shell-launched client's allowlisted environment (HERMES_* behaviour values, toolchain PATH/venv),
    # applied to this session only; never echoed in ``launch_request``.
    client_env: dict[str, str] | None = None
    # The creating client's self-declared label, echoed as ``session.info.client``; no policy reads it.
    client: CanonicalClientIdentity | None = None

    @model_validator(mode='after')
    def complete_workspace_selection(self):
        # Reject stray mapping fields before a titled create can resolve an existing local chat.
        fields = {'execution_target', 'execution_repository', 'execution_base'}
        if self.model_fields_set & fields and not fields <= self.model_fields_set:
            raise ValueError('an execution target requires its repository and base')
        return self


class CanonicalResumeParams(ProfileParams):
    session_id: str = ''
    title: str | None = None
    # Bare `-c` / `--resume latest`: the owner resolves the most recent session of this surface
    # family (``workspace`` = the caller's git root / cwd, tried first).
    latest: Literal['cli', 'tui'] | None = None
    workspace: str | None = None
    source: str | None = None
    editor: dict[str, JsonValue] | None = None
    # Re-supplies a launch-only key a restart revoked; never durable, must match the launch's.
    api_key: str | None = None
    defer_history: bool = False
    omit_messages: bool = False
    cols: int | None = None
    # A renderer (the Ink TUI) asks for main's display projection of the same rows
    # (``tui_gateway.session_history._history_to_messages``) as ``display_messages``.
    display_projection: bool = False


class CanonicalSessionHandle(Result):
    ref: CanonicalSessionRef
    instance_id: str
    authority_epoch: int
    revision: int
    execution_generation: int
    execution_state: Literal['idle', 'running', 'waiting', 'unknown', 'terminal']


class CanonicalPendingAdmission(AdmissionStatus):
    input_id: str
    text: str
    # The queued-row verbs the owner serves for this row: ``steer`` (``prompt.steer_queued``) and
    # ``replace`` (``prompt.replace_queued``). Absent from an owner that predates them.
    controls: list[Literal['steer', 'replace']] | None = None
    # A queued admission in transfer to the running turn (``prompt.steer_queued``): listed ``started``
    # until that turn settles it, but it returns to ``queued`` if its text never reached the turn, so a
    # client keeps it at its queued rank. Absent from an owner that predates it.
    steering: bool | None = None
    # The label the submitting connection announced (attribution only), and whether the gateway admitted
    # it for an automation: a viewer that did not send the turn shows where it came from. Absent from an
    # owner that predates them.
    client: CanonicalClientLabel | None = None
    automation: bool | None = None
    #: ``hidden``: model-facing text (a widget intent, a goal control) no client shows as a user bubble.
    display_kind: Literal['hidden'] | None = None


class CanonicalPendingPrompt(Result):
    kind: Literal['approval', 'clarify']
    prompt_id: str
    execution_generation: int
    choices: list[str]
    command: str | None = None
    description: str | None = None
    edit: dict[str, JsonValue] | None = None
    question: str | None = None
    multi_select: bool | None = None
    # Local viewer turns: the seconds the gateway waits before it gives up on this prompt.
    timeout_s: int | None = None


class CanonicalSnapshotInfo(SessionInventoryFields):
    desktop_protocol: Literal['hermes-gateway-v1']
    source: str | None = None
    model: str | None = None
    lazy: bool | None = None
    profile_id: str | None = None
    profile_name: str | None = None
    cwd: str | None = None
    # The session's frozen terminal backend (``local``, ``docker``, ``ssh``, ...), as the dashboard reports it.
    terminal_backend: str | None = None
    edit_approval_policy: Literal['ask', 'workspace_session', 'session'] | None = None
    launch_request: dict[str, JsonValue] | None = None
    # ``session.info``'s ``client``: create and resume return the same projection.
    client: CanonicalClientLabel | None = None
    reasoning_effort: str | None = None
    reasoning_effort_wire: str | None = None
    service_tier: str | None = None
    fast: bool | None = None
    title: str | None = None
    # SQLite stores 0/1; the wire is a JSON boolean so Desktop's ``archived === true`` probe matches.
    archived: bool | None = None
    started_at: float | None = None
    last_active_at: float | None = None
    yolo: bool | None = None
    # The owning profile's ``approvals.mode`` (manual / smart / off). Absent from an owner that predates it.
    approval_mode: str | None = None
    api_mode: str | None = None
    tool_count: int | None = None
    credential_hint: str | None = None
    # ``session.info``'s session-start notice: ``session.create`` returns the same projection.
    config_warning: str | None = None


class CanonicalSnapshot(Result):
    session_id: str
    stored_session_id: str
    messages: list[TranscriptMessage]
    # True when the resume asked ``omit_messages``: ``messages`` is empty and the client pages the transcript.
    messages_omitted: bool | None = None
    # Present only when ``display_projection`` was asked: the rows as main's TUI rendered them.
    display_messages: list[TranscriptMessage] | None = None
    message_count: int
    running: bool
    authority_epoch: int
    replay_epoch: str
    last_sequence: int
    subscription_id: str
    revision: int
    execution_generation: int
    pending: list[CanonicalPendingAdmission]
    # A person's Stop holds the queued rows (``session.interrupt hold_queue``). Absent from an owner
    # that predates the hold, whose clients must not send ``hold_queue``.
    queue_held: bool | None = None
    prompts: list[CanonicalPendingPrompt]
    info: CanonicalSnapshotInfo
    # The open ``manage_connections`` card, so a resume restores it while the tool waits.
    pending_connection: ConnectionRequestPayload | None = None
    # The session's todo snapshot (its transcript's newest todo result); null when it has none.
    todo_state: TodoState | None = None
    # The owner's server→client requests still unanswered (``session_server_requests.open_requests``).
    open_requests: list[OpenRequestEntry] | None = None


class CanonicalListParams(ProfileParams):
    scope: Literal['live', 'stored'] = 'live'
    limit: int = 200
    title: str | None = None
    include_hidden: bool = False
    # Only conversations of this folder, judged on each conversation's first row by the classic CLI's
    # ``hermes -c`` rule (``persistence.conversation.sessions.workspace_key``): its git repo root equals this, or
    # (no root recorded) its cwd is this folder or under it. Pass the caller's repo root (else its cwd).
    workspace: str | None = None
    # Each row also carries the picker fields below (off by default: a live-list poll does not pay for them).
    picker: bool = False
    # Stored scope only. ``query``: conversations whose title or id contains this text (1-200 characters).
    # ``cursor``: an earlier stored page's ``next_cursor``, valid only with that page's ``workspace``,
    # ``query`` and ``include_hidden``.
    query: str | None = None
    cursor: str | None = None


class CanonicalSessionListRow(Result):
    session_id: str
    id: str
    title: str
    source: str | None
    started_at: float | None
    message_count: int
    running: bool
    model: str | None = None
    resolved_id: str | None = None
    root_title: str | None = None
    # Picker fields, only with ``picker: true`` (``gateway/session_picker_fields.py``). From the
    # conversation's first row: ``cwd`` and ``workspace`` (its ``workspace_key``, the row the filter
    # reads). From its current segment (the compression tip, as the stored listing projects it): the
    # first prompt there (``preview``), the newest reply (``last_reply``, shortened as ``preview`` is;
    # a compaction handoff is no reply), ``git_branch``, ``last_active_at`` and ``pinned``.
    preview: str | None = None
    last_reply: str | None = None
    cwd: str | None = None
    git_branch: str | None = None
    workspace: str | None = None
    last_active_at: float | None = None
    pinned: bool | None = None


class CanonicalListResult(Result):
    sessions: list[CanonicalSessionListRow]
    scope: Literal['stored', 'live']
    # Stored scope: null once the listing is exhausted (a last page may be empty). Live scope: absent.
    next_cursor: str | None = None


class CanonicalAttachment(Params):
    path: str
    mime: str


class CanonicalTurnAuthor(Params):
    id: str | None = None
    name: str | None = None
    is_bot: bool = False
    origin: str | None = None


class CanonicalModelOverride(Params):
    model: str
    provider: str | None = None
    # ``/model B --once --reasoning X``: this admission alone runs level X. The owner refuses a level
    # ``parse_reasoning_effort`` cannot read (``gateway/session_cli_turn.py``).
    reasoning: str | None = None


class CanonicalSubmitParams(CanonicalSessionParams):
    text: str
    submission_id: str | None = None
    input_id: str | None = None
    queued: bool = False
    attachments: list[CanonicalAttachment] | None = None
    finite: bool = False
    unattended: bool = False
    # A Hermes turn ran this finite submitter (``agent.turn_lineage``). It only removes trust (no
    # remote repository writes under ``single_query_mode: deny``); ``false`` is the same as omitting it.
    hermes_launched: bool = False
    surface: str | None = None
    voice_context: str | None = None
    interrupted: bool = False
    voice_turn: bool = False
    # Desktop composer presentation, committed per admission (``display_v1``): a hidden widget
    # intent persists ``display_kind=hidden`` (never a user bubble); a large paste's preview is
    # titler input only, never model input.
    display_kind: Literal['hidden'] | None = None
    title_preview: str | None = None
    # Classic CLI per-turn inputs, committed per admission (``cli_turn_v1``): who wrote the turn
    # (memory attribution only), the model-facing text when it differs from the persisted ``text``
    # (voice prefix, model-switch / skills-reload notes) and a one-turn ``/model --once`` override.
    turn_author: CanonicalTurnAuthor | None = None
    api_text: str | None = None
    model_override: CanonicalModelOverride | None = None
    # The submitter answers the clarify tool's whole batch in one ``clarify`` server request (main's
    # batch panel); without it the turn's viewers get one ``clarify.request`` card per question.
    clarify_batch: bool = False


class CanonicalVoiceStopped(Result):
    """A bare stop phrase typed while the session's voice chat is on: the chat ended, nothing was
    admitted (TUI-26)."""

    voice_stopped: Literal[True]


class CanonicalSubmitResult(RootModel):
    """``prompt.submit``: the admission receipt, or ``{voice_stopped: true}``."""

    root: AdmissionStatus | CanonicalVoiceStopped


class CanonicalSteerQueuedParams(CanonicalSessionParams):
    admission_id: str


class CanonicalReplaceQueuedParams(CanonicalSessionParams):
    """The edited prompt: admitted as a NEW admission (``submission_id``) at the FIFO tail."""

    admission_id: str
    submission_id: str
    text: str
    attachments: list[CanonicalAttachment] | None = None
    display_kind: Literal['hidden'] | None = None
    title_preview: str | None = None


class CanonicalControlParams(CanonicalSessionParams):
    execution_generation: int


class CanonicalInterruptParams(CanonicalControlParams):
    # A person's Stop: the input queued now stays queued until ``prompt.resume_queue`` or their next
    # ``prompt.submit`` (an interrupt that exists to reach the queue, like send-now, omits it).
    hold_queue: bool | None = None


class CanonicalCorrectionParams(CanonicalControlParams):
    text: str


class CanonicalCorrectionAck(Result):
    status: Literal['queued', 'redirected', 'rejected']
    text: str
    execution_generation: int
    authority_epoch: int
    # Only on a 'rejected' no agent ever saw (none was live): safe to admit as the next prompt. A plain
    # 'rejected' may follow delivery (a Codex steer whose ACK timed out), so clients never re-send it.
    delivered: Literal[False] | None = None


class CanonicalCorrectionResult(RootModel):
    """``session.steer`` / ``session.redirect``: the correction verdict, or ``{voice_stopped: true}``
    when the busy-time text was a bare stop phrase that ended the LOCAL voice chat."""

    root: CanonicalCorrectionAck | CanonicalVoiceStopped


class CanonicalApprovalParams(CanonicalControlParams):
    prompt_id: str
    choice: str


class CanonicalEventsParams(CanonicalSessionParams):
    last_sequence: int = 0
    last_seen: int = 0
    replay_epoch: str | None = None


class CanonicalReplayEvent(Result):
    type: str
    session_id: str
    payload: dict[str, JsonValue]
    replay_epoch: str
    seq: int
    authority_epoch: int | None = None
    execution_generation: int | None = None
    admission_id: str | None = None


class CanonicalEventsResult(Result):
    events: list[CanonicalReplayEvent]
    latest_seq: int
    last_sequence: int
    epoch: str
    replay_epoch: str
    truncated: bool
    snapshot_required: bool
    count: int
    open_requests: list[OpenRequestEntry] | None = None


for _name, _params, _result in (
    ('session.create', CanonicalCreateParams, CanonicalSnapshot),
    ('session.resume', CanonicalResumeParams, CanonicalSnapshot),
    ('session.list', CanonicalListParams, CanonicalListResult),
    ('session.interrupt', CanonicalInterruptParams, CanonicalSessionHandle),
    ('session.steer', CanonicalCorrectionParams, CanonicalCorrectionResult),
    ('session.redirect', CanonicalCorrectionParams, CanonicalCorrectionResult),
    ('session.events.since', CanonicalEventsParams, CanonicalEventsResult),
    ('prompt.submit', CanonicalSubmitParams, CanonicalSubmitResult),
    ('approval.respond', CanonicalApprovalParams, PromptResponseResult),
):
    canonical_method(_name, params=_params, result=_result)

canonical_method('prompt.steer_queued', params=CanonicalSteerQueuedParams, result=AdmissionStatus,
                 doc="Hand a still-queued admission's text to the running turn's agent as a steer. "
                     "The admission reads 'started' with that turn (pending snapshots mark it "
                     "'steering') and never runs on its own; it settles terminal 'steered' when the "
                     "turn completes with its text, else 'interrupted' (its completion frame says "
                     "'cancelled', as an interrupted turn's does); a text the turn never consumed "
                     "goes back to its queue place. "
                     "Refusals: admission_started, session_idle, steer_unavailable (no agent to take "
                     "it: the admission stays queued), unsupported_control, not_found.")
canonical_method('prompt.resume_queue', params=CanonicalSessionParams, result=CanonicalSessionHandle,
                 doc="Release the queued input a Stop held (session.interrupt hold_queue) and let the "
                     "FIFO run. A no-op when nothing is held.")
canonical_method('prompt.replace_queued', params=CanonicalReplaceQueuedParams, result=AdmissionStatus,
                 doc="Cancel a still-queued admission and admit the edited prompt as a new admission "
                     "at the back of the FIFO, in one write bound to the replaced admission. "
                     "Refusals: admission_started, admission_conflict (the submission_id replaced "
                     "another admission), queue_full, unsupported_control, not_found.")


class WorkspaceTargetParams(ProfileParams):
    cwd: str


class WorkspaceTarget(Result):
    backend: str
    label: str
    repository: str
    base: str


class WorkspaceTargetsResult(Result):
    targets: list[WorkspaceTarget]


class WorkspaceReservation(Result):
    backend: str
    label: str
    minutes: int
    daily_minutes: int
    estimated_usd: float


class WorkspaceUsageResult(Result):
    providers: list[WorkspaceReservation]


class WorkspaceEntry(Result):
    name: str
    path: str
    directory: bool


class WorkspaceParams(CanonicalSessionParams):
    action: Literal['status', 'pause', 'list', 'read', 'review', 'ship', 'preview', 'terminal_open',
                    'terminal_io', 'terminal_close', 'check_cleanup', 'retire']
    path: str | None = None
    port: int | None = None
    title: str | None = None
    revision: str | None = None
    sandbox_id: str | None = None
    text: str | None = None
    cursor: int | None = None
    cols: int | None = None
    rows: int | None = None
    terminal_id: str | None = None


class WorkspaceResult(Result):
    status: str | None = None
    branch: str | None = None
    repository: str | None = None
    base: str | None = None
    entries: list[WorkspaceEntry] | None = None
    text: str | None = None
    truncated: bool | None = None
    revision: str | None = None
    sandbox_id: str | None = None
    url: str | None = None
    exit_code: int | None = None
    cursor: int | None = None
    terminal_id: str | None = None


canonical_method('workspace.targets', params=WorkspaceTargetParams, result=WorkspaceTargetsResult,
                 doc='Eligible sandbox providers for this project. Native Desktop only; does not start compute.')
canonical_method('workspace.usage', params=ProfileParams, result=WorkspaceUsageResult,
                 doc='Today’s sandbox compute reservations for the owning profile, not invoiced usage.')
canonical_method('session.workspace', params=WorkspaceParams, result=WorkspaceResult,
                 doc='Control only the sandbox bound at chat creation. Requires the local Desktop owner.')


class WorkThread(Result):
    session_id: str
    profile: str
    title: str
    state: Literal['starting', 'queued', 'running', 'blocked', 'completed', 'failed', 'stopped', 'unknown', 'review', 'link']
    workspace: Literal['local', 'worktree', 'cloud']
    updated_at: float
    summary: str = ''
    reported: bool = False
    verified: bool = False
    receipt: str = ''
    requested: bool = False


class WorkThreadsResult(Result):
    threads: list[WorkThread]


canonical_method('session.work_threads', params=CanonicalSessionParams, result=WorkThreadsResult,
                 doc='Recent linked Inbox work for this Bot Chat. Native Desktop owner only.')


class T3Params(CanonicalSessionParams):
    environment: str = ''
    action: Literal['catalog', 'list', 'start', 'open', 'queue', 'steer', 'stop', 'resume', 'diff',
                    'approve', 'deny', 'answer', 'settle', 'unsettle', 'snooze', 'unsnooze']
    command_id: str = ''
    thread_id: str = ''
    run_id: str = ''
    request_id: str = ''
    title: str = ''
    task: str = ''
    project: str = ''
    workspace: str = ''
    provider: str = ''
    model: str = ''
    effort: str = ''
    answers: dict[str, str] | None = None


class T3Choice(Result):
    provider: str
    driver: str
    model: str
    effort: str


class T3Project(Result):
    id: str
    title: str


class T3Question(Result):
    id: str
    text: str
    options: list[str]
    custom: bool


class T3Request(Result):
    id: str
    kind: Literal['approval', 'question', 'computer']
    prompt: str
    questions: list[T3Question]
    binding: str | None = None


class T3Item(Result):
    id: str
    run_id: str | None
    kind: str
    text: str
    status: str


class T3Card(Result):
    thread_id: str
    run_id: str
    run_status: str
    has_pending_approval: bool
    has_pending_input: bool
    continuable: bool
    steerable: bool
    parent: str
    title: str
    project: str
    workspace: str
    provider: str
    model: str
    effort: str
    state: str
    updated: str
    created: str
    settled: bool
    snoozed: str
    resumable: bool
    queued: int
    items: list[T3Item]
    requests: list[T3Request]


class T3Repository(Result):
    name: str
    repositoryPath: str
    relativePath: str
    diff: str


class T3Result(Result):
    environment: str
    protocol: int
    repositories: list[T3Repository] | None = None
    incomplete: bool = False
    choices: list[T3Choice] | None = None
    projects: list[T3Project] | None = None
    threads: list[T3Card] | None = None
    thread: T3Card | None = None
    thread_id: str | None = None
    run_id: str | None = None
    status: str | None = None
    existing: bool = False
    diff: str | None = None


canonical_method('session.t3', params=T3Params, result=T3Result,
                 doc='Owner-bound supervised T3 Code Inbox. No Hermes worker session or generic RPC forwarding.')


class ComputerParams(CanonicalSessionParams):
    binding: str = ''
    action: Literal['view', 'watch', 'take', 'done', 'skip']
    id: str = ''
    thread_id: str = ''
    run_id: str = ''
    request_id: str = ''


class ComputerCard(Result):
    id: str
    status: Literal['unsupported', 'pending', 'controlling', 'skipped', 'done', 'interrupted']
    instruction: str
    computer: str
    mine: bool


class ComputerStream(Result):
    streamUrl: str
    grant: str


class ComputerResult(Result):
    card: ComputerCard | None = None
    stream: ComputerStream | None = None


canonical_method('session.computer', params=ComputerParams, result=ComputerResult,
                 doc='Native owner only. No user input, private entry, or general machine access.')


class SessionWorktree(Result):
    """One checkout a lane of the conversation worked in (``agent/session_worktrees.py``)."""

    path: str
    #: The branch checked out there now; None when HEAD is detached.
    branch: str | None = None
    #: The main checkout ``path`` is a linked worktree of (``path`` itself for a main checkout).
    repo: str
    #: The delegated child that worked there; None for the conversation itself.
    subagent_id: str | None = None
    goal: str | None = None


class SessionWorktreesResult(Result):
    worktrees: list[SessionWorktree] = Field(default_factory=list)


canonical_method("session.worktrees", params=CanonicalSessionParams, result=SessionWorktreesResult,
                 doc="The git checkouts this conversation and its subagents ran commands or edited files in, one row per "
                     "(folder, lane); folders that no longer exist are omitted.")


class SessionPrLinkParams(CanonicalSessionParams):
    """``link`` / ``unlink`` a pull request on the conversation, or start / stop ``watch``ing a linked
    one (``unwatch``). ``source`` says who linked it (Desktop's ship control sends ``ship``)."""

    action: Literal['link', 'unlink', 'watch', 'unwatch']
    repo: str
    number: int = Field(gt=0)
    url: str | None = None
    source: Literal['ship', 'manual'] = 'manual'


class SessionPrLinkResult(Result):
    linked_prs: list[LinkedPr] = Field(default_factory=list)


canonical_method("session.pr_link", params=SessionPrLinkParams, result=SessionPrLinkResult,
                 doc="Link or unlink a pull request on a conversation, or turn its PR watch on or off. Watching "
                     "wakes the agent on failed or passing checks, reviews and comments from others, merge "
                     "conflicts and merge/close. Refusals: not_found (no such session or link), invalid_params.")
