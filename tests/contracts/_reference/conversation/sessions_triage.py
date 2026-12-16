"""Reference sidebar triage, the person's last send, linked pull requests and the per-chat ``auto_settle``
opt-out (all lineage-wide, like ``pinned``)."""

from __future__ import annotations

from typing import Any, Callable, Optional

from persistence import SessionId
from persistence.conversation.pr_links import parse_linked_prs, serialize_linked_prs
from persistence.conversation.sessions import END_REASON_COMPRESSION
from persistence.conversation.triage import SessionTriage
from persistence.core.conventions import UNTRUSTED_INSTANT, stored_instant

#: The columns a never-touched row starts with and a compression continuation copies from its parent.
TRIAGE_ROW_DEFAULTS: dict[str, Any] = {
    "settled_at": None, "settled_through_run": False, "snoozed_until": None, "snoozed_at": None,
    "last_user_message_at": None, "linked_prs": None, "auto_settle": None,
}


def triage_record_fields(row: dict[str, Any]) -> dict[str, Any]:
    """The ``SessionRecord`` fields of a stored row."""
    return {
        "settled_at": row.get("settled_at"), "settled_through_run": bool(row.get("settled_through_run")),
        "snoozed_until": row.get("snoozed_until"), "snoozed_at": row.get("snoozed_at"),
        "last_user_message_at": row.get("last_user_message_at"), "linked_prs_json": row.get("linked_prs"),
        "auto_settle": row.get("auto_settle"),
    }


def inherited_triage(parent: dict[str, Any], continuation: bool) -> dict[str, Any]:
    """What a compression child carries over (nothing for a branch or reset copy)."""
    return {key: parent.get(key, default) if continuation else default for key, default in TRIAGE_ROW_DEFAULTS.items()}


class SessionTriageMixin:
    """``set_triage`` / ``stamp_user_message`` / ``edit_linked_prs`` and the watcher's two reads."""

    def set_triage(self, session_id: SessionId, triage: SessionTriage) -> bool:
        settled_at, through_run, snoozed_until, snoozed_at = triage.columns()
        return bool(self._set_lineage_flag(self._backend.scope, session_id, {
            "settled_at": settled_at, "settled_through_run": bool(through_run),
            "snoozed_until": snoozed_until, "snoozed_at": snoozed_at}))

    def stamp_user_message(self, session_id: SessionId, at: float) -> bool:
        table = self._table(self._backend.scope)
        if session_id not in table:
            return False
        for sid in self._lineage_ids(table, str(session_id)):
            table[sid]["last_user_message_at"] = max(table[sid].get("last_user_message_at") or 0.0, at)
        return True

    def edit_linked_prs(self, session_id: SessionId,
                        edit: Callable[[list[dict[str, Any]]], list[dict[str, Any]]]) -> Optional[list[dict[str, Any]]]:
        scope = self._backend.scope
        row = self._table(scope).get(session_id)
        if row is None:
            return None
        entries = edit(parse_linked_prs(row.get("linked_prs")))
        self._set_lineage_flag(scope, session_id, {"linked_prs": serialize_linked_prs(entries)})
        return entries

    def _live_tips(self) -> list[dict[str, Any]]:
        rows = [row for row in self._table(self._backend.scope).values() if row["end_reason"] != END_REASON_COMPRESSION]
        return sorted(rows, key=lambda row: row["started_at"], reverse=True)

    def pr_link_rows(self) -> list[dict[str, Any]]:
        return [{"id": row["session_id"], "session_key": row["session_key"], "settled_at": row.get("settled_at"),
                 "archived": int(bool(row["archived"])), "git_branch": row["git_branch"],
                 "git_repo_root": row["git_repo_root"], "cwd": row["cwd"], "linked_prs": row["linked_prs"],
                 "auto_settle": row.get("auto_settle")}
                for row in self._live_tips() if row.get("linked_prs") is not None]

    def branch_link_candidates(self, *, since: float, limit: int) -> list[dict[str, Any]]:
        out = []
        for row in self._live_tips():
            started = (stored_instant(row["started_at"], session_id=row["session_id"], field="started_at")
                       or UNTRUSTED_INSTANT).timestamp()
            if (row.get("linked_prs") is None and row.get("settled_at") is None and not row["hidden"]
                    and not row["archived"] and row["git_branch"] and row["git_repo_root"]
                    and max(started, row.get("last_user_message_at") or 0.0) >= since):
                out.append({"id": row["session_id"], "git_branch": row["git_branch"],
                            "git_repo_root": row["git_repo_root"]})
        return out[:limit]
