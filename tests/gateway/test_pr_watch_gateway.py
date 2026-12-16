"""Backend-owned triage, ``last_user_message_at`` and PR links through the real gateway: two profiles
on one multiplexed gateway (tests/gateway/test_local_producer_admission.py's harness), the canonical
wire, the dashboard HTTP routes and the state.db schema upgrade. Only the model call is stubbed."""
import json
import sqlite3

import pytest
import pytest_asyncio

from gateway.pr_watch import PrWatcher, deliver_pr_wake
from hermes_constants import get_hermes_home
from tests.fixtures.storage_seed import seed_messages, seed_session
from tests.gateway.test_local_producer_admission import _Gateway

REPO = "owner/repo"


@pytest_asyncio.fixture
async def gateway(tmp_path, monkeypatch):
    gateway = _Gateway(tmp_path, monkeypatch)
    beta_home = dict(gateway.homes)["beta"]
    config = json.loads((beta_home / "config.yaml").read_text())
    (beta_home / "config.yaml").write_text(json.dumps({**config, "sessions": {"settle_on_pr_close": False}}))
    (beta_home / ".env").write_text("GH_TOKEN=beta-token\n")
    await gateway.start()
    try:
        yield gateway
    finally:
        await gateway.stop()


async def _rpc(viewer, method, **params):
    reply = await viewer.dispatch({"id": method, "method": method, "params": params})
    return reply


@pytest.mark.asyncio
async def test_a_person_send_stamps_last_user_message_but_a_pr_watch_wake_does_not(gateway):
    sid = gateway.launch.session_id
    viewer = await gateway.watch(gateway.primary, sid)
    store = gateway.primary.persistence
    row_id = store.bindings.receipt(sid).current_target

    assert await deliver_pr_wake(gateway.primary, sid, "PR #12: checks failed (lint).\nhttps://example.test/12")
    await gateway.settled(gateway.primary, sid, 1)
    assert [turn.text.splitlines()[0] for turn in gateway.turns] == ["PR #12: checks failed (lint)."]
    assert store.sessions.get(row_id).last_user_message_at is None

    submitted = await _rpc(viewer, "prompt.submit", session_id=sid, input_id="typed-1", text="fix it")
    assert "result" in submitted, submitted
    await gateway.settled(gateway.primary, sid, 2)
    stamped = store.sessions.get(row_id).last_user_message_at
    assert stamped is not None
    listed = store.sessions.get(row_id).as_session_row()
    assert listed["last_user_message_at"] == stamped


@pytest.mark.asyncio
async def test_session_pr_link_links_watches_and_refuses_unknown_sessions(gateway):
    sid = gateway.launch.session_id
    viewer = await gateway.watch(gateway.primary, sid)
    linked = await _rpc(viewer, "session.pr_link", session_id=sid, action="link", repo=REPO, number=12,
                        url=f"https://github.com/{REPO}/pull/12", source="ship")
    assert linked["result"]["linked_prs"] == [{"repo": REPO, "number": 12, "url": f"https://github.com/{REPO}/pull/12",
                                               "state": "open", "watching": False, "source": "ship"}]
    watched = await _rpc(viewer, "session.pr_link", session_id=sid, action="watch", repo=REPO, number=12)
    assert watched["result"]["linked_prs"][0]["watching"] is True
    unknown = await _rpc(viewer, "session.pr_link", session_id="no-such-session", action="link", repo=REPO, number=1)
    assert "error" in unknown
    bad = await _rpc(viewer, "session.pr_link", session_id=sid, action="link", repo=REPO, number=0)
    assert "error" in bad


@pytest.mark.asyncio
async def test_a_secondary_profiles_watch_runs_under_its_own_config_and_credentials(gateway, monkeypatch):
    import os
    monkeypatch.delenv("GH_TOKEN", raising=False)
    from gateway.session_pr_links import apply_pr_link
    beta_session = gateway.create(gateway.secondary, gateway.connect(gateway.secondary), "beta-1", "gui")
    beta_store = gateway.secondary.persistence
    beta_row = beta_store.bindings.receipt(beta_session.session_id).current_target
    apply_pr_link(beta_store, beta_row, "link", REPO, 12)
    launch_row = gateway.primary.persistence.bindings.receipt(gateway.launch.session_id).current_target
    apply_pr_link(gateway.primary.persistence, launch_row, "link", REPO, 12)

    envs = []

    def merged(repo, number, cwd, *, base_env=None):
        envs.append(base_env or {})
        return {"state": "merged", "head": "h", "author": "me", "url": "", "mergeable": "unknown",
                "checks": [], "remarks": []}

    environ_before = dict(os.environ)
    quiet = dict(blockers=lambda *_: (), branch_pr=lambda *a, **k: None)
    await PrWatcher(gateway.secondary, read=merged, **quiet).run_pass()
    await PrWatcher(gateway.primary, read=merged, **quiet).run_pass()

    assert envs[0].get("GH_TOKEN") == "beta-token"
    assert envs[1].get("GH_TOKEN") != "beta-token"
    assert dict(os.environ) == environ_before
    # beta's config turns PR-close settling off; the launch profile keeps the default.
    assert beta_store.sessions.get(beta_row).settled_at is None
    assert gateway.primary.persistence.sessions.get(launch_row).settled_at is not None


