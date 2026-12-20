"""The model client's deterministic parts: request keys, the replay cache and JSON repair.

No network and no model: `LLM.chat` is only exercised through the cache, in replay mode.
"""
import json
from dataclasses import replace

import pytest

from maris import llm as llm_module
from maris.config import settings
from maris.llm import LLM, LLMResult, ReplayMiss, _request_key, parse_json, repair_latex, repair_maths


@pytest.fixture
def replay(tmp_path, monkeypatch):
    """The client in replay mode, with its cache in a temporary directory."""
    monkeypatch.setattr(llm_module, "settings", replace(settings, llm_mode="replay"))
    client = LLM()
    client.cache = llm_module._Cache(tmp_path)
    return client


def test_request_key_is_stable_and_sensitive_to_every_field():
    messages = [{"role": "user", "content": "hello"}]
    base = _request_key(messages, None, 0.0, "")
    assert base == _request_key([{"role": "user", "content": "hello"}], None, 0.0, "")
    assert base != _request_key(messages, None, 0.2, "")          # temperature
    assert base != _request_key(messages, None, 0.0, "resample")   # salt
    assert base != _request_key(messages, {"type": "object"}, 0.0, "")  # schema


def test_parse_json_tolerates_fences_and_surrounding_prose():
    assert parse_json('{"a": 1}') == {"a": 1}
    assert parse_json('```json\n{"a": 1}\n```') == {"a": 1}
    assert parse_json('Here is the reply: {"a": [1, 2]} hope it helps') == {"a": [1, 2]}
    with pytest.raises(json.JSONDecodeError):
        parse_json("no json at all")


def test_repair_latex_restores_commands_json_ate():
    # A single backslash before \frac is read by JSON as a form feed.
    assert repair_latex("the force is \x0crac{m a}") == "the force is \\frac{m a}"
    # \text typed with one backslash arrives as a tab.
    assert repair_latex("$\\theta\\times r$") == "$\\theta\\times r$"
    # Four backslashes collapse to two, so KaTeX does not render a line break followed by a word.
    assert repair_latex("$\\\\Delta x$") == "$\\Delta x$"
    # Outside maths a spelled-out newline before a bullet is a real line break.
    assert repair_latex("Two points:\\n• first\\n• second") == "Two points:\n• first\n• second"
    # Nested structures are walked.
    assert repair_latex({"a": ["\x0crac{1}{2}"]}) == {"a": ["\\frac{1}{2}"]}


def test_repair_maths_handles_a_string_that_is_maths_throughout():
    assert repair_maths("v = \x0crac{d}{t}") == "v = \\frac{d}{t}"


def test_replay_mode_never_touches_the_network(replay):
    with pytest.raises(ReplayMiss):
        replay.chat([{"role": "user", "content": "anything"}], models=["m"], namespace="probe")
    # Nothing was sent: the miss is raised before any HTTP client is used.
    assert replay.calls == 0


def test_a_cached_reply_is_served_in_replay_mode(replay):
    messages = [{"role": "user", "content": "what is friction?"}]
    key = _request_key(messages, None, 0.0, "")
    replay.cache.put("tutor-answer", key, {"model": "m", "text": "it opposes motion", "usage": {}})
    result = replay.chat(messages, models=["m"], namespace="tutor-answer")
    assert isinstance(result, LLMResult) and result.text == "it opposes motion" and result.cached
