"""The gateway's PR watcher (gateway/pr_watch.py): auto-settle on merge/close, the watch wakes and
T3 Code's stop rules, branch auto-link, and links through ``session.pr_link``.

Real store (a temp HERMES_HOME), real config reads; gh is replaced by a fake read function, and the
wake by a recorder (the real admission path is covered in test_pr_watch_gateway.py).
"""
import sqlite3
from types import SimpleNamespace

import pytest

import hermes_yaml as yaml
from gateway.pr_watch import PrWatcher
from gateway.pr_watch_rules import READ_FAILURE_LIMIT, WAKE_LIMIT, SettleRules, settle_verdict
from gateway.session_pr_links import apply_pr_link, plan_watch
from hermes_cli.web_git_ship import PrReadError
from hermes_constants import get_hermes_home
from persistence.conversation.pr_links import parse_pr_reference
from persistence.authority.runtime import Sidebar
from persistence.conversation.triage import SessionTriage
from tests.fixtures.storage_seed import seed_session

REPO = "owner/repo"


def _check(name, state):
    return {"name": name, "state": state, "url": ""}


def _read(state="open", head="h1", checks=(), mergeable="mergeable", remarks=(), author="me"):
    return {"state": state, "head": head, "author": author, "url": "", "mergeable": mergeable,
            "checks": list(checks), "remarks": list(remarks)}


def _remark(rid, author="reviewer", body="please rename this", kind="comment", at="2026-12-10T10:00:00Z"):
    return {"id": rid, "kind": kind, "author": author, "state": "", "body": body, "at": at}


class FakeGh:
    """``pr_watch_read`` stand-in: returns the queued read for each PR, or raises a read failure."""

    def __init__(self):
        self.reads = {}
        self.envs = []

    def set(self, number, read):
        self.reads[number] = read

    def __call__(self, repo, number, cwd, *, base_env=None):
        self.envs.append(base_env)
        value = self.reads[number]
        if isinstance(value, Exception):
            raise value
        return value


@pytest.fixture
def world(tmp_path):
    from persistence_assembly import open_persistence, profile_scope
    store = open_persistence(profile_scope())
    authority = SimpleNamespace(persistence=store, profile_id="fixture", sessions={},
                                runner=SimpleNamespace(config=SimpleNamespace(multiplex_profiles=False)))
    gh, woken, blocked = FakeGh(), [], {}

    async def wake(_authority, sid, text):
        woken.append((sid, text))
        return True

    watcher = PrWatcher(authority, read=gh, wake=wake, branch_pr=lambda *a, **k: None,
                        blockers=lambda _a, sid, _k: blocked.get(sid, ()))
    try:
        yield SimpleNamespace(store=store, watcher=watcher, gh=gh, woken=woken, blocked=blocked, tmp=tmp_path)
    finally:
        store.close()


def _config(**sessions):
    (get_hermes_home() / "config.yaml").write_text(yaml.safe_dump({"sessions": sessions}))


def _session(world, sid="s1", *, link=12, watching=False):
    seed_session(world.store, sid, "gui")
    if link:
        apply_pr_link(world.store, sid, "watch" if watching else "link", REPO, link)
    return sid


def _links(world, sid="s1"):
    from persistence.conversation.pr_links import parse_linked_prs
    return parse_linked_prs(world.store.sessions.get(sid).linked_prs_json)


def _settled(world, sid="s1"):
    return world.store.sessions.get(sid).settled_at is not None


# ── auto-settle ─────────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_a_merged_linked_pr_settles_its_conversation_once(world):
    _session(world)
    world.gh.set(12, _read(state="merged"))
    await world.watcher.run_pass()
    assert _settled(world)
    assert _links(world)[0]["state"] == "merged" and _links(world)[0]["settle_handled"] is True
    # The person un-settles it: the closure was already acted on, so a later pass leaves it alone.
    world.store.sessions.set_triage("s1", SessionTriage())
    await world.watcher.run_pass()
    assert not _settled(world)
    assert world.woken == []  # an unwatched PR never wakes the agent


