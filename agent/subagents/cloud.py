"""An isolated terminal binding for one delegated child, independent of model routing."""
from __future__ import annotations

import contextlib
import re
from dataclasses import dataclass
from typing import Any
from uuid import uuid4

from agent.runtime_cwd import reset_session_cwd, set_session_cwd
from agent.runtime_scope import bind_terminal_policy
from agent.subagents.config import _load_config
from gateway.session_context import scoped_session_key
from gateway.workspace import delegation
from gateway.workspace.checkout import operate, valid_sandbox_branch
from hermes_constants import get_hermes_home
from terminal_backends.terminal_scope import default_terminal_scope, reset_terminal_scope
from tools.context import cloud_lease, cloud_worker
from utils.spill_safety import write_text_exclusive


@dataclass(frozen=True)
class Disk:
    sandbox_id: str
    branch: str

    def __post_init__(self):
        if not (isinstance(self.sandbox_id, str) and self.sandbox_id.strip() and self.sandbox_id.isprintable()
                and valid_sandbox_branch(self.branch)):
            raise ValueError('Missing cloud worker identity.')


@dataclass
class Placement:
    target: dict[str, str]
    route: str
    # The route retained for continue shares this placement. Pin only after guest verification.
    disk: Disk | None = None

    def describe(self):
        return {key: self.target[key] for key in ('backend', 'repository', 'base')}

    def key(self) -> str:
        from tools.terminal_tool import _qualify_task_key
        return _qualify_task_key('session:' + self.route)

    def verify(self, *, continuing: bool):
        provider = delegation.resolve(_load_config(), self.target)
        if continuing:
            try:
                if self.disk is None:
                    raise ValueError
                self.check_disk(provider.desktop_status(self.key()), ('active', 'paused'))
            except Exception:  # health: allow BLE001 -- status errors can contain private provider diagnostics
                raise ValueError('Cloud worker disk unavailable or changed. Refusing to wake a replacement.') from None
        return provider

    def check_disk(self, status, states) -> Disk:
        if status['status'] not in states or any(status[k] != self.target[k] for k in ('repository', 'base')):
            raise ValueError
        disk = Disk(status['sandbox_id'], status['branch'])
        if self.disk is not None and disk != self.disk:
            raise ValueError
        return disk

    def refusal(self, args, task_id):
        from tools.terminal_tool import _get_env_config, _resolve_container_task_id, resolve_task_overrides

        if (args.get('device') not in (None, '', 'agent') or args.get('background') or args.get('persist_on_release')
                or args.get('pty') or args.get('_host_local')):
            return 'Cloud workers cannot use another device or leave processes running.'
        if (resolve_task_overrides(task_id) or _get_env_config()['env_type'] != self.target['backend']
                or _resolve_container_task_id(task_id) != self.key()):
            return 'Cloud worker lost its isolated terminal scope.'
        return None


def restore(fresh, stored) -> Placement | None:
    if fresh is None and stored is None:
        return None
    if (fresh and isinstance(stored, dict) and stored.get('target') == fresh.target
            and isinstance(stored.get('route'), str) and re.fullmatch('worker-[0-9a-f]{32}', stored['route'])
            and isinstance(disk := stored.get('disk'), dict)):
        return Placement(fresh.target, stored['route'], Disk(disk.get('sandbox_id'), disk.get('branch')))
    raise ValueError('Cloud worker receipt missing or changed. Refusing to switch disks.')


def plan(task, route, config, parent) -> Placement | None:
    mode = task.get('workspace', 'inherit')
    if mode == 'inherit':
        return None
    if mode != 'cloud':
        raise ValueError('Unknown delegation workspace. Choose inherit or cloud.')
    if route.profile_home is not None or getattr(parent, '_delegate_depth', 0) or task.get('images'):
        raise ValueError('Cloud workers require a native, same-profile top-level task without attachments.')
    target = delegation.selection(config)
    if not target:
        raise ValueError('Cloud workers are not enabled for this Desktop project. No local fallback.')
    delegation.resolve(config, target)
    return Placement(target, 'worker-' + uuid4().hex)


def require_native(runtime):
    # An inherited command is only known after the child runtime resolves, not on the route.
    command = runtime.get('acp_command')
    if runtime.get('api_mode') == 'acp' or (isinstance(command, str) and command):
        raise ValueError('Cloud workers cannot run through an external agent command.')


