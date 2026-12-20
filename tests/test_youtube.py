"""Reading a YouTube lecture's transcript, offline: caption parsing and topic filtering."""
import pytest

from maris import youtube
from maris.youtube import _cues, relevant, video_id, watch_url


def test_video_ids_are_found_in_every_link_shape():
    assert video_id("https://www.youtube.com/watch?v=jGwO_UgTS7I") == "jGwO_UgTS7I"
    assert video_id("https://youtu.be/jGwO_UgTS7I?t=60") == "jGwO_UgTS7I"
    assert video_id("https://www.youtube.com/embed/jGwO_UgTS7I") == "jGwO_UgTS7I"
    assert video_id("https://example.com/not-a-video") == ""


def test_caption_events_become_timed_cues():
    payload = {"events": [
        {"tStartMs": 0, "dDurationMs": 2000, "segs": [{"utf8": "hello there"}]},
        {"tStartMs": 2000, "dDurationMs": 1500, "segs": [{"utf8": "we begin"}]},
        {"tStartMs": 3500, "dDurationMs": 500, "segs": [{"utf8": "\n"}]},     # blank: skipped
        {"tStartMs": 4000, "dDurationMs": 1000, "aAppend": 1, "segs": [{"utf8": "x"}]},  # appended junk
    ]}
    assert [(c["t_start"], c["text"]) for c in _cues(payload)] == [(0.0, "hello there"), (2.0, "we begin")]


LECTURE = [
    {"t_start": 0, "t_end": 30, "text": "Welcome to this course. Today we will see many things."},
    {"t_start": 30, "t_end": 90, "text": "First, clustering groups points that are close together. K-means alternates between assigning points and moving the centres."},
    {"t_start": 90, "t_end": 95, "text": "Thanks for watching, subscribe."},
]


def test_only_the_passages_that_explain_the_topic_are_kept():
    kept = relevant(LECTURE, "clustering")
    assert len(kept) == 1
    assert "K-means" in kept[0]["text"]                  # the explanation right after the match comes along
    assert "Welcome" not in kept[0]["text"] and "subscribe" not in kept[0]["text"]
    assert "clustering" in kept[0]["matched"]


def test_a_multiword_topic_is_scored_by_the_share_of_words_found():
    assert relevant(LECTURE, "k-means overfitting regularisation") == []
    loose = relevant(LECTURE, "k-means overfitting regularisation", min_score=0.2)
    assert loose and loose[0]["score"] >= 0.2


def test_common_words_alone_match_nothing():
    cues = [{"t_start": 0, "t_end": 10, "text": "this is the way it can be done"}]
    assert relevant(cues, "how can this be") == []


def test_units_keep_the_video_and_second_so_the_citation_can_open_it():
    unit = {"id": "yt-abc:t120", "locator": {"youtube": "jGwO_UgTS7I", "t_start": 120.4, "t_end": 180.0}}
    assert watch_url(unit) == "https://www.youtube.com/watch?v=jGwO_UgTS7I&t=120s"


def test_a_video_without_captions_says_so(monkeypatch):
    class FakeYDL:
        def __init__(self, options): pass
        def __enter__(self): return self
        def __exit__(self, *args): return False
        def extract_info(self, url, download=True): return {"id": "x", "requested_subtitles": {}}

    monkeypatch.setitem(__import__("sys").modules, "yt_dlp", type("M", (), {"YoutubeDL": FakeYDL}))
    with pytest.raises(RuntimeError, match="no captions"):
        youtube.captions("https://www.youtube.com/watch?v=jGwO_UgTS7I")
