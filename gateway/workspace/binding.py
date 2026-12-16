"""Desktop workspace admission. Only the gateway picks the guest path and repository."""
import json
from pathlib import PurePosixPath

from agent.terminal_env_registry import plugin_backend_names
from hermes_cli import managed_scope
from persistence.core.errors import AuthorityRefusal
from terminal_backends.config import _get_plugin_env_provider
from terminal_backends.hosted_scope import hosted_scope


_BINDING = '_desktop_workspace'
_SELECTION = {'execution_target': 'backend', 'execution_repository': 'repository', 'execution_base': 'base'}


def _eligible(provider):
    return (provider is not None and provider.is_remote and provider.is_container and not provider.skip_container_guards
            and callable(getattr(provider, 'desktop_target', None))
            and isinstance(provider.default_cwd, str) and PurePosixPath(provider.default_cwd).is_absolute())


def _targets_allowed():
    # A chat pick cannot override a managed backend or a hosted owner's sandbox.
    return hosted_scope() is None and not managed_scope.apply_managed_overlay({}).get('terminal')


def _project(provider, cwd):
    if not _eligible(provider):
        return None
    item = provider.desktop_target(cwd)
    if not item or item.get('backend') != provider.name:
        return None
    return {k: item[k] for k in ('backend', 'label', 'repository', 'base')}


def _providers():
    return map(_get_plugin_env_provider, plugin_backend_names())


def available(cwd):
    if not _targets_allowed():
        return []
    return [item for p in _providers() if (item := _project(p, cwd))]


def usage():
    result = []
    for p in _providers():
        report = getattr(p, 'desktop_usage', None)
        if _eligible(p) and report and (row := report()):
            result.append({k: row[k] for k in ('backend', 'label', 'minutes', 'daily_minutes', 'estimated_usd')})
    return result


def _resolve(name, cwd):
    if isinstance(name, str) and _targets_allowed():
        provider = _get_plugin_env_provider(name)
        if provider and (target := _project(provider, cwd)):
            return provider, dict(target, cwd=provider.default_cwd)
    raise AuthorityRefusal('workspace_unavailable', field='execution_target',
                           detail='The sandbox provider is unavailable for this project.')


def freeze(params, config, terminal, *, desktop):
    if not desktop or params.get('source') != 'gui':
        raise AuthorityRefusal('permission_denied', field='execution_target')
    if (params.get('cwd_explicit') is not True or not params.get('cwd') or params.get('safe_mode')
            or params.get('ignore_user_config') or 'client_env' in params or params.get('yolo')):
        raise AuthorityRefusal('invalid_params', field='execution_target')
    for field in _SELECTION:
        if not isinstance(params.get(field), str) or not params[field].strip():
            raise AuthorityRefusal('invalid_params', field=field, detail='must be a non-empty string')
    provider, target = _resolve(params['execution_target'], params['cwd'])
    # Discovery is not a reservation. Only freeze what the provider currently offers, and
    # only if it still matches the entire selection the user confirmed.
    if any(params[field] != target[key] for field, key in _SELECTION.items()):
        raise AuthorityRefusal('workspace_unavailable', field='execution_target',
                               detail='The sandbox project changed. Choose the workspace again.')
    config[_BINDING] = target
    # No mounts, forwarding, Docker sharing or credentials inherited from the profile's terminal.
    terminal.update(TERMINAL_ENV=provider.name, TERMINAL_CWD=target['cwd'],
                    TERMINAL_CONTAINER_PERSISTENT='true', TERMINAL_DOCKER_SHARED_CONTAINER_KEY='')
    return terminal


def check_receipt(policy, terminal):
    request = json.loads(policy.request_json)
    target = json.loads(policy.config_json).get(_BINDING)
    if _SELECTION.keys().isdisjoint(request) and target is None:
        return
    if not (isinstance(target, dict) and target.get('backend') and policy.platform == 'desktop'
            and request.get('cwd') == policy.cwd and request.get('cwd_explicit') is True
            and request.get('execution_target') == target['backend'] == terminal.get('TERMINAL_ENV')
            and target.get('cwd') == terminal.get('TERMINAL_CWD') and not policy.ignore_user_config):
        raise AuthorityRefusal('storage_unavailable', field='execution_target')
    # Legacy sessions kept the repository and base solely in the private binding. Never
    # accept a partial or contradictory pair when the launch also records them.
    if 'execution_repository' in request or 'execution_base' in request:
        for field, key in _SELECTION.items():
            value = request.get(field)
            if not isinstance(value, str) or not value.strip() or value != target.get(key):
                raise AuthorityRefusal('storage_unavailable', field=field)


def resolve(policy):
    target = json.loads(policy.config_json).get(_BINDING)
    if not target:
        raise AuthorityRefusal('invalid_params', field='execution_target')
    provider, current = _resolve(target['backend'], policy.cwd)
    if target != current:
        raise AuthorityRefusal('workspace_unavailable', field='execution_target',
                               detail='The sandbox project changed. Restore its original binding.')
    return provider, current
