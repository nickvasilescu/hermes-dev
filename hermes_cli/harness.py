"""Session harness selection shared by the gateway and the in-process CLI."""

from agent.pi import mode


_PI_DETAILS = (
    "Pi uses its local openai-codex login and receives recent user and assistant text. "
    "Only Hermes file and terminal tools are available. Use /hermes to switch back."
)


def harness_command(session_id: str, command: str, arg: str, provider: str | None) -> str:
    arg = arg.strip().lower()
    if arg and (command, arg) != ("pi", "status"):
        return "Usage: /pi, /pi status, or /hermes. Changes apply to this session only."
    if not session_id and not arg:
        return "Start a session before selecting a harness."
    if not arg:
        if command == "pi":
            if (provider or "").strip().lower() != "openai-codex":
                return "Select an openai-codex model with /model before using /pi. " + _PI_DETAILS
            if reason := mode.pi_unavailable_reason():
                return f"Pi unavailable: {reason}\n{_PI_DETAILS}"
        try:
            mode.set_mode(session_id, command)
        except OSError:
            return "Could not save the harness selection. Check the profile's file permissions."
    if mode.get_mode(session_id) == "pi":
        return "Harness: Pi (this session)\n" + _PI_DETAILS
    return "Harness: Hermes (this session)"