@pytest.mark.asyncio
async def test_a_closed_pr_settles_but_one_still_open_holds_the_conversation(world):
    _session(world)
    apply_pr_link(world.store, "s1", "link", REPO, 13)
    world.gh.set(12, _read(state="closed"))
    world.gh.set(13, _read(state="open"))
    await world.watcher.run_pass()
    assert not _settled(world)
    world.gh.set(13, _read(state="closed"))
    await world.watcher.run_pass()
    assert _settled(world)


@pytest.mark.parametrize("blocker", ["turn", "request", "background"])
@pytest.mark.asyncio
async def test_each_blocker_holds_auto_settle_until_it_clears(world, blocker):
    _session(world)
    world.gh.set(12, _read(state="merged"))
    world.blocked["s1"] = (blocker,)
    await world.watcher.run_pass()
    assert not _settled(world)
    assert not _links(world)[0].get("settle_handled")
    world.blocked.clear()
    await world.watcher.run_pass()
    assert _settled(world)


@pytest.mark.asyncio
async def test_a_watched_pr_holds_auto_settle_until_its_watch_ends(world):
    _session(world, watching=True)
    world.gh.set(12, _read())
    await world.watcher.run_pass()  # baseline
    world.gh.set(12, _read(state="merged"))
    await world.watcher.run_pass()  # the merge wake ends the watch; the row still showed it watching
    assert [text.splitlines()[0] for _, text in world.woken] == ["PR #12: merged. Stopped watching it."]
    assert not _links(world)[0]["watching"]
    assert not _settled(world)
    await world.watcher.run_pass()
    assert _settled(world)


@pytest.mark.parametrize("sessions", [{"settle_on_pr_close": False}, {"keep_chats_with_pr": True}])
@pytest.mark.asyncio
async def test_config_turns_auto_settle_off(world, sessions):
    _config(**sessions)
    _session(world)
    world.gh.set(12, _read(state="merged"))
    await world.watcher.run_pass()
    assert not _settled(world)
    assert _links(world)[0]["state"] == "merged"


def _set_auto_settle(world, value, sid="s1"):
    """Desktop's right-click → Auto-settle, through the canonical sidebar mutation."""
    store = world.store
    epoch = store.runtime.current_epoch() or store.runtime.begin_epoch(instance_id="pr-watch-test")
    revision = store.sessions.get(sid).runtime_revision
    store.runtime.mutate(epoch, principal_id="p", session_id=sid, request_id=f"auto-settle-{value}-{revision}",
                         expected_revision=revision, command=Sidebar(auto_settle=value), owner=None)


@pytest.mark.asyncio
async def test_a_chat_set_to_never_auto_settle_is_left_alone_until_it_follows_settings_again(world):
    _session(world)
    _set_auto_settle(world, "never")
    world.gh.set(12, _read(state="merged"))
    await world.watcher.run_pass()
    assert not _settled(world)
    # The closure is not recorded, so going back to Follow settings still settles it.
    assert _links(world)[0]["state"] == "merged" and not _links(world)[0].get("settle_handled")
    await world.watcher.run_pass()
    assert not _settled(world)
    _set_auto_settle(world, None)
    await world.watcher.run_pass()
    assert _settled(world) and _links(world)[0]["settle_handled"] is True


@pytest.mark.asyncio
async def test_never_auto_settle_still_ends_the_watch_on_merge(world):
    _session(world, watching=True)
    _set_auto_settle(world, "never")
    world.gh.set(12, _read())
    await world.watcher.run_pass()  # baseline
    world.gh.set(12, _read(state="merged"))
    await world.watcher.run_pass()
    await world.watcher.run_pass()
    assert [text.splitlines()[0] for _, text in world.woken] == ["PR #12: merged. Stopped watching it."]
    assert not _links(world)[0]["watching"] and not _settled(world)


def test_auto_settle_reaches_the_project_tree_row(world):
    from tui_gateway.methods_projects import _project_tree_row
    _session(world)
    _set_auto_settle(world, "never")
    entry = world.store.sessions.summary("s1")
    assert _project_tree_row(entry)["auto_settle"] == "never"


