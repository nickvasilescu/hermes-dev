"""Contract cases for sidebar triage, the person's last send, linked PRs (``SessionRepository.set_triage``,
``stamp_user_message``, ``edit_linked_prs``) and the per-chat ``auto_settle`` opt-out (the canonical
``sidebar`` mutation): lineage-wide like ``pinned``, carried by a compression continuation, and absent
from a branch copy."""

from __future__ import annotations

import pytest

from persistence import AuthorityRefusal, SessionId
from persistence.authority.runtime import Sidebar, parse_mutation
from persistence.conversation.lineage import CompressionChild
from persistence.conversation.messages import NewMessage
from persistence.conversation.pr_links import link_pr, set_watching
from persistence.conversation.sessions import NewSession
from persistence.conversation.triage import SessionTriage

ROOT, TIP, BRANCH = SessionId("tr-root"), SessionId("tr-tip"), SessionId("tr-branch")
_T0 = 1_700_000_000.0


def _publish(store, parent: SessionId, child: SessionId, **model_config) -> None:
    store.lineage.publish_compression_child(
        parent, CompressionChild(session_id=child, source="cli", model_config=model_config or None),
        [NewMessage(role="user", content="summary", timestamp=_T0)], require_compression_lease=False)


def test_triage_and_links_are_lineage_wide_and_carried_by_a_continuation(backend, scope_a):
    store = backend.open(scope_a)
    store.sessions.create(NewSession(ROOT, "cli"))
    store.sessions.set_triage(ROOT, SessionTriage(settled_at=_T0, settled_through_run=True))
    store.sessions.stamp_user_message(ROOT, _T0 - 5)
    links = store.sessions.edit_linked_prs(ROOT, lambda e: link_pr(e, "owner/repo", 12, source="ship", now=_T0))
    assert [(link["repo"], link["number"]) for link in links] == [("owner/repo", 12)]
    _publish(store, ROOT, TIP)
    tip = store.sessions.get(TIP).as_session_row()
    # CONTRACT: the continuation joins the lineage's triage, last send and links.
    assert (tip["settled_at"], tip["settled_through_run"], tip["last_user_message_at"]) == (_T0, 1, _T0 - 5)
    assert tip["linked_prs"] == [{"repo": "owner/repo", "number": 12, "url": "https://github.com/owner/repo/pull/12",
                                  "state": "open", "watching": False, "source": "ship"}]
    # CONTRACT: an edit through any segment lands on every segment; a send never moves the stamp backwards.
    store.sessions.set_triage(TIP, SessionTriage(snoozed_until=_T0 + 60, snoozed_at=_T0))
    store.sessions.stamp_user_message(TIP, _T0 + 9)
    store.sessions.stamp_user_message(TIP, _T0 + 1)
    store.sessions.edit_linked_prs(TIP, lambda e: set_watching(e, "owner/repo", 12, True, now=_T0))
    for sid in (ROOT, TIP):
        row = store.sessions.get(sid).as_session_row()
        assert (row["settled_at"], row["snoozed_until"], row["last_user_message_at"]) == (None, _T0 + 60, _T0 + 9)
        assert row["linked_prs"][0]["watching"] is True
    # CONTRACT: the watcher's private snapshot never reaches a row.
    assert set(store.sessions.get(TIP).as_session_row()["linked_prs"][0]) == {"repo", "number", "url", "state", "watching",
                                                                             "source"}


def test_a_branch_copy_starts_clean_and_unknown_ids_change_nothing(backend, scope_a):
    store = backend.open(scope_a)
    store.sessions.create(NewSession(ROOT, "cli"))
    store.sessions.set_triage(ROOT, SessionTriage(settled_at=_T0))
    store.sessions.edit_linked_prs(ROOT, lambda e: link_pr(e, "owner/repo", 3, now=_T0))
    _publish(store, ROOT, BRANCH, _branched_from=str(ROOT))
    row = store.sessions.get(BRANCH).as_session_row()
    # CONTRACT: a branch is a new conversation: no triage, no links.
    assert (row["settled_at"], row["linked_prs"]) == (None, [])
    # CONTRACT: an unknown id is no write.
    assert store.sessions.set_triage(SessionId("nope"), SessionTriage(settled_at=_T0)) is False
    assert store.sessions.stamp_user_message(SessionId("nope"), _T0) is False
    assert store.sessions.edit_linked_prs(SessionId("nope"), lambda e: e) is None


def _sidebar(store, session_id: SessionId, command, request_id: str) -> dict:
    epoch = store.runtime.current_epoch() or store.runtime.begin_epoch(instance_id="instance-auto-settle")
    return store.runtime.mutate(epoch, principal_id="p", session_id=session_id, request_id=request_id,
                                expected_revision=store.sessions.get(session_id).runtime_revision, command=command,
                                owner=None).result


def _auto_settle(store, *sids: SessionId) -> list:
    return [store.sessions.get(sid).as_session_row()["auto_settle"] for sid in sids]


def test_auto_settle_is_a_lineage_wide_sidebar_edit_carried_by_a_continuation(backend, scope_a):
    store = backend.open(scope_a)
    store.sessions.create(NewSession(ROOT, "cli"))
    # CONTRACT: a fresh conversation follows the profile's settle rules (null on the row).
    assert _auto_settle(store, ROOT) == [None]
    assert _sidebar(store, ROOT, Sidebar(auto_settle="never"), "as-1")["auto_settle"] == "never"
    _publish(store, ROOT, TIP)
    # CONTRACT: the compression continuation joins the lineage's opt-out.
    assert _auto_settle(store, ROOT, TIP) == ["never", "never"]
    # CONTRACT: an edit that leaves the key out leaves the opt-out alone.
    result = _sidebar(store, TIP, Sidebar(pinned=True), "as-2")
    assert "auto_settle" not in result and _auto_settle(store, ROOT, TIP) == ["never", "never"]
    # CONTRACT: an explicit null clears it on every segment, through any segment.
    clear = parse_mutation("sidebar", {"auto_settle": None})
    assert clear.payload() == {"auto_settle": None}
    assert _sidebar(store, TIP, clear, "as-3")["auto_settle"] is None
    assert _auto_settle(store, ROOT, TIP) == [None, None]


def test_auto_settle_reaches_the_pr_watchers_rows(backend, scope_a):
    store = backend.open(scope_a)
    store.sessions.create(NewSession(ROOT, "cli"))
    store.sessions.edit_linked_prs(ROOT, lambda e: link_pr(e, "owner/repo", 7, now=_T0))
    _sidebar(store, ROOT, Sidebar(auto_settle="never"), "as-pr")
    # CONTRACT: the watcher reads the opt-out with the links.
    assert [(row["id"], row["auto_settle"]) for row in store.sessions.pr_link_rows()] == [(str(ROOT), "never")]


def test_a_branch_copy_does_not_inherit_auto_settle(backend, scope_a):
    store = backend.open(scope_a)
    store.sessions.create(NewSession(ROOT, "cli"))
    _sidebar(store, ROOT, Sidebar(auto_settle="never"), "as-b")
    _publish(store, ROOT, BRANCH, _branched_from=str(ROOT))
    # CONTRACT: a branch is a new conversation: it follows the profile's rules.
    assert _auto_settle(store, ROOT, BRANCH) == ["never", None]


@pytest.mark.parametrize("value", ["always", "Never", "", 1, True, {"never": True}])
def test_an_auto_settle_value_other_than_never_or_null_is_refused(value):
    with pytest.raises(AuthorityRefusal, match="^invalid_params$"):
        parse_mutation("sidebar", {"auto_settle": value})
