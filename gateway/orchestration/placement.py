"""Choose a workspace in the target profile. Model input is never a host path or repository."""
import hashlib
import json
from pathlib import Path

from gateway.session_local import load_profile_config
from gateway.session_persistence import authority_persistence
from gateway.session_policy import restore_policy
from gateway.workspace import binding
from hermes_cli import projects_db, web_git
from hermes_cli.tui_worktree_resume import _registered_branch
from persistence.core.errors import AuthorityRefusal


def _root(path):
    tree = Path(path).resolve(strict=True)
    if tree.parent.name == '.worktrees' and (tree / '.git').is_file():
        repo = tree.parent.parent
        if _registered_branch(repo, tree):
            return str(repo)
    return str(tree)


def _cloud(project):
    backend = (load_profile_config().get('delegation') or {}).get('cloud_workspace')
    if not backend or not binding._targets_allowed():
        return None
    try:
        provider, target = binding._resolve(backend, _root(project))
        if not all(callable(getattr(provider, fn, None)) for fn in ('desktop_pause', 'desktop_status', 'desktop_usage')):
            return None
        usage = provider.desktop_usage()
        if (not usage or usage.get('backend') != backend or not 0 <= usage['minutes'] < usage['daily_minutes']):
            return None
        return {'execution_target': backend, 'execution_repository': target['repository'],
                'execution_base': target['base']}
    except Exception:  # health: allow BLE001 -- a provider failure removes the offer, never changes the workspace
        return None


def can_resume(authority, ref):
    policy = restore_policy(authority_persistence(authority).bindings.receipt(ref.session_id).policy)
    request = json.loads(policy.request_json)
    offer = _cloud(policy.cwd)
    return offer is not None and all(request.get(key) == value for key, value in offer.items())


def projects():
    if not projects_db.projects_db_path().is_file():
        return []
    with projects_db.connect_closing() as db:
        return projects_db.list_projects(db)


def _mapped(item, target):
    # Not a foreign project id. Changing either the owner's folder or this profile's
    # independent provider offer invalidates the catalog choice before session.create.
    data = json.dumps([item.id, item.primary_path, target], sort_keys=True).encode()
    return 'mapped:' + hashlib.sha256(data).hexdigest()[:24]


def _offers(candidates):
    for item in candidates:
        path = item.primary_path
        if path and Path(path).is_dir() and (target := _cloud(path)):
            yield _mapped(item, target), item, target


def catalog(candidates):
    result = []
    owned = projects()
    for item in owned:
        path = item.primary_path
        if not path or not Path(path).is_dir():
            continue
        result.append({'id': item.id, 'name': item.name, 'worktree': (Path(path) / '.git').exists(),
                       'cloud': bool(_cloud(path))})
    paths = {item.primary_path for item in owned}
    for key, item, _ in _offers(candidates):
        if item.primary_path not in paths:
            result.append({'id': key, 'name': item.name, 'worktree': False, 'cloud': True, 'cloud_only': True})
    return result


def placement(project, workspace, request, candidates):
    params = {'source': 'gui', 'request_id': request}
    if not project and workspace == 'local':
        return params
    if project.startswith('mapped:'):
        if workspace == 'cloud':
            for key, item, target in _offers(candidates):
                if key == project:
                    return dict(params, **target, cwd=_root(item.primary_path), cwd_explicit=True)
        raise AuthorityRefusal('workspace_unavailable')
    item = next((p for p in projects() if p.id == project), None)
    if not item or not item.primary_path or not Path(item.primary_path).is_dir():
        raise AuthorityRefusal('invalid_project')
    path = item.primary_path
    params.update(project_id=item.id, cwd_explicit=True, cwd=path)
    if workspace == 'cloud':
        if not (target := _cloud(path)):
            raise AuthorityRefusal('workspace_unavailable')
        params.update(target, cwd=_root(path))
    elif workspace == 'worktree':
        root = _root(path)
        if not (Path(root) / '.git').exists() or Path(root, '.worktrees').is_symlink():
            raise AuthorityRefusal('workspace_unavailable')
        # A retry of a gate failure must not open the main checkout or another branch.
        slug = 'hermes-' + request[-12:]
        checkout = Path(root, '.worktrees', slug)
        if checkout.exists():
            if _registered_branch(Path(root), checkout) != 'hermes/' + slug:
                raise AuthorityRefusal('workspace_unavailable')
            params['cwd'] = str(checkout)
        else:
            result = web_git.worktree_add(root, {'name': slug, 'retain': True})
            params['cwd'] = result['path']
    elif workspace != 'local':
        raise AuthorityRefusal('invalid_params')
    return params