_MERGED = [{"repo": REPO, "number": 12, "state": "merged"}]


@pytest.mark.parametrize(("kwargs", "verdict"), [
    ({}, "settle"),
    ({"auto_settle": None}, "settle"),
    ({"auto_settle": "never"}, "none"),
    ({"auto_settle": "never", "blockers": ("turn",)}, "none"),
    ({"auto_settle": "never", "settled": True}, "none"),
    ({"auto_settle": "never", "rules": SettleRules(settle_on_pr_close=False)}, "none"),
])
def test_settle_verdict_leaves_a_never_chat_alone_without_recording_the_closure(kwargs, verdict):
    call = {"settled": False, "rules": SettleRules(), "blockers": (), **kwargs}
    assert settle_verdict(_MERGED, **call) == verdict
    # An open PR is still nothing to act on, whatever the chat's setting.
    assert settle_verdict([{**_MERGED[0], "state": "open"}], **call) == "none"


@pytest.mark.asyncio
async def test_absent_config_keys_mean_settle_on_close(world):
    _config(other=True)
    _session(world)
    world.gh.set(12, _read(state="closed"))
    await world.watcher.run_pass()
    assert _settled(world)


# ── watch wakes ─────────────────────────────────────────────────────────────────────────────────


async def _watched(world):
    _session(world, watching=True)
    world.gh.set(12, _read(checks=[_check("lint", "pending"), _check("test", "pending")],
                           remarks=[_remark("old")]))
    await world.watcher.run_pass()
    assert world.woken == [], "the first read is the baseline"


def _told(world):
    return [text.splitlines()[0] for _, text in world.woken]


@pytest.mark.asyncio
async def test_failed_checks_wake_once_per_head(world):
    await _watched(world)
    world.gh.set(12, _read(checks=[_check("lint", "failure"), _check("test", "pending")], remarks=[_remark("old")]))
    await world.watcher.run_pass()
    await world.watcher.run_pass()
    assert _told(world) == ["PR #12: checks failed (lint)."]
    # A push resets what was told: the same failure on the new head is news again.
    world.gh.set(12, _read(head="h2", checks=[_check("lint", "failure")], remarks=[_remark("old")]))
    await world.watcher.run_pass()
    assert _told(world)[-1] == "PR #12: checks failed (lint)."
    assert world.store.sessions.get("s1").last_user_message_at is None


@pytest.mark.asyncio
async def test_all_checks_passing_wakes(world):
    await _watched(world)
    world.gh.set(12, _read(checks=[_check("lint", "success"), _check("test", "success")], remarks=[_remark("old")]))
    await world.watcher.run_pass()
    assert _told(world) == ["PR #12: all 2 checks passed."]


@pytest.mark.asyncio
async def test_comments_and_reviews_from_others_wake_but_the_authors_own_do_not(world):
    await _watched(world)
    pending = [_check("lint", "pending")]
    world.gh.set(12, _read(checks=pending, remarks=[_remark("old"), _remark("mine", author="me")]))
    await world.watcher.run_pass()
    assert world.woken == []
    world.gh.set(12, _read(checks=pending, remarks=[_remark("old"), _remark("mine", author="me"),
                                                    _remark("r1", kind="review", body="", author="alice")]))
    await world.watcher.run_pass()
    assert _told(world) == ["PR #12: 1 new comment or reviews: alice (review): reviewed."]


@pytest.mark.asyncio
async def test_a_merge_conflict_wakes(world):
    await _watched(world)
    world.gh.set(12, _read(checks=[_check("lint", "pending")], mergeable="conflicting", remarks=[_remark("old")]))
    await world.watcher.run_pass()
    await world.watcher.run_pass()
    assert _told(world) == ["PR #12: has merge conflicts with its base branch."]


@pytest.mark.parametrize("state,told", [("merged", "PR #12: merged. Stopped watching it."),
                                        ("closed", "PR #12: was closed without merging. Stopped watching it.")])
@pytest.mark.asyncio
async def test_merge_or_close_wakes_and_ends_the_watch(world, state, told):
    await _watched(world)
    world.gh.set(12, _read(state=state))
    await world.watcher.run_pass()
    assert _told(world) == [told]
    assert _links(world)[0]["watching"] is False and "watch" not in _links(world)[0]


