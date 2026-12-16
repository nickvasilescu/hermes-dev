"""Pi plans the turn; Hermes remains authoritative for tools, approvals and persistence."""

import json
import logging
from uuid import uuid4

from agent.iteration_budget import allows_another_model_call
from agent.message_metadata import data_use_requirement, is_compaction_scaffolding, withheld_prompt_text
from agent.pi.bridge import PiError, drive
from agent.pi.mode import pi_unavailable_reason
from agent.prompt_cache_lifecycle import session_totals_lock
from agent.transports.types import NormalizedResponse, ToolCall
from agent.turn_context import _previous_user_message_text
from agent.turn_final_response import finish_text_response
from agent.turn_iteration_prep import begin_iteration
from agent.turn_tool_round import run_tool_round
from agent.turn_usage import add_session_usage, queue_usage
from agent.usage_pricing import CanonicalUsage
from session_rules.turns import is_compaction_summary_message

logger = logging.getLogger(__name__)
_ALLOWED = frozenset({"read_file", "write_file", "patch", "search_files", "terminal"})


def _dialogue(messages):
    # No system prompts, reasoning, tool output, provider sidecars or synthetic metadata.
    rows = []
    remaining = 32_000
    for message in reversed(messages):
        role, text = message.get("role"), message.get("content")
        if role not in {"user", "assistant"} or message.get("tool_calls") or not isinstance(text, str):
            continue
        if is_compaction_scaffolding(message) or is_compaction_summary_message(message):
            continue
        if role == "user":
            if withheld_prompt_text(message) is not None:
                continue
            # Persisted multimodal content can include injected notes. Use the same
            # typed-ask projection as Hermes, not the flattened storage representation.
            text = _previous_user_message_text([message])
        if not text.strip():
            continue
        rows.append({"role": role, "content": text[-remaining:]})
        remaining -= len(text)
        if remaining <= 0 or len(rows) >= 20:
            break
    return list(reversed(rows))


def prepare_request(agent, messages, prompt):
    if agent.provider != "openai-codex":
        raise PiError("Pi requires an openai-codex model.")
    if not isinstance(prompt, str) or not prompt.strip():
        raise PiError("Pi currently supports text only.")
    if data_use_requirement(messages):
        raise PiError("Pi cannot process a conversation with restricted connector data.")
    reasoning = agent.reasoning_config or {}
    effort = reasoning.get("effort", "medium") if reasoning.get("enabled", True) else "off"
    allowed = _ALLOWED.intersection(agent.valid_tool_names)
    tools = [t["function"] for t in agent.tools or () if t.get("function", {}).get("name") in allowed]
    return {
        "prompt": prompt, "history": _dialogue(messages[:-1]), "tools": tools,
        "model": agent.model.removeprefix("openai-codex/"),
        "thinking": {"none": "off", "minimal": "low"}.get(effort, effort or "medium"),
    }


def _usage(agent, raw):
    # This is a projection, not the Hermes prompt: don't re-calibrate its compressor/cache.
    counts = dict(input_tokens=raw.get("input", 0), output_tokens=raw.get("output", 0),
                  cache_read_tokens=raw.get("cacheRead", 0), cache_write_tokens=raw.get("cacheWrite", 0),
                  reasoning_tokens=raw.get("reasoning", 0))
    usage = CanonicalUsage(**counts)
    with session_totals_lock(agent):
        agent.session_api_calls += 1
        add_session_usage(agent, usage, prompt_tokens=usage.prompt_tokens,
                          completion_tokens=usage.output_tokens, total_tokens=usage.total_tokens)
    agent._last_turn_usage = dict(counts, prompt_tokens=usage.prompt_tokens,
                                  completion_tokens=usage.output_tokens, total_tokens=usage.total_tokens)
    if agent._session_db and agent.session_id:
        queue_usage(agent, model=agent.model, billing_provider=agent.provider, api_call_count=1,
                    billing_mode="subscription_included", **counts)


class _Halt(Exception):
    """A Hermes guard or interrupt ended the turn before Pi finished."""


class PiTurn:
    def __init__(self, agent, state, phase):
        self.agent = agent
        self.state = state
        self.phase = phase
        self.interim = ""
        self.answer = ""
        self.tools = set()
        self.result = None

    def begin(self):
        if not allows_another_model_call(self.agent, self.state.api_call_count):
            raise PiError("Pi reached the turn budget.")
        if self.phase(begin_iteration, self.agent, self.state).action == "break":
            raise _Halt

    def tool(self, event):
        name = event.get("name")
        if name not in self.tools or name not in self.agent.valid_tool_names:
            raise PiError("Pi requested a tool outside this session's allowed tools.")
        if not isinstance(event.get("args"), dict):
            raise PiError("Pi supplied invalid tool arguments.")
        s = self.state
        call = ToolCall("call_" + uuid4().hex, name, json.dumps(event["args"]))
        s.finish_reason = "tool_calls"
        s.assistant_message = NormalizedResponse(self.interim, [call], s.finish_reason)
        self.interim = ""
        verdict = self.phase(run_tool_round, self.agent, s)
        if verdict.action in {"break", "return"}:
            self.result = verdict.result
            raise _Halt
        result = next((m for m in reversed(s.messages) if m.get("role") == "tool"
                       and m.get("tool_call_id") == call.id), None)
        if not result:
            raise PiError("Hermes did not return a result for Pi's tool call.")
        return str(result["content"])[:60_000]

    def handle(self, event):
        if self.agent._interrupt_requested or event["type"] == "interrupted":
            self.state.interrupted = True
            self.state._turn_exit_reason = "interrupted_by_user"
            raise _Halt
        if event["type"] == "delta":
            self.agent._fire_stream_delta(event["text"])
        elif event["type"] == "tool":
            return self.tool(event)
        elif event["type"] == "response":
            _usage(self.agent, event.get("usage") or {})
            reason = event.get("stopReason")
            if reason == "toolUse":
                self.interim = event["text"]
                self.begin()
            elif reason == "stop":
                self.answer = event["text"]
            else:
                raise PiError("Pi could not complete this request. Check Pi login, model access and limits.")

    def run(self):
        s = self.state
        request = prepare_request(self.agent, s.messages, s.user_message)
        reason = pi_unavailable_reason()
        if reason:
            raise PiError(reason)
        self.tools = {tool["name"] for tool in request["tools"]}
        self.begin()
        drive(request, self.handle, lambda: self.agent._interrupt_requested)
        if not self.answer.strip():
            raise PiError("Pi returned no text.")
        s.finish_reason = "stop"
        s.api_messages = s.messages
        s.response = s.assistant_message = NormalizedResponse(self.answer, [], "stop")
        verdict = self.phase(finish_text_response, self.agent, s)
        if verdict.action == "continue":
            raise PiError("Hermes requested another verification step. Use /hermes to continue.")
        self.result = verdict.result


def run_pi_turn(agent, state, phase):
    turn = PiTurn(agent, state, phase)
    try:
        turn.run()
    except _Halt:
        return turn.result
    except (ValueError, OSError, RuntimeError, KeyError, TypeError) as exc:
        # Never retry the same prompt on Hermes after Pi might have performed an action.
        logger.warning("Pi turn ended early (%s)", type(exc).__name__)
        state.failed = True
        state._turn_exit_reason = "pi_failed"
        state.final_response = str(exc) if isinstance(exc, PiError) else "Pi could not finish this turn."
        state.final_response += " Use /hermes to return to Hermes."
    return turn.result
