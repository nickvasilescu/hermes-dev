"""Opt-in engine selection, projection and tool boundaries."""

from types import SimpleNamespace

import pytest

from hermes_constants import reset_hermes_home_override, set_hermes_home_override


def test_selection_follows_session_across_processes_not_profiles(tmp_path):
    from agent.pi.mode import get_mode, set_mode

    token = set_hermes_home_override(str(tmp_path / 'one'))
    try:
        assert get_mode('sms/../../abc') == 'hermes'
        set_mode('sms/../../abc', 'pi')
        assert get_mode('sms/../../abc') == 'pi'
        assert get_mode('other') == 'hermes'
        nested = set_hermes_home_override(str(tmp_path / 'two'))
        try:
            assert get_mode('sms/../../abc') == 'hermes'
        finally:
            reset_hermes_home_override(nested)
        set_mode('sms/../../abc', 'hermes')
        assert get_mode('sms/../../abc') == 'hermes'
        with pytest.raises(ValueError):
            set_mode('', 'pi')
    finally:
        reset_hermes_home_override(token)


def test_pi_only_sees_visible_recent_dialogue_and_allowed_tools():
    from agent.pi.turn import prepare_request

    agent = SimpleNamespace(
        provider="openai-codex", model="gpt-6.3-astra", reasoning_config={"effort": "low"},
        tools=[{"function": {"name": x}} for x in ("read_file", "memory", "terminal")],
        valid_tool_names={"read_file", "memory"},
    )
    messages = [
        {"role": "system", "content": "private"},
        {"role": "user", "content": "Remember blue"},
        {"role": "tool", "content": "raw"},
        {"role": "assistant", "content": "Got it", "reasoning": "private"},
        {"role": "user", "content": "What color?"},
    ]
    r = prepare_request(agent, messages, "What color?")
    assert r["history"] == [messages[1], {"role": "assistant", "content": "Got it"}]
    assert r["tools"] == [{"name": "read_file"}]
    assert r["thinking"] == "low"
    agent.provider = "another"
    with pytest.raises(ValueError, match="openai-codex"):
        prepare_request(agent, messages, "What color?")


def test_pi_excludes_compaction_and_injected_history():
    from agent.pi.turn import prepare_request

    agent = SimpleNamespace(provider="openai-codex", model="test", reasoning_config={}, tools=[], valid_tool_names=set())
    messages = [
        {"role": "user", "content": "prior tool output", "_compressed_summary": True},
        {"role": "assistant", "content": "old summary", "_compressed_summary": True},
        {"role": "user", "content": "runtime snapshot", "_todo_snapshot_synthetic": True},
        {"role": "user", "content": "question plus memory and notes", "display_metadata": {"typed_ask": "question"}},
        {"role": "user", "content": [{"type": "text", "text": "legacy ask"},
                                      {"type": "text", "text": "injected note"}]},
        {"role": "user", "content": "next"},
    ]
    assert prepare_request(agent, messages, "next")["history"] == [{"role": "user", "content": "question"}]
    messages.insert(0, {"role": "tool", "data_use": ["restricted"]})
    with pytest.raises(ValueError, match="restricted"):
        prepare_request(agent, messages, "next")


def test_cached_agent_selection_is_next_turn_only_and_does_not_change_default(monkeypatch, tmp_path):
    from agent.pi.mode import set_mode
    from run_agent import AIAgent
    from tests.fakes.fake_llm_provider import FakeLLMServer, Text, write_hermes_home

    with FakeLLMServer([Text("normal")]) as server:
        home = write_hermes_home(tmp_path / ".hermes", server.base_url)
        monkeypatch.setenv("HERMES_HOME", str(home))
        agent = AIAgent(model="fake-model", provider="custom", base_url=server.base_url,
                        api_key="test", quiet_mode=True, skip_memory=True, skip_context_files=True)
        try:
            set_mode(agent.session_id, "pi")
            blocked = agent.run_conversation("hello")
            assert not blocked["completed"] and "openai-codex" in blocked["final_response"]
            set_mode(agent.session_id, "hermes")
            normal = agent.run_conversation("go", conversation_history=blocked["messages"])
            assert normal["completed"] and normal["final_response"] == "normal"
        finally:
            agent.close()


def test_pi_turn_uses_hermes_file_tool_stream_and_history(tmp_path, monkeypatch):
    from agent.pi import turn
    from agent.pi.mode import set_mode
    from persistence_assembly import open_persistence, profile_scope
    from run_agent import AIAgent

    monkeypatch.setenv("HERMES_HOME", str(tmp_path))
    sample = tmp_path / "sample.txt"
    sample.write_text("label-36")
    deltas = []
    agent = AIAgent(persistence=open_persistence(profile_scope(home=tmp_path)),
                    provider="openai-codex", model="gpt-6.3-astra", api_mode="codex_responses",
                    base_url="http://127.0.0.1:1/v1", api_key="test", quiet_mode=True,
                    skip_memory=True, skip_context_files=True, enabled_toolsets=["file"],
                    stream_delta_callback=deltas.append)

    def exchange(request, handle, interrupted):
        assert request["history"][-1]["content"] == "Blue"
        assert "terminal" not in {t["name"] for t in request["tools"]}
        handle({"type": "response", "stopReason": "toolUse", "text": ""})
        result = handle({"type": "tool", "name": "read_file", "args": {"path": str(sample)}})
        assert "label-36" in result
        handle({"type": "delta", "text": "Found it."})
        handle({"type": "response", "stopReason": "stop", "text": "Found it."})

    monkeypatch.setattr(turn, "pi_unavailable_reason", lambda: "")
    monkeypatch.setattr(turn, "drive", exchange)
    set_mode(agent.session_id, "pi")
    try:
        result = agent.run_conversation("Read the sample", conversation_history=[
            {"role": "user", "content": "Color?"}, {"role": "assistant", "content": "Blue"}])
        assert result["completed"] and result["api_calls"] == 2
        assert [m["role"] for m in result["messages"][-4:]] == ["user", "assistant", "tool", "assistant"]
        assert result["messages"][-2]["name"] == "read_file"
        assert "Found it." in "".join(d for d in deltas if d)
    finally:
        agent.close()


def test_pi_rechecks_tool_access_when_the_worker_requests_a_tool():
    from agent.pi.turn import PiTurn

    agent = SimpleNamespace(valid_tool_names={"memory"}, _interrupt_requested=False)
    turn = PiTurn(agent, None, None)
    turn.tools = {"read_file"}
    for name in ["memory", "read_file", "bash"]:
        with pytest.raises(ValueError, match="allowed tools"):
            turn.handle({"type": "tool", "name": name, "args": {}})
