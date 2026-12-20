"""YouTube lectures, read for their transcript and cited at the second, never downloaded.

`search` finds lecture videos for a topic (yt-dlp, metadata only). `captions` asks for the
video's own subtitle track. `relevant` cuts the transcript down to the sentences that
explain the topic. `units_for` turns those into course units whose locator is a time range,
so a citation opens the video on YouTube at the exact second.
"""
from __future__ import annotations

import html
import json
import re
import urllib.request
from typing import Callable

from .ingest.video import passages

STOP = frozenset(
    "a an and are as at be by for from has have how in is it its of on or that the this to was what "
    "when where which who why with does do can i you we they your their there".split()
)


def video_id(url: str) -> str:
    match = re.search(r"(?:v=|youtu\.be/|/embed/|/shorts/)([A-Za-z0-9_-]{11})", url)
    return match.group(1) if match else ""


def search(topic: str, limit: int = 6) -> list[dict]:
    """Lecture videos for a topic: title, url, channel, minutes and views (no download)."""
    try:
        from yt_dlp import YoutubeDL
    except ImportError as error:
        raise RuntimeError("searching YouTube needs `yt-dlp`: `pip install yt-dlp`.") from error
    options = {"quiet": True, "no_warnings": True, "extract_flat": True, "skip_download": True}
    out = []
    with YoutubeDL(options) as ydl:
        info = ydl.extract_info(f"ytsearch{limit}:{topic} lecture explained", download=False) or {}
        for entry in info.get("entries") or []:
            if not entry:
                continue
            out.append({
                "title": entry.get("title") or "",
                "url": entry.get("webpage_url") or f"https://www.youtube.com/watch?v={entry.get('id', '')}",
                "channel": entry.get("channel") or entry.get("uploader") or "",
                "minutes": round((entry.get("duration") or 0) / 60, 1),
                "views": int(entry.get("view_count") or 0),
            })
    return out


def captions(url: str) -> list[dict]:
    """The caption track as timed cues: [{"t_start", "t_end", "text"}, ...], English preferred."""
    try:
        from yt_dlp import YoutubeDL
    except ImportError as error:
        raise RuntimeError("reading a video's transcript needs `yt-dlp`: `pip install yt-dlp`.") from error
    options = {"quiet": True, "no_warnings": True, "skip_download": True, "writesubtitles": True,
               "writeautomaticsub": True, "subtitleslangs": ["en", "en-US", "en-orig", "hi"],
               "subtitlesformat": "json3", "outtmpl": "%(id)s.%(ext)s"}
    from yt_dlp.utils import DownloadError

    try:
        with YoutubeDL(options) as ydl:
            info = ydl.extract_info(url, download=True)
    except DownloadError as error:
        # YouTube's own refusals read like a stack trace otherwise: say what happened and what to do.
        message = str(error)
        if "429" in message or "Too Many Requests" in message:
            raise RuntimeError("YouTube is rate-limiting this computer (too many requests). Wait a minute or two and try again.") from error
        if "403" in message or "Forbidden" in message:
            raise RuntimeError("YouTube refused the request for this video's captions. Try another video.") from error
        raise RuntimeError(f"the captions of {url} could not be downloaded: {message.splitlines()[-1]}") from error
    requested = info.get("requested_subtitles") or {}
    track = requested.get("en") or requested.get("en-US") or requested.get("en-orig") or requested.get("hi") or next(iter(requested.values()), None)
    if not track:
        raise RuntimeError("this video has no captions, so its transcript cannot be read. Pick one that has them.")
    data = track.get("data")
    if data is None:
        file = track.get("filepath") or track.get("filename")
        if file:
            from pathlib import Path

            if Path(file).exists():
                data = Path(file).read_text(encoding="utf-8")
                Path(file).unlink(missing_ok=True)
    if data is None:
        raise RuntimeError(f"the captions of {url} could not be fetched.")
    return _cues(json.loads(data) if isinstance(data, str) else data)


