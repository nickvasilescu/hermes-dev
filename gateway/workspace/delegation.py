"""Opt-in worker placement for native Desktop chats. Never changes the parent terminal."""
import json
from pathlib import Path

from gateway.workspace import binding
from hermes_constants import get_hermes_home
from hermes_cli.tui_worktree_resume import _registered_branch

_OFFER = '_desktop_delegation_workspace'


def _project(cwd):
    # Desktop creates linked trees directly under .worktrees. Never infer the project
    # from an arbitrary subdirectory, a model-supplied path, or the shell's last cd.
    tree = Path(cwd).resolve(strict=True)
    if tree.parent.name == '.worktrees' and (tree / '.git').is_file():
        repo = tree.parent.parent
        if _registered_branch(repo, tree):
            return str(repo)
    return str(tree)


def _selection(name, cwd):
    project = _project(cwd)
    provider, target = binding._resolve(name, project)
    if not all(callable(getattr(provider, op, None)) for op in ('desktop_pause', 'desktop_status')):
        raise ValueError('Missing lifecycle controls')
    return provider, dict(target, project=project, owner=str(get_hermes_home().resolve()))


def offer(params, config, terminal, *, desktop):
    """Stamp the provider's selection only at authenticated creation, never from client input."""
    config.pop(_OFFER, None)
    delegation = config.get('delegation')
    name = delegation.get('cloud_workspace') if isinstance(delegation, dict) else None
    if not (desktop and params.get('source') == 'gui' and params.get('cwd_explicit') is True
            and params.get('cwd') and isinstance(name, str) and name
            and not any(params.get(k) for k in ('safe_mode', 'ignore_user_config', 'yolo'))
            and 'client_env' not in params and terminal.get('TERMINAL_ENV') in ('local', name)):
        return
    try:
        _, config[_OFFER] = _selection(name, params['cwd'])
    except Exception:  # health: allow BLE001 -- optional provider discovery must not break ordinary chat creation
        return


def selection(config=None):
    from gateway.session_policy import active_policy
    policy = active_policy()
    if (not policy or policy.source != 'gui' or policy.ignore_user_config or policy.safe_mode
            or _OFFER not in policy.config_json):
        return None
    frozen = json.loads(policy.config_json).get(_OFFER)
    if (isinstance(frozen, dict) and isinstance(frozen.get('backend'), str)
            and (config is None or frozen['backend'] == config.get('cloud_workspace'))):
        return frozen
    return None


def resolve(config, expected):
    from gateway.session_policy import active_policy
    policy = active_policy()
    if policy and expected and selection(config) == expected:
        try:
            provider, current = _selection(expected['backend'], policy.cwd)
            if current == expected:
                return provider
        except Exception:  # health: allow BLE001 -- never relay plugin diagnostics or fall back to the host
            raise ValueError('Cloud worker provider unavailable. No local fallback.') from None
    raise ValueError('Cloud worker mapping unavailable or changed. Start a new mapped Desktop chat.')
