"""The tutor's grounding enforcement, with a scripted model in place of the real one.

What matters here is what code does with a model's reply, not what the model says: a
segment with no valid source must disappear, an answer with no surviving segment must
become a refusal, outside knowledge must be dropped unless the student allowed it, and a
question off the material must be refused before the answer model is even called.
"""
import json

import pytest

from maris import tutor as tutor_module
from maris.llm import LLMResult
from maris.retrieve import Hit


class ScriptedLLM:
    """Stands in for llm(): replies in order, and records every call."""

    def __init__(self, replies: list[dict]):
        self.replies = list(replies)
        self.calls: list[str] = []

    def chat(self, messages, *, models, namespace, **kwargs):
        self.calls.append(namespace)
        return LLMResult(json.dumps(self.replies.pop(0)), "scripted", False, {})


class StubIndex:
    """Just enough of retrieve.Index for the tutor: fixed hits and the source table."""

    def __init__(self, hits: list[Hit], sources: dict):
        self.hits = hits
        self.sources = sources
        self.units = [h.unit for h in hits]
        self.by_id = {h.unit["id"]: h.unit for h in hits}
        self.unit_concepts = {h.unit["id"]: [] for h in hits}

    def search(self, query, k=6, **kwargs):
        return self.hits[:k]

    def context_for(self, unit):
        return unit["text"]


def unit(unit_id: str, page: int) -> dict:
    return {"id": unit_id, "source_id": "book", "kind": "text", "modality": "text", "section": "Kinematics",
            "locator": {"page": page, "rect": [0.1, 0.1, 0.9, 0.2]}, "text": f"The passage on page {page}.", "ord": page}


SOURCES = {"book": {"id": "book", "kind": "textbook", "title": "Book", "file": "book.pdf", "licence": ""}}

UNDERSTAND = {"query": "what is velocity", "intent": "course_question", "signals": [], "check_result": "none"}


def answer(**overrides) -> dict:
    base = {"coverage": "covered", "segments": [], "missing": "", "outside": "", "check_question": "",
            "check_answer": "", "check_concept": ""}
    return {**base, **overrides}


@pytest.fixture
def hits():
    return [Hit(unit=unit("book:p1:1", 1), score=5.0, context="The passage on page 1."),
            Hit(unit=unit("book:p2:1", 2), score=3.0, context="The passage on page 2.")]


def test_a_segment_without_a_valid_source_is_dropped(db, hits, monkeypatch):
    model = ScriptedLLM([UNDERSTAND, answer(segments=[
        {"text": "Velocity is displacement over time.", "sources": ["S1"]},
        {"text": "An unsourced claim.", "sources": []},
        {"text": "A claim citing a source that does not exist.", "sources": ["S9"]},
    ])])
    monkeypatch.setattr(tutor_module, "llm", lambda: model)
    reply = tutor_module.respond(db, StubIndex(hits, SOURCES), "course", "s1", "what is velocity?", personalise=False)
    assert [s["text"] for s in reply["segments"]] == ["Velocity is displacement over time."]
    assert reply["unsourced_segments_removed"] == 2
    assert [c["unit_id"] for c in reply["citations"]] == ["book:p1:1"]
    assert reply["coverage"] == "covered" and not reply["refused"]


def test_an_answer_with_no_surviving_segment_becomes_a_refusal(db, hits, monkeypatch):
    model = ScriptedLLM([UNDERSTAND, answer(segments=[{"text": "Unsourced.", "sources": ["S7"]}])])
    monkeypatch.setattr(tutor_module, "llm", lambda: model)
    reply = tutor_module.respond(db, StubIndex(hits, SOURCES), "course", "s1", "what is velocity?", personalise=False)
    assert reply["segments"] == [] and reply["refused"] and reply["coverage"] == "not_covered"
    assert reply["related"]  # points at the nearest material instead


def test_outside_knowledge_is_dropped_unless_allowed(db, hits, monkeypatch):
    reply_json = answer(segments=[{"text": "Sourced.", "sources": ["S1"]}], outside="From general knowledge.")
    monkeypatch.setattr(tutor_module, "llm", lambda: ScriptedLLM([UNDERSTAND, reply_json]))
    assert tutor_module.respond(db, StubIndex(hits, SOURCES), "course", "s1", "q", personalise=False)["outside"] == ""


def test_a_question_off_the_material_is_refused_before_answering(db, hits, monkeypatch):
    far = [Hit(unit=unit("book:p9:1", 9), score=-20.0, context="Unrelated.")]
    model = ScriptedLLM([UNDERSTAND])   # no answer reply is queued: calling it would fail
    monkeypatch.setattr(tutor_module, "llm", lambda: model)
    reply = tutor_module.respond(db, StubIndex(far, SOURCES), "course", "s1", "how do transformers work?", personalise=False)
    assert reply["refused"]
    assert model.calls == ["tutor-understand"]   # the answer model was never asked


def test_citations_are_numbered_once_per_unit(db, hits, monkeypatch):
    model = ScriptedLLM([UNDERSTAND, answer(segments=[
        {"text": "First about page 1.", "sources": ["S1"]},
        {"text": "More about page 1.", "sources": ["S1"]},
        {"text": "About page 2.", "sources": ["S2"]},
    ])])
    monkeypatch.setattr(tutor_module, "llm", lambda: model)
    reply = tutor_module.respond(db, StubIndex(hits, SOURCES), "course", "s1", "q", personalise=False)
    assert [c["n"] for c in reply["citations"]] == [1, 2]
    assert [s["citations"] for s in reply["segments"]] == [[1], [1], [2]]


def test_braces_in_the_material_do_not_break_the_prompt(db, hits, monkeypatch):
    """Course text with a brace ({H}, x_{i}) is content, not a template field."""
    hits[0]["context"] = "the concentration of {H} ions, written x_{i}, is {not_a_field}"

    class Model(ScriptedLLM):
        def chat(self, messages, **kwargs):
            assert "{not_a_field}" in messages[0]["content"]      # left as it was
            return super().chat(messages, **kwargs)

    model = Model([UNDERSTAND, answer(segments=[{"text": "The answer.", "sources": ["S1"]}])])
    monkeypatch.setattr(tutor_module, "llm", lambda: model)
    reply = tutor_module.respond(db, StubIndex(hits, SOURCES), "course", "s1", "q", personalise=False, understand=True)
    assert reply["segments"][0]["text"] == "The answer."
