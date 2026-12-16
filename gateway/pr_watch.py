"""The gateway's PR watcher: one ticker per served profile authority (started beside the cron owner
binding in ``session_authority.initialize_session_authority``, cancelled with the authority's tasks).

Every :data:`~gateway.pr_watch_rules.POLL_SECONDS` it reads, with ``gh pr view --repo``, each open PR
linked to a conversation of this profile (``persistence/conversation/pr_links.py``):

* A watched PR's news (failed or passing checks, comments and reviews from others, conflicts,
  merge/close) is delivered into the conversation as a ``pr_watch`` producer wake, the admission path
  ``/loop`` ticks, Kanban wakes and cron results use. It runs a turn; it never stamps
  ``last_user_message_at`` (``gateway/session_user_sends.py``), so Desktop keeps a settled chat settled.
  The watch stops on merge/close, ``/watch off``, a settle or archive, :data:`WAKE_LIMIT` comment-only
  wakes in a row, or :data:`READ_FAILURE_LIMIT` failed reads in a row (T3 Code's rules).
* When every linked PR has merged or closed, the conversation settles server-side (works with every
  app closed) unless ``sessions.settle_on_pr_close`` is false, ``sessions.keep_chats_with_pr`` is
  true, the chat opted out (``auto_settle = 'never'``, Desktop's right-click → Auto-settle → Never),
  or it has a live turn, an open approval/clarify request, background work it waits on, or a PR it
  still watches. An opted-out chat's closure is not recorded as handled, so switching it back to
  Follow settings lets a later pass settle it while its PRs are still merged or closed.
* An unsettled, unlinked conversation on a branch with an open PR gets that PR linked (``branch``).

Profile scope: each pass reads config under ``session_authorities.owner_scope`` (the served profile's
home, secrets and terminal policy) and runs gh with that profile's child env, never ``os.environ``.
"""
from __future__ import annotations

import asyncio
import logging
import time
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any, Callable

from persistence.conversation import pr_links
from persistence.conversation.triage import SessionTriage
from persistence.core.errors import STORE_FAILURES, AuthorityRefusal

from gateway.pr_watch_rules import (POLL_SECONDS, READ_FAILURE_LIMIT, SettleRules, evaluate_watch,
                                    settle_verdict, wake_text)
from gateway.session_persistence import authority_persistence
from hermes_cli.web_git_ship import open_pr_for_branch, pr_watch_read

logger = logging.getLogger(__name__)

#: Branch auto-link looks at conversations active this recently, at most this many per pass, and
#: asks gh about one conversation's branch at most once per interval.
AUTO_LINK_WINDOW_SECONDS = 7 * 24 * 3600
AUTO_LINK_BATCH = 20
AUTO_LINK_RECHECK_SECONDS = 10 * 60


@dataclass(frozen=True)
class PassContext:
    """What one pass reads once under the profile's scope."""

    rules: SettleRules
    gh_env: dict | None
    home: Path


def session_blockers(authority, session_id: str, session_key: str) -> tuple[str, ...]:
    """What holds a conversation from settling on its own: a live turn or queued input, an open
    approval/clarify request, or background work (delegations, processes) it waits on."""
    from agent.subagents.background import has_live_for_session
    from gateway.session_server_requests import open_requests
    from gateway.session_viewer_close import _busy, _physical_target
    from terminal_backends.process_registry import process_registry
    live = authority.sessions.get(session_id)
    route = getattr(live, 'route', None) or session_key
    blockers = []
    if (live is not None and live.task is not None and not live.task.done()) or _busy(
            authority, session_id, _physical_target(authority, session_id)):
        blockers.append('turn')
    if live is not None and open_requests(live.event_stream, session_id):
        blockers.append('request')
    if has_live_for_session(session_key=route, parent_session_id=session_id) or (
            route and process_registry.has_active_for_session(route)):
        blockers.append('background')
    return tuple(blockers)


async def deliver_pr_wake(authority, session_id: str, text: str) -> bool:
    """Admit *text* into the conversation's FIFO as a ``pr_watch`` producer wake (a turn, viewer or
    not), on the route the conversation runs on: ``session_cron._admit_local_delivery``'s path."""
    from gateway.config import Platform
    from gateway.response_filters import INTERNAL_NOTIFICATION_DISPLAY_KIND
    from gateway.session_authorities import owner_scope
    from gateway.session_automation import admit_route_wake
    from gateway.session_local_recovery import local_adapter_map, restore_local_session
    with owner_scope(authority):
        live = authority.sessions.get(session_id)
        if live is None or live.source is None or live.source.platform == Platform.LOCAL:
            restore_local_session(authority, session_id)
        source = authority.sessions[session_id].source
        adapter = (local_adapter_map(authority)[Platform.LOCAL] if source.platform == Platform.LOCAL
                   else authority.runner._adapter_for_source(source))
        # Shown as a notification card (never as the person's bubble), like a background result.
        card = {'display_kind': INTERNAL_NOTIFICATION_DISPLAY_KIND, 'display_text': text.splitlines()[0][:200]}
        return await admit_route_wake(authority.runner, adapter, source, text, 'pr_watch', card)