@pytest.mark.asyncio
async def test_sidebar_triage_round_trips_through_the_canonical_mutation(gateway):
    from gateway.session_mutations import mutate_session
    from persistence.core.errors import AuthorityRefusal
    authority, sid = gateway.primary, gateway.launch.session_id
    actor = gateway.connect(authority).actor
    row_id = authority.persistence.bindings.receipt(sid).current_target
    revision = authority.persistence.sessions.get(row_id).runtime_revision
    triage = {"settled_at": None, "settled_through_run": False, "snoozed_until": 253402300799, "snoozed_at": 1000.5}
    result = await mutate_session(authority, actor, gateway.launch, {
        "session_id": sid, "request_id": "t1", "expected_revision": revision, "operation": "sidebar",
        "payload": {"triage": triage}})
    assert result["triage"] == {**triage, "snoozed_until": 253402300799.0}
    record = authority.persistence.sessions.get(row_id)
    assert (record.snoozed_until, record.snoozed_at, record.settled_at) == (253402300799.0, 1000.5, None)
    with pytest.raises(AuthorityRefusal) as refused:
        await mutate_session(authority, actor, gateway.launch, {
            "session_id": sid, "request_id": "t2", "expected_revision": record.runtime_revision,
            "operation": "sidebar", "payload": {"triage": {"settled_at": True}}})
    assert refused.value.reason == "invalid_params"


@pytest.mark.asyncio
async def test_auto_settle_round_trips_through_the_canonical_mutation(gateway):
    from gateway.session_mutations import mutate_session
    from persistence.core.errors import AuthorityRefusal
    authority, sid = gateway.primary, gateway.launch.session_id
    actor = gateway.connect(authority).actor
    row_id = authority.persistence.bindings.receipt(sid).current_target

    async def sidebar(request_id, payload):
        revision = authority.persistence.sessions.get(row_id).runtime_revision
        return await mutate_session(authority, actor, gateway.launch, {
            "session_id": sid, "request_id": request_id, "expected_revision": revision, "operation": "sidebar",
            "payload": payload})

    assert (await sidebar("a1", {"auto_settle": "never"}))["auto_settle"] == "never"
    assert authority.persistence.sessions.get(row_id).auto_settle == "never"
    assert authority.persistence.sessions.get(row_id).as_session_row()["auto_settle"] == "never"
    assert (await sidebar("a2", {"auto_settle": None}))["auto_settle"] is None
    assert authority.persistence.sessions.get(row_id).auto_settle is None
    with pytest.raises(AuthorityRefusal) as refused:
        await sidebar("a3", {"auto_settle": "always"})
    assert refused.value.reason == "invalid_params"