# ── stop rules ──────────────────────────────────────────────────────────────────────────────────


@pytest.mark.asyncio
async def test_an_explicit_stop_ends_the_watch(world):
    await _watched(world)
    apply_pr_link(world.store, "s1", "unwatch", REPO, 12)
    world.gh.set(12, _read(checks=[_check("lint", "failure")]))
    await world.watcher.run_pass()
    assert world.woken == []
    assert _links(world)[0]["watching"] is False


@pytest.mark.asyncio
async def test_settling_or_archiving_ends_the_watch_without_a_wake(world):
    await _watched(world)
    world.store.sessions.set_triage("s1", SessionTriage(settled_at=1.0))
    world.gh.set(12, _read(checks=[_check("lint", "failure")]))
    await world.watcher.run_pass()
    assert world.woken == [] and _links(world)[0]["watching"] is False

    _session(world, "s2", link=14, watching=True)
    world.store.sessions.set_archived("s2", True)
    world.gh.set(14, _read(checks=[_check("lint", "failure")]))
    await world.watcher.run_pass()
    assert world.woken == [] and _links(world, "s2")[0]["watching"] is False


@pytest.mark.asyncio
async def test_ten_comment_only_wakes_in_a_row_end_the_watch(world):
    await _watched(world)
    remarks = [_remark("old")]
    for i in range(WAKE_LIMIT):
        remarks.append(_remark(f"bot-{i}", author="ci-bot", body=f"ping {i}"))
        world.gh.set(12, _read(checks=[_check("lint", "pending")], remarks=list(remarks)))
        await world.watcher.run_pass()
    assert len(world.woken) == WAKE_LIMIT
    assert "Stopped watching it after 10 comment-only updates" in world.woken[-1][1]
    assert _links(world)[0]["watching"] is False


@pytest.mark.asyncio
async def test_check_news_resets_the_comment_only_count(world):
    await _watched(world)
    remarks = [_remark("old")]
    for i in range(WAKE_LIMIT - 1):
        remarks.append(_remark(f"bot-{i}", author="ci-bot"))
        world.gh.set(12, _read(checks=[_check("lint", "pending")], remarks=list(remarks)))
        await world.watcher.run_pass()
    world.gh.set(12, _read(checks=[_check("lint", "failure")], remarks=list(remarks)))
    await world.watcher.run_pass()
    remarks.append(_remark("bot-late", author="ci-bot"))
    world.gh.set(12, _read(checks=[_check("lint", "failure")], remarks=list(remarks)))
    await world.watcher.run_pass()
    assert _links(world)[0]["watching"] is True


@pytest.mark.asyncio
async def test_eight_failed_reads_in_a_row_end_the_watch_and_say_so(world):
    await _watched(world)
    world.gh.set(12, PrReadError("HTTP 502"))
    for _ in range(READ_FAILURE_LIMIT - 1):
        await world.watcher.run_pass()
    assert _links(world)[0]["watching"] is True and world.woken == []
    # A good read in between starts the count over.
    world.gh.set(12, _read(checks=[_check("lint", "pending")], remarks=[_remark("old")]))
    await world.watcher.run_pass()
    world.gh.set(12, PrReadError("gh: not logged in"))
    for _ in range(READ_FAILURE_LIMIT - 1):
        await world.watcher.run_pass()
    assert _links(world)[0]["watching"] is True
    await world.watcher.run_pass()
    assert _links(world)[0]["watching"] is False
    assert "could not be read 8 times in a row" in world.woken[-1][1]


@pytest.mark.asyncio
async def test_read_failures_on_an_unwatched_link_never_settle_or_wake(world):
    _session(world)
    world.gh.set(12, PrReadError("offline"))
    for _ in range(READ_FAILURE_LIMIT + 1):
        await world.watcher.run_pass()
    assert world.woken == [] and not _settled(world)
    assert _links(world)[0]["state"] == "open"


# ── links ───────────────────────────────────────────────────────────────────────────────────────