def _conversation_links(row, raw):
    return pr_links.parse_linked_prs(raw, cloud_workspace=bool(row.get('cloud_workspace')))


@dataclass
class PrWatcher:
    """One profile's watcher. ``read`` / ``wake`` / ``branch_pr`` / ``blockers`` are seams for tests."""

    authority: Any
    read: Callable[..., dict] = pr_watch_read
    wake: Callable[..., Any] = deliver_pr_wake
    branch_pr: Callable[..., Any] = open_pr_for_branch
    blockers: Callable[[Any, str, str], tuple[str, ...]] = session_blockers
    clock: Callable[[], float] = time.time
    failures: dict = field(default_factory=dict)
    branch_checked: dict = field(default_factory=dict)

    @property
    def store(self):
        return authority_persistence(self.authority)

    async def run_pass(self) -> None:
        ctx = await asyncio.to_thread(pass_context, self.authority)
        rows = await asyncio.to_thread(self.store.sessions.pr_link_rows)
        for row in rows:
            try:
                await self._session(row, ctx)
            except (AuthorityRefusal, *STORE_FAILURES) as exc:
                logger.warning('pr watch: session %s skipped this pass: %s', row['id'], exc)
        await self._auto_link(ctx)

    async def _session(self, row: dict, ctx: PassContext) -> None:
        sid = row['id']
        links = _conversation_links(row, row['linked_prs'])
        if not links:
            return
        if row['archived'] or row['settled_at'] is not None:
            # A settle or archive ends every watch (T3: settling would drop a reviewer's later comments
            # silently, so it is the person's call); closed PRs are not read again.
            if any(link.get('watching') for link in links):
                await self._edit(sid, _stop_all_watches)
            if not row['archived']:
                await self._settle_closed(row, ctx, links)
            return
        for link in links:
            if link.get('state', 'open') == 'open':
                await self._read_link(row, ctx, link)
        await self._settle_closed(row, ctx, None)

    async def _read_link(self, row: dict, ctx: PassContext, link: dict) -> None:
        key = (row['id'], link['repo'].lower(), link['number'])
        cwd = _gh_cwd(row, ctx.home)
        try:
            read = await asyncio.to_thread(self.read, link['repo'], link['number'], cwd, base_env=ctx.gh_env)
        except RuntimeError as exc:  # PrReadError
            self.failures[key] = self.failures.get(key, 0) + 1
            logger.info('pr watch: read %s#%s failed (%d): %s', link['repo'], link['number'], self.failures[key], exc)
            if link.get('watching') and self.failures[key] >= READ_FAILURE_LIMIT:
                self.failures.pop(key, None)
                await self._edit(row['id'], _update_link(link, watching=False))
                await self._deliver(row['id'], wake_text(link, (), 'unreadable'))
            return
        self.failures.pop(key, None)
        state = read.get('state') or 'open'
        if not link.get('watching'):
            if state != link.get('state', 'open'):
                await self._edit(row['id'], _update_link(link, state=state))
            return
        report = evaluate_watch(link, read)
        watching = report.stop is None
        await self._edit(row['id'], _update_link(link, state=state, watching=watching,
                                                 watch=report.watch if watching else None))
        if report.facts or report.stop:
            await self._deliver(row['id'], wake_text(link, report.facts, report.stop))

    async def _settle_closed(self, row: dict, ctx: PassContext, links: list | None) -> None:
        sid = row['id']
        if links is None:
            fresh = await asyncio.to_thread(self.store.sessions.get, sid)
            links = _conversation_links(row, fresh.linked_prs_json if fresh is not None else None)
        auto_settle = row.get('auto_settle')
        blockers = ()
        if row['settled_at'] is None and auto_settle != 'never':
            owner = await asyncio.to_thread(self.store.bindings.lineage_owner, sid)
            blockers = self._blockers(owner, row)
        verdict = settle_verdict(links, settled=row['settled_at'] is not None, rules=ctx.rules, blockers=blockers,
                                 auto_settle=auto_settle)
        if verdict == 'settle':
            from gateway.workspace.settlement import after_settle
            if await asyncio.to_thread(self.store.sessions.set_triage, sid, SessionTriage(settled_at=self.clock())):
                after_settle(self.authority, sid)
            logger.info('pr watch: settled %s (its pull requests merged or closed)', sid)
        if verdict in ('settle', 'handled'):
            await self._edit(sid, _mark_settle_handled)

    def _blockers(self, sid: str, row: dict) -> tuple[str, ...]:
        links = _conversation_links(row, row['linked_prs'])
        watching = ('watching',) if any(link.get('watching') and link.get('state', 'open') == 'open'
                                         for link in links) else ()
        return watching + tuple(self.blockers(self.authority, sid, row.get('session_key') or ''))

    async def _auto_link(self, ctx: PassContext) -> None:
        now = self.clock()
        rows = await asyncio.to_thread(self.store.sessions.branch_link_candidates,
                                       since=now - AUTO_LINK_WINDOW_SECONDS, limit=AUTO_LINK_BATCH)
        for row in rows:
            key = (row['id'], row['git_branch'])
            if now - self.branch_checked.get(key, 0) < AUTO_LINK_RECHECK_SECONDS:
                continue
            self.branch_checked[key] = now
            found = await asyncio.to_thread(self.branch_pr, row['git_repo_root'], row['git_branch'],
                                            base_env=ctx.gh_env)
            if found:
                repo, number, url = found
                await self._edit(row['id'], lambda entries, r=repo, n=number, u=url: pr_links.link_pr(
                    entries, r, n, url=u, source='branch', now=now))
                logger.info('pr watch: linked %s#%s to %s (branch %s)', repo, number, row['id'], row['git_branch'])

    async def _edit(self, sid: str, edit) -> None:
        await asyncio.to_thread(self.store.sessions.edit_linked_prs, sid, edit)

    async def _deliver(self, sid: str, text: str) -> None:
        try:
            # Link edits belong to the tip, but the creation receipt owns the live route.
            owner = await asyncio.to_thread(self.store.bindings.lineage_owner, sid)
            await self.wake(self.authority, owner, text)
        except AuthorityRefusal as exc:
            logger.warning('pr watch: could not wake %s: %s', sid, exc)


