"""``hermes pr watch|unwatch|link`` (hermes_cli/subcommands/pr.py): what it asks the owner for."""
import argparse
from contextlib import asynccontextmanager

import pytest

from hermes_cli.subcommands import pr as pr_cmd


def _parse(*argv):
    parser = argparse.ArgumentParser()
    pr_cmd.build_pr_parser(parser.add_subparsers())
    return parser.parse_args(["pr", *argv])


@pytest.fixture
def owner(monkeypatch):
    calls = []

    class Client:
        async def rpc(self, method, **params):
            calls.append((method, params))
            return {"linked_prs": [{"repo": params["repo"], "number": params["number"],
                                    "watching": params["action"] == "watch"}]}

    @asynccontextmanager
    async def connect_gateway():
        yield Client()

    from hermes_cli import gateway_client
    monkeypatch.setattr(gateway_client, "connect_gateway", connect_gateway)
    return calls


def test_watch_defaults_to_the_agents_own_conversation(owner, monkeypatch, capsys):
    monkeypatch.setenv("HERMES_SESSION_ID", "chat-1")
    args = _parse("watch", "https://github.com/owner/repo/pull/12")
    assert args.func(args) == 0
    assert owner == [("session.pr_link", {"session_id": "chat-1", "action": "watch", "repo": "owner/repo", "number": 12})]
    assert "Watching owner/repo#12." in capsys.readouterr().out


def test_a_bare_number_needs_a_repo(owner, monkeypatch, tmp_path):
    monkeypatch.setenv("HERMES_SESSION_ID", "chat-1")
    monkeypatch.chdir(tmp_path)  # not a checkout: no origin to read the repo from
    with pytest.raises(SystemExit):
        pr_cmd.resolve_target(_parse("unwatch", "12"))
    args = _parse("unwatch", "12", "--repo", "owner/repo", "--session", "chat-2")
    assert args.func(args) == 0
    assert owner[-1] == ("session.pr_link", {"session_id": "chat-2", "action": "unwatch", "repo": "owner/repo",
                                             "number": 12})


def test_without_a_conversation_it_refuses(monkeypatch):
    monkeypatch.delenv("HERMES_SESSION_ID", raising=False)
    with pytest.raises(SystemExit):
        pr_cmd.resolve_target(_parse("watch", "owner/repo#3"))