def _set_branch(world, sid, branch, root):
    from persistence_assembly import profile_scope, store_location
    with sqlite3.connect(store_location(profile_scope())) as conn:
        conn.execute("UPDATE sessions SET git_branch = ?, git_repo_root = ? WHERE id = ?", (branch, str(root), sid))


@pytest.mark.asyncio
async def test_an_open_pr_on_an_unsettled_conversations_branch_is_linked(world):
    root = world.tmp / "acme-web"
    root.mkdir()
    _session(world, "s1", link=None)
    _session(world, "s2", link=None)
    _set_branch(world, "s1", "feat/login", root)
    _set_branch(world, "s2", "feat/other", root)
    world.store.sessions.set_triage("s2", SessionTriage(settled_at=1.0))
    asked = []

    def branch_pr(cwd, branch, *, base_env=None):
        asked.append(branch)
        return (REPO, 31, f"https://github.com/{REPO}/pull/31")

    world.watcher.branch_pr = branch_pr
    await world.watcher.run_pass()
    assert asked == ["feat/login"]
    [link] = _links(world, "s1")
    assert (link["repo"], link["number"], link["source"], link["watching"]) == (REPO, 31, "branch", False)
    assert _links(world, "s2") == []
    row = world.store.sessions.get("s1").as_session_row()
    assert row["linked_prs"] == [{"repo": REPO, "number": 31, "url": f"https://github.com/{REPO}/pull/31",
                                  "state": "open", "watching": False, "source": "branch"}]


def test_links_are_lineage_wide_and_survive_compression(world):
    from persistence import SessionId
    from persistence.conversation.lineage import CompressionChild
    from persistence.conversation.messages import NewMessage
    seed_session(world.store, "root", "gui")
    apply_pr_link(world.store, "root", "link", REPO, 7, source="ship")
    world.store.sessions.set_triage("root", SessionTriage(settled_at=5.0, settled_through_run=True))
    world.store.lineage.publish_compression_child(
        SessionId("root"), CompressionChild(session_id=SessionId("tip"), source="gui"),
        (NewMessage(role="assistant", content="summary"),), require_compression_lease=False)
    tip = world.store.sessions.get("tip")
    assert (tip.settled_at, tip.settled_through_run) == (5.0, True)
    assert [(l["number"], l["source"]) for l in tip.as_session_row()["linked_prs"]] == [(7, "ship")]
    apply_pr_link(world.store, "tip", "watch", REPO, 7)
    assert _links(world, "root")[0]["watching"] is True


def test_watch_requires_an_open_pr_and_unknown_sessions_are_refused(world):
    from persistence.core.errors import AuthorityRefusal
    _session(world)
    world.store.sessions.edit_linked_prs("s1", lambda entries: [{**entries[0], "state": "merged"}])
    with pytest.raises(AuthorityRefusal) as merged:
        apply_pr_link(world.store, "s1", "watch", REPO, 12)
    assert merged.value.reason == "invalid_params"
    with pytest.raises(AuthorityRefusal) as missing:
        apply_pr_link(world.store, "nope", "link", REPO, 1)
    assert missing.value.reason == "not_found"


def test_slash_watch_plans_against_the_chats_links():
    one = [{"repo": REPO, "number": 12, "state": "open", "watching": False}]
    two = one + [{"repo": REPO, "number": 13, "state": "open", "watching": True}]
    assert plan_watch("", one) == [("watch", REPO, 12)]
    assert plan_watch("13", two) == [("watch", REPO, 13)]
    assert plan_watch("off", two) == [("unwatch", REPO, 13)]
    assert plan_watch(f"https://github.com/{REPO}/pull/40", []) == [("watch", REPO, 40)]
    assert plan_watch("", two).startswith("Several pull requests")
    assert plan_watch("", []).startswith("No open pull request")
    assert plan_watch("off", one) == "Not watching any pull request in this chat."
    assert parse_pr_reference("owner/repo#5") == (REPO, 5)
    assert parse_pr_reference("5", default_repo=REPO) == (REPO, 5)
    assert parse_pr_reference("5") is None