class TestHttpTriage:
    """PATCH /api/sessions/{id} {triage} and the /api/sessions row Desktop hydrates from."""

    @pytest.fixture(autouse=True)
    def _client(self, _isolate_hermes_home):
        try:
            from starlette.testclient import TestClient
        except ImportError:
            pytest.skip("fastapi/starlette not installed")
        from hermes_cli.web_server import _SESSION_HEADER_NAME, _SESSION_TOKEN, app
        self.client = TestClient(app)
        self.client.headers[_SESSION_HEADER_NAME] = _SESSION_TOKEN

    def _row(self, sid):
        return next(row for row in self.client.get("/api/sessions").json()["sessions"] if row["id"] == sid)

    def test_patch_triage_then_list(self):
        from persistence_assembly import open_persistence, profile_scope
        db = open_persistence(profile_scope())
        try:
            seed_session(db, "sess-1", "gui")
            seed_messages(db, "sess-1", {"role": "user", "content": "hello"})
        finally:
            db.close()
        row = self._row("sess-1")
        assert (row["settled_at"], row["snoozed_until"], row["linked_prs"]) == (None, None, [])
        snap = self.client.get("/api/sessions/sess-1/mutation-snapshot").json()
        patched = self.client.patch("/api/sessions/sess-1", json={
            "request_id": "h1", "expected_revision": snap["runtime_revision"],
            "triage": {"settled_at": 1765400000.25, "settled_through_run": True}})
        assert patched.status_code == 200, patched.text
        row = self._row("sess-1")
        assert (row["settled_at"], bool(row["settled_through_run"]), row["snoozed_until"]) == (1765400000.25, True, None)
        # Clearing: an edit replaces the whole state.
        snap = self.client.get("/api/sessions/sess-1/mutation-snapshot").json()
        cleared = self.client.patch("/api/sessions/sess-1", json={
            "request_id": "h2", "expected_revision": snap["runtime_revision"], "triage": {}})
        assert cleared.status_code == 200, cleared.text
        assert self._row("sess-1")["settled_at"] is None
        bad = self.client.patch("/api/sessions/sess-1", json={"request_id": "h3", "triage": {"settled_at": -1}})
        assert bad.status_code == 422

    def _patch(self, request_id, **body):
        snap = self.client.get("/api/sessions/sess-2/mutation-snapshot").json()
        return self.client.patch("/api/sessions/sess-2", json={
            "request_id": request_id, "expected_revision": snap["runtime_revision"], **body})

    def test_patch_auto_settle_sets_clears_and_an_absent_key_leaves_it(self):
        from persistence_assembly import open_persistence, profile_scope
        db = open_persistence(profile_scope())
        try:
            seed_session(db, "sess-2", "gui")
            seed_messages(db, "sess-2", {"role": "user", "content": "hello"})
        finally:
            db.close()
        assert self._row("sess-2")["auto_settle"] is None
        patched = self._patch("a1", auto_settle="never")
        assert patched.status_code == 200, patched.text
        assert self._row("sess-2")["auto_settle"] == "never"
        # A PATCH without the key (another sidebar edit) leaves the opt-out alone.
        assert self._patch("a2", pinned=True).status_code == 200
        assert self._row("sess-2")["auto_settle"] == "never"
        # An explicit null goes back to following the profile's settle rules.
        cleared = self._patch("a3", auto_settle=None)
        assert cleared.status_code == 200, cleared.text
        assert self._row("sess-2")["auto_settle"] is None
        assert self._patch("a4", auto_settle="always").status_code == 422


def test_an_older_state_db_gains_the_triage_and_link_columns(tmp_path):
    """A store from before these columns upgrades in place on open; its rows read as untriaged."""
    from persistence_assembly import open_persistence, profile_scope, store_location
    from persistence.sqlite._schema_ddl import SESSIONS_LIST_REVISION_TRIGGERS
    home = get_hermes_home()
    db = open_persistence(profile_scope(home=home))
    seed_session(db, "old-row", "gui")
    db.close()
    new_columns = ("settled_at", "settled_through_run", "snoozed_until", "snoozed_at", "last_user_message_at",
                   "linked_prs", "auto_settle")
    with sqlite3.connect(store_location(profile_scope(home=home))) as conn:
        for trigger in SESSIONS_LIST_REVISION_TRIGGERS:
            conn.execute(f"DROP TRIGGER IF EXISTS {trigger}")
        for column in new_columns:
            conn.execute(f"ALTER TABLE sessions DROP COLUMN {column}")
        assert not set(new_columns) & {row[1] for row in conn.execute("PRAGMA table_info(sessions)")}

    from persistence_assembly import close_stores_under
    close_stores_under(home)
    db = open_persistence(profile_scope(home=home))
    try:
        record = db.sessions.get("old-row")
        assert (record.settled_at, record.settled_through_run, record.linked_prs_json) == (None, False, None)
        assert record.auto_settle is None
        before = db.maintenance.session_projection_revision()
        from persistence.conversation.triage import SessionTriage
        db.sessions.set_triage("old-row", SessionTriage(settled_at=10.0))
        assert db.maintenance.session_projection_revision() != before, "a settle refreshes the sidebar listing"
    finally:
        db.close()


@pytest.mark.asyncio
async def test_slash_watch_runs_on_the_owner_for_a_local_chat(gateway):
    sid = gateway.launch.session_id
    viewer = await gateway.watch(gateway.primary, sid)
    on = await _rpc(viewer, "slash.exec", session_id=sid, command=f"/watch https://github.com/{REPO}/pull/12")
    assert on["result"]["type"] == "exec", on
    assert on["result"]["output"].startswith(f"Watching {REPO}#12")
    row_id = gateway.primary.persistence.bindings.receipt(sid).current_target
    assert gateway.primary.persistence.sessions.get(row_id).as_session_row()["linked_prs"][0]["watching"] is True
    off = await _rpc(viewer, "slash.exec", session_id=sid, command="/watch off")
    assert off["result"]["output"] == "Not watching any pull request in this chat."
    assert gateway.primary.persistence.sessions.get(row_id).as_session_row()["linked_prs"][0]["watching"] is False