def _cues(payload: dict) -> list[dict]:
    out = []
    for event in payload.get("events") or []:
        text = html.unescape("".join(s.get("utf8", "") for s in event.get("segs") or [])).strip()
        if not text or event.get("aAppend"):
            continue
        start = (event.get("tStartMs") or 0) / 1000
        end = start + (event.get("dDurationMs") or 0) / 1000
        out.append({"t_start": round(start, 2), "t_end": round(end or start + 2, 2), "text": " ".join(text.split())})
    return out


def topic_words(topic: str) -> set[str]:
    return {w for w in re.findall(r"[a-z0-9]+", topic.lower()) if len(w) > 2 and w not in STOP}


def relevant(cues: list[dict], topic: str, min_score: float = 1.0) -> list[dict]:
    """The passages that explain the topic, trimmed to the sentences mentioning it."""
    words = topic_words(topic)
    if not words:
        return []
    grouped = passages([{"w": " " + c["text"], "s": c["t_start"], "e": c["t_end"]} for c in cues])
    out = []
    for passage in grouped:
        kept = _topic_sentences(passage, words)
        if not kept:
            continue
        hits = [w for w in words if w in kept["text"].lower()]
        score = len(hits) / len(words)
        if score >= min_score:
            out.append({**kept, "score": round(score, 3), "matched": hits})
    return out


def _topic_sentences(passage: dict, words: set[str]) -> dict | None:
    """The run of sentences mentioning the topic, with its time range (times by position)."""
    parts = re.split(r"(?<=[.!?])\s+", passage["text"])
    if len(parts) <= 1:
        return passage if any(w in passage["text"].lower() for w in words) else None
    span = max(passage["t_end"] - passage["t_start"], 0.1)
    lengths = [max(len(p), 1) for p in parts]
    total, starts, at = sum(lengths), [], passage["t_start"]
    for length in lengths:
        starts.append(at)
        at += span * length / total
    chosen = [i for i, part in enumerate(parts) if any(w in part.lower() for w in words)]
    if not chosen:
        return None
    i = 0
    while i < len(parts):
        if i in chosen and i + 1 not in chosen and len(parts[i + 1].split()) <= 40 \
                and not re.search(r"\b(thanks|subscribe|welcome|bye)\b", parts[i + 1], re.I):
            chosen.append(i + 1)
        i += 1
    chosen = sorted(set(chosen))
    first, last = chosen[0], chosen[-1]
    return {"t_start": round(starts[first], 2),
            "t_end": round(starts[last + 1] if last + 1 < len(starts) else passage["t_end"], 2),
            "text": " ".join(parts[first:last + 1])}


def units_for(source: dict, url: str, topic: str, progress: Callable[[str], None] = print) -> list[dict]:
    """Units for one video: the topic-relevant passages, located by time."""
    vid = video_id(url)
    if not vid:
        raise RuntimeError(f"{url} is not a YouTube video link.")
    progress(f"reading the captions of {vid}")
    kept = relevant(captions(url), topic)
    if not kept:
        raise RuntimeError(f"nothing in {vid} seems to explain '{topic}'. Try another video.")
    progress(f"{len(kept)} passages of {vid} explain {topic}")
    return [{
        "id": f"yt-{vid}:t{int(p['t_start'])}", "source_id": source["id"], "kind": "transcript", "modality": "speech",
        "locator": {"t_start": p["t_start"], "t_end": p["t_end"], "youtube": vid, "score": p["score"]},
        "section": topic, "text": p["text"], "asset": None, "ord": i,
    } for i, p in enumerate(kept)]


def watch_url(unit: dict) -> str:
    locator = unit["locator"]
    return f"https://www.youtube.com/watch?v={locator['youtube']}&t={int(locator['t_start'])}s"


def fetch_page_title(url: str) -> str:
    try:
        with urllib.request.urlopen(url, timeout=10) as response:
            page = response.read(200_000).decode("utf-8", "replace")
        match = re.search(r"<title>(.*?)</title>", page, re.S)
        return html.unescape(match.group(1)).replace(" - YouTube", "").strip() if match else url
    except Exception:
        return url
