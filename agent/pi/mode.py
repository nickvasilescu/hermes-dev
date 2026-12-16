"""Profile-local session selection shared by gateway, desktop and turn workers."""

from hashlib import sha256
from pathlib import Path
from typing import Literal

from hermes_constants import get_hermes_home, profile_name_for_home
from hermes_platform.resolver import locate_command


def _marker(session_id: str) -> Path:
    key = sha256(session_id.encode()).hexdigest()
    return get_hermes_home() / "pi" / "sessions" / key


def get_mode(session_id: str | None) -> Literal["pi", "hermes"]:
    if isinstance(session_id, str) and session_id and _marker(session_id).is_file():
        return "pi"
    return "hermes"


def set_mode(session_id: str, mode: str) -> None:
    if not session_id or mode not in {"hermes", "pi"}:
        raise ValueError("Select Pi or Hermes in an existing session.")
    marker = _marker(session_id)
    if mode == "pi":
        marker.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        marker.touch(mode=0o600)
    else:
        marker.unlink(missing_ok=True)


def sdk_path() -> Path:
    return Path.home() / ".local/share/hermes-pi/node_modules/@earendil-works/pi-coding-agent/dist/index.js"


def pi_home() -> Path:
    home = get_hermes_home()
    if profile_name_for_home(home) == "default":
        return Path.home() / ".pi" / "agent"
    return home / "pi" / "agent"


def pi_unavailable_reason() -> str:
    if not locate_command("node").found or not sdk_path().is_file():
        return ("Pi needs Node 22.19+ and the Pi SDK on the gateway host: "
                "npm install --prefix ~/.local/share/hermes-pi --ignore-scripts --save-exact "
                "@earendil-works/pi-coding-agent@1.10.0")
    if not (pi_home() / "auth.json").is_file():
        prefix = "" if profile_name_for_home(get_hermes_home()) == "default" else "PI_CODING_AGENT_DIR=\"$HERMES_HOME/pi/agent\" "
        return (f"Sign in on the gateway host: {prefix}"
                "~/.local/share/hermes-pi/node_modules/.bin/pi auth login openai-codex")
    return ""