@contextlib.contextmanager
def scope(placement: Placement | None, *, lease: Worker | None = None):
    """Construction, model turns and schema retries all see the same scoped terminal."""
    if placement is None:
        yield
        return
    target = placement.target
    terminal = default_terminal_scope()
    terminal.update(TERMINAL_ENV=target['backend'], TERMINAL_CWD=target['cwd'],
                    TERMINAL_CONTAINER_PERSISTENT='true', TERMINAL_DOCKER_SHARED_CONTAINER_KEY='')
    with contextlib.ExitStack() as stack:
        stack.callback(reset_terminal_scope, bind_terminal_policy(terminal, profile_home=get_hermes_home()))
        stack.callback(reset_session_cwd, set_session_cwd(target['cwd']))
        stack.enter_context(scoped_session_key(placement.route))
        stack.callback(cloud_worker.reset, cloud_worker.set(placement))
        stack.callback(cloud_lease.reset, cloud_lease.set(lease))
        yield


def for_child(child) -> Worker | None:
    worker = getattr(child, '_delegate_cloud', None)
    return worker if isinstance(worker, Worker) else None


@dataclass
class Worker:
    """Run-local lease state. Never allocate on discovery, construction or queued cancellation."""
    placement: Placement
    key: str | None = None
    provider: Any = None
    acquired: Disk | None = None
    env: Any = None

    def admits(self, key, env, backends) -> bool:
        # Under the terminal cache lock: never resolve a route or call a provider here.
        return (key == self.key and self.placement.target['backend'] in backends
                and (self.env is None or env is self.env))

    def _owned(self, status, states) -> Disk:
        disk = self.placement.check_disk(status, states)
        if disk != self.acquired:
            raise ValueError
        return disk

    def start(self, task_id, *, continuing: bool):
        from terminal_backends.lifecycle import ensure_task_env, get_active_env

        if cloud_lease.get() is not self or cloud_worker.get() is not self.placement or self.placement.refusal({}, task_id):
            raise ValueError('Cloud worker lost its isolated terminal scope.')
        # Dispatch can queue. Repeat the non-waking check before taking responsibility for a lease.
        self.provider = self.placement.verify(continuing=continuing)
        self.key = key = self.placement.key()
        try:
            self.env = env = ensure_task_env(task_id)
            if (getattr(env, '_hermes_backend_name', None) != self.provider.name or env.is_local is not False
                    or env.uses_host_filesystem is not False):
                raise ValueError
            # A refused lease can still have a matching inventory entry. Status alone is not ownership.
            self.acquired = self.placement.check_disk(self.provider.desktop_status(key), ('active',))
            operate(env, 'verify', {}, dict(self.placement.target, branch=self.acquired.branch))
            disk = self._owned(self.provider.desktop_status(key), ('active',))
            if get_active_env(key) is not env:
                raise ValueError
            self.placement.disk = disk
        except Exception:  # health: allow BLE001 -- provider failures can carry credential-bearing URLs
            raise ValueError('Cloud worker could not verify its sandbox and checkout. Check capacity and budget. '
                             'No local fallback.') from None

    def review(self, report, key: str):
        from terminal_backends.lifecycle import get_active_env

        # Never wake a suspended guest for evidence. The regular Review reader checks
        # origin/branch, sensitive paths, byte limits and redacts on the host.
        env = get_active_env(key)
        if env is None or env is not self.env:
            return
        disk = self._owned(self.provider.desktop_status(key), ('active',))
        target = dict(self.placement.target, branch=disk.branch)
        review = operate(env, 'review', {'include_base_commit': True}, target)
        report['base_commit'] = review['base_commit']
        if review['truncated']:
            report['review'] = 'truncated'
            return
        report['revision'] = review['revision']
        if not review['text']:
            report['review'] = 'clean'
            return
        folder = get_hermes_home() / 'cache' / 'delegation' / 'reviews'
        folder.mkdir(mode=0o700, parents=True, exist_ok=True)
        path = folder / f'{self.placement.route}-{uuid4().hex}.diff'
        write_text_exclusive(path, review['text'], private=True)
        report.update(review='available', review_path=str(path))

    def finish(self, entry):
        from terminal_backends.lifecycle import cleanup_vm

        if not self.key:
            return
        report = dict(entry['workspace']) if entry else self.placement.describe()
        report['status'] = 'pause_unconfirmed'
        report['review'] = 'unavailable'
        if entry and entry.get('status') == 'completed':
            with contextlib.suppress(Exception):  # health: allow BLE001 -- optional review never prevents lease release
                self.review(report, self.key)
        try:
            if self.env is not None:
                cleanup_vm(self.key)
            # Cleanup releases our transport; pause addresses a route that may now name another disk.
            status = self.provider.desktop_status(self.key)
            disk = self._owned(status, ('active', 'paused'))
            if status['status'] == 'active':
                self._owned(self.provider.desktop_pause(self.key), ('paused',))
            report.update(status='paused', branch=disk.branch)
        except Exception:  # health: allow BLE001 -- return explicit uncertainty, never a raw provider diagnostic
            report['status'] = 'pause_unconfirmed'
        if entry is not None:
            entry['workspace'] = report
