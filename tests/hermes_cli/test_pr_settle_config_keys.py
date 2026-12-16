"""`sessions.settle_on_pr_close` / `sessions.keep_chats_with_pr` are the PR settle rules Desktop reads
(and the gateway's PR watcher will). They live outside DEFAULT_CONFIG (config_defaults.py is at its
line cap), registered with their readers in config_runtime_keys.CORE_RUNTIME_KEYS."""

import argparse
import json
import os
from unittest.mock import patch

import pytest

from hermes_cli.config import config_command, load_config, set_config_value


@pytest.fixture(autouse=True)
def _isolated_hermes_home(tmp_path):
    (tmp_path / ".env").touch()
    with patch.dict(os.environ, {"HERMES_HOME": str(tmp_path)}):
        yield tmp_path


@pytest.mark.parametrize(
    ("key", "raw", "expected"),
    [("settle_on_pr_close", "false", False), ("keep_chats_with_pr", "true", True)],
)
def test_pr_settle_keys_set_without_an_unknown_key_notice_and_load_back(key, raw, expected, capsys):
    set_config_value(f"sessions.{key}", raw)

    assert "not a recognized config key" not in capsys.readouterr().out
    sessions = load_config()["sessions"]
    assert sessions[key] is expected
    # The sparse write keeps the section's other keys at their defaults.
    assert sessions["retention_days"] == 90


def test_pr_settle_keys_read_back_through_config_get(capsys):
    set_config_value("sessions.keep_chats_with_pr", "true")
    capsys.readouterr()

    config_command(argparse.Namespace(config_command="get", key="sessions.keep_chats_with_pr", json=True))
    captured = capsys.readouterr()

    assert json.loads(captured.out) is True
    assert "not a recognized config key" not in captured.err


def test_unset_pr_settle_keys_are_absent_so_readers_apply_their_defaults():
    # Desktop treats an absent key as its default (settle on: true, keep: false); seeding either
    # into DEFAULT_CONFIG would write it into every profile's config on the next save.
    assert "settle_on_pr_close" not in load_config()["sessions"]
    assert "keep_chats_with_pr" not in load_config()["sessions"]