def _update_link(link: dict, **changes) -> Callable[[list], list]:
    """An edit that applies *changes* to the stored copy of *link* (``watch=None`` drops the snapshot)."""
    def edit(entries):
        target = pr_links.find_link(entries, link['repo'], link['number'])
        if target is None:
            return entries  # unlinked meanwhile
        for key, value in changes.items():
            if key == 'watch' and value is None:
                target.pop('watch', None)
            elif key == 'watching' and value is False:
                target['watching'] = False
                target.pop('watch', None)
            elif not (key == 'watching' and not target.get('watching')):
                target[key] = value  # a /watch off that landed meanwhile is never undone here
        return entries
    return edit


def _stop_all_watches(entries: list) -> list:
    for entry in entries:
        entry['watching'] = False
        entry.pop('watch', None)
    return entries


def _mark_settle_handled(entries: list) -> list:
    for entry in entries:
        if entry.get('state', 'open') != 'open':
            entry['settle_handled'] = True
    return entries


def _gh_cwd(row: dict, home: Path) -> str:
    if row.get('cloud_workspace'):
        return str(home)  # gh --repo identifies the explicit link; the mapped checkout is unrelated.
    for candidate in (row.get('git_repo_root'), row.get('cwd')):
        if candidate and Path(candidate).is_dir():
            return str(candidate)
    return str(home)


def pass_context(authority) -> PassContext:
    """The settle rules from the profile's effective config and the child env gh runs with for it,
    both read under the authority's owner scope (the served profile's home, secrets, terminal)."""
    from hermes_cli.config import load_config_readonly
    from terminal_backends.local import served_profile_child_env
    from gateway.session_authorities import owner_scope
    home = Path(authority_persistence(authority).scope.profile_dir)
    with owner_scope(authority, hydrate_secrets=True):
        rules = SettleRules.from_config(load_config_readonly())
        env = served_profile_child_env(target_home=home, inherit_credentials=True)
    return PassContext(rules=rules, gh_env=env, home=home)


async def _loop(watcher: PrWatcher) -> None:
    while await watcher.authority.next_watch_tick(POLL_SECONDS):
        try:
            await watcher.run_pass()
        except (AuthorityRefusal, OSError, *STORE_FAILURES) as exc:
            logger.warning('pr watch pass failed for %s: %s', watcher.authority.profile_id, exc)


def start_pr_watch(authority) -> asyncio.Task:
    """Start *authority*'s watcher on its loop; the task rides the authority's task set."""
    task = asyncio.get_running_loop().create_task(_loop(PrWatcher(authority)), name='pr-watch')
    authority._pr_watch_task = task
    return task
