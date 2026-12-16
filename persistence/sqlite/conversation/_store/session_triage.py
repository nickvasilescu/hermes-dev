"""Sidebar triage, the person's last send, linked pull requests and the per-chat ``auto_settle``
opt-out on ``sessions`` rows.

All of them are lineage-wide, like ``pinned``: Desktop projects a compression root forward to its tip,
so a value on one segment only would flip back on the next refresh. Compression continuations copy
them (``compression.inherit_lineage_triage``); forks, branches and ``/new`` resets start clean.
"""

from __future__ import annotations

from typing import Any, Callable, Optional

from persistence.conversation.pr_links import parse_linked_prs, serialize_linked_prs
from persistence.conversation.triage import SessionTriage

from .local import CLOUD_WORKSPACE_SQL
from .sessions import _LINEAGE_CTE_SQL


def _update_lineage(conn, session_id: str, assignments: str, values: tuple) -> list[str]:
    return [row[0] for row in conn.execute(
        _LINEAGE_CTE_SQL + f"""
            UPDATE sessions SET {assignments}
            WHERE id IN (SELECT id FROM lineage)
            RETURNING id
            """,
        (session_id, session_id, *values),
    ).fetchall()]


def set_triage_in_transaction(conn, session_id: str, triage: SessionTriage) -> list[str]:
    """Write *triage* across *session_id*'s lineage; the affected ids (empty for an unknown id)."""
    return _update_lineage(conn, session_id,
                           "settled_at = ?, settled_through_run = ?, snoozed_until = ?, snoozed_at = ?",
                           triage.columns())


def set_triage(holder, session_id: str, triage: SessionTriage) -> bool:
    return bool(holder._execute_write(lambda conn: set_triage_in_transaction(conn, session_id, triage)))


def stamp_user_message(holder, session_id: str, at: float) -> bool:
    """Record a person's send at *at* (never moves backwards) across the lineage."""
    return bool(holder._execute_write(lambda conn: _update_lineage(
        conn, session_id, "last_user_message_at = MAX(COALESCE(last_user_message_at, 0), ?)", (at,))))


def edit_linked_prs(holder, session_id: str,
                    edit: Callable[[list[dict[str, Any]]], list[dict[str, Any]]]) -> Optional[list[dict[str, Any]]]:
    """Apply *edit* to the lineage's links in one write; the edited links, or None for an unknown id.
    *edit* may raise to refuse; nothing is written then."""
    def write(conn):
        row = conn.execute(f"SELECT linked_prs, {CLOUD_WORKSPACE_SQL} FROM sessions s WHERE id = ?",
                           (session_id,)).fetchone()
        if row is None:
            return None
        # A manual/ship link can name the very PR a legacy host-branch guess once claimed.
        entries = edit(parse_linked_prs(row[0], cloud_workspace=bool(row[1])))
        _update_lineage(conn, session_id, "linked_prs = ?", (serialize_linked_prs(entries),))
        return entries
    return holder._execute_write(write)


_LIVE_TIP = "end_reason IS NOT 'compression' AND archived = 0"


def pr_link_rows(holder) -> list[dict[str, Any]]:
    """One row per conversation with linked PRs (its tip; archived ones too, so their watch can end)."""
    return [dict(row) for row in holder._read_all(
        "SELECT id, session_key, settled_at, archived, git_branch, git_repo_root, cwd, linked_prs, auto_settle, "
        f"{CLOUD_WORKSPACE_SQL} AS cloud_workspace FROM sessions s "
        "WHERE linked_prs IS NOT NULL AND end_reason IS NOT 'compression' ORDER BY started_at DESC")]


def branch_link_candidates(holder, *, since: float, limit: int) -> list[dict[str, Any]]:
    """Unsettled, unlinked conversations on a git branch, active since *since*, newest first."""
    return [dict(row) for row in holder._read_all(
        "SELECT id, git_branch, git_repo_root FROM sessions s "
        f"WHERE linked_prs IS NULL AND settled_at IS NULL AND hidden = 0 AND {_LIVE_TIP} "
        "AND git_branch IS NOT NULL AND git_branch != '' AND git_repo_root IS NOT NULL "
        "AND MAX(started_at, COALESCE(last_user_message_at, 0)) >= ? "
        f"AND NOT {CLOUD_WORKSPACE_SQL} "
        "ORDER BY started_at DESC LIMIT ?", (since, limit))]
