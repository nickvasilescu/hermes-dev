"""Synchronous operations on a session's verified remote checkout, never a host checkout."""

from dataclasses import dataclass
from importlib.resources import files
import json
import re
import shlex

from agent.redact import redact_sensitive_text
from gateway.workspace.guest import MAX_BYTES, MAX_ENTRIES, allowed_name
from gateway.workspace.pulls import pull_url, require_protected_base


def valid_sandbox_branch(branch: object) -> bool:
    return isinstance(branch, str) and re.fullmatch(r"hermes/[a-f0-9]{8,64}", branch) is not None


@dataclass(frozen=True)
class _Target:
    cwd: str
    repository: str
    base: str
    branch: str

    def __post_init__(self):
        if not (self.cwd.startswith("/") and self.cwd.isprintable() and len(self.cwd) <= 4096
                and all(part not in ("", ".", "..") for part in self.cwd.split("/")[1:])
                and re.fullmatch(r"[a-zA-Z0-9][a-zA-Z0-9-]{0,38}/[a-zA-Z0-9_.-]{1,100}", self.repository)
                and self.repository.split("/")[1] not in (".", "..")
                and valid_sandbox_branch(self.branch)
                and re.fullmatch(r"[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}", self.base)
                and self.branch != self.base):
            raise ValueError("Invalid workspace target.")


def _execute(env, target: _Target, action: str, **params) -> dict:
    # Only this bundled program is read on the host. The guest checks the
    # physical cwd too, so a provider fallback cannot silently change roots.
    source = files(__package__).joinpath("guest.py").read_text(encoding="utf-8-sig")
    payload = json.dumps(dict(action=action, **vars(target), **params))
    command = shlex.join(["python3", "-I", "-S", "-c", source, payload])
    result = env.execute(command, cwd=target.cwd, timeout=90)
    if result["returncode"] != 0 or len(result["output"]) > 1024 * 1024:
        raise ValueError
    response = json.loads(result["output"])
    if not isinstance(response, dict):
        raise ValueError
    if action in ("read", "review", "list") and type(response["truncated"]) is not bool:
        raise ValueError
    if action in ("read", "review") and len(response["text"].encode()) > MAX_BYTES:
        raise ValueError
    if action == "review" and not re.fullmatch("[a-f0-9]{64}", response["revision"]):
        raise ValueError
    return response


def _redact(value: str) -> str:
    return redact_sensitive_text(value, force=True, redact_url_credentials=True, keep_phone_numbers=True)


def _browse(env, target, action, params):
    path = params.get("path", "")
    if not isinstance(path, str) or len(path) > 4096:
        raise ValueError
    if (path or action == "read") and not all(map(allowed_name, path.split("/"))):
        raise ValueError
    result = _execute(env, target, action, path=path)
    if action == "list":
        entries = result["entries"]
        if not isinstance(entries, list) or len(entries) > MAX_ENTRIES:
            raise ValueError
        prefix = path + "/" if path else ""
        for row in entries:
            if (set(row) != {"name", "path", "directory"} or type(row["directory"]) is not bool
                    or not allowed_name(row["name"]) or row["path"] != prefix + row["name"]):
                raise ValueError
        return dict(entries=entries, truncated=result["truncated"])
    text = _redact(result["text"])
    return dict(text=text, truncated=result["truncated"])


def _verify(env, target, action, params):
    if _execute(env, target, action).get("verified") is not True:
        raise ValueError
    return dict(verified=True)


def _review(env, target, action, params):
    result = _execute(env, target, action)
    text = _redact(result["text"])
    review = dict(text=text, truncated=result["truncated"], revision=result["revision"],
                  branch=target.branch, repository=target.repository, base=target.base)
    if params.get('include_base_commit'):
        # Two workers can fetch the same branch name on opposite sides of a merge.
        if not re.fullmatch('[0-9a-f]{40}', result['base_commit']):
            raise ValueError
        review['base_commit'] = result['base_commit']
    return review


def _ship(env, target, action, params):
    title = params["title"]
    revision = params["revision"]
    if not (isinstance(title, str) and title.strip() and title == title.strip() and title.isprintable()
            and not title.startswith("-") and len(title) <= 200 and re.fullmatch("[0-9a-f]{64}", revision)):
        raise ValueError
    # Only the host preflight sees raw history. The locked snapshot binds the
    # same base and head, so no unaudited parent can hitch a ride on the push.
    preview = _execute(env, target, "review", audit=True)
    if preview["truncated"] or preview["revision"] != revision:
        raise ValueError
    history = preview["history"]
    if not isinstance(history, list) or sum(len(item.encode()) for item in history) > MAX_BYTES:
        raise ValueError
    if any("\0" in text or _redact(text) != text for text in (preview["text"], title, *history)):
        raise ValueError
    require_protected_base(target)
    head = _execute(env, target, action, title=title, revision=revision)["revision"]
    if not re.fullmatch("[0-9a-f]{40}", head):
        raise ValueError
    url = pull_url(target, head, title=title)
    return dict(url=url, branch=target.branch, revision=head)


def _recoverable(env, target, action, params):
    head = _execute(env, target, action)["revision"]
    if not re.fullmatch("[0-9a-f]{40}", head):
        raise ValueError
    url = pull_url(target, head)
    proof = _execute(env, target, action, revision=head, pull=url.rsplit("/", 1)[1])
    if proof["revision"] != head:
        raise ValueError
    return dict(url=url, branch=target.branch, revision=head)


_ACTIONS = {"list": _browse, "read": _browse, "verify": _verify, "review": _review, "ship": _ship,
            "recoverable": _recoverable}


def operate(env, action: str, params: dict, target: dict) -> dict:
    """The caller supplies the bound environment and target, not the RPC client."""
    if getattr(env, "is_local", False) or getattr(env, "uses_host_filesystem", False):
        raise ValueError("A remote checkout is required.")
    try:
        verified = _Target(**{field: target[field] for field in _Target.__annotations__})
        return _ACTIONS[action](env, verified, action, params)
    except Exception:  # health: allow BLE001 -- no host or provider diagnostics may escape over RPC
        raise ValueError("Cannot complete workspace operation.") from None
