"""`worktree` / `worktree_sync` are documented config keys (user guide, Git Worktree Isolation) that the
CLI reads and Desktop's new chats follow. Unregistered, `hermes config set worktree true` warned that
Hermes "may not read it" and suggested `worktrees`, the unrelated sweep section."""

import os
from unittest.mock import patch

import pytest

from hermes_cli.config import load_config, set_config_value


@pytest.fixture(autouse=True)
def _isolated_hermes_home(tmp_path):
    (tmp_path / ".env").touch()
    with patch.dict(os.environ, {"HERMES_HOME": str(tmp_path)}):
        yield tmp_path


@pytest.mark.parametrize(("key", "raw", "expected"), [("worktree", "true", True), ("worktree_sync", "false", False)])
def test_worktree_keys_set_without_an_unknown_key_notice_and_load_back(key, raw, expected, capsys):
    set_config_value(key, raw)

    assert "not a recognized config key" not in capsys.readouterr().out
    assert load_config()[key] is expected
