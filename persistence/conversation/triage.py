"""Sidebar triage of a conversation: the Settle / Snooze state Desktop files chats by.

``settled_at`` (the chat is done for now while nothing a person sent came after it),
``settled_through_run`` (settled while a run was going, so that run's own result keeps it settled),
``snoozed_until`` / ``snoozed_at`` (hidden until then; :data:`INDEFINITE_SNOOZE_UNTIL` = until woken).
All epoch seconds. An edit replaces the whole state, so ``null`` clears a field without an
absent-versus-null ambiguity.

``auto_settle`` is the per-chat opt-out from the gateway's PR auto-settle (``gateway/pr_watch.py``):
``None`` follows the profile's ``sessions.settle_on_pr_close`` / ``sessions.keep_chats_with_pr``,
``"never"`` keeps this chat out of it. Lineage-wide like the triage fields.

Pure: parsing and the wire shape only.
"""

from __future__ import annotations

import math
from dataclasses import dataclass
from typing import Any, Mapping, Optional

from ..core.errors import AuthorityRefusal

__all__ = [
    "AUTO_SETTLE_VALUES", "INDEFINITE_SNOOZE_UNTIL", "TRIAGE_FIELDS", "SessionTriage", "parse_auto_settle",
    "parse_session_triage",
]

#: 9999-12-31T23:59:59Z in seconds: Desktop's (and T3's) "until I wake it".
INDEFINITE_SNOOZE_UNTIL = 253402300799.0
TRIAGE_FIELDS = ("settled_at", "settled_through_run", "snoozed_until", "snoozed_at")
_TIMES = ("settled_at", "snoozed_until", "snoozed_at")
#: The stored ``auto_settle`` values besides ``None`` (follow the profile's settle rules).
AUTO_SETTLE_VALUES = frozenset({"never"})


@dataclass(frozen=True, slots=True)
class SessionTriage:
    settled_at: Optional[float] = None
    settled_through_run: bool = False
    snoozed_until: Optional[float] = None
    snoozed_at: Optional[float] = None

    def to_wire(self) -> dict[str, Any]:
        return {"settled_at": self.settled_at, "settled_through_run": self.settled_through_run,
                "snoozed_until": self.snoozed_until, "snoozed_at": self.snoozed_at}

    def columns(self) -> tuple[Optional[float], int, Optional[float], Optional[float]]:
        """``(settled_at, settled_through_run, snoozed_until, snoozed_at)`` as stored."""
        return self.settled_at, int(self.settled_through_run), self.snoozed_until, self.snoozed_at


def _time(value: Any) -> Optional[float]:
    if value is None:
        return None
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value) or value < 0:
        raise AuthorityRefusal("invalid_params", field="triage")
    return min(float(value), INDEFINITE_SNOOZE_UNTIL)


def parse_session_triage(value: Any) -> SessionTriage:
    """Validate a ``triage`` wire dict (any subset of :data:`TRIAGE_FIELDS`; missing = cleared)."""
    if isinstance(value, SessionTriage):
        return value
    if not isinstance(value, Mapping) or set(value) - set(TRIAGE_FIELDS):
        raise AuthorityRefusal("invalid_params", field="triage")
    through = value.get("settled_through_run", False)
    if type(through) is not bool:
        raise AuthorityRefusal("invalid_params", field="triage")
    times = {key: _time(value.get(key)) for key in _TIMES}
    return SessionTriage(settled_through_run=through and times["settled_at"] is not None, **times)


def parse_auto_settle(value: Any) -> Optional[str]:
    """Validate an ``auto_settle`` wire value: ``None`` (follow the profile's rules) or ``"never"``."""
    if value is None or (isinstance(value, str) and value in AUTO_SETTLE_VALUES):
        return value
    raise AuthorityRefusal("invalid_params", field="auto_settle")
