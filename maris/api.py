"""HTTP API and static web app.

Routes are thin: each one opens the course database, calls one function from the package and
returns its result as JSON. The browser app in `web/` is served from the same process.
"""
from __future__ import annotations

import hashlib
import hmac
import json
import queue
import re
import secrets
import shutil
import threading
import time
import traceback
from pathlib import Path

import yaml
from fastapi import FastAPI, File, HTTPException, UploadFile
from fastapi.responses import FileResponse, JSONResponse, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel

from . import revision, schedule, tutor
from .assess import session
from .cite import citation
from .config import ROOT, settings
from .db import Database, new_id, now, open_course
from .learner import Learner
from .llm import LLMError, ReplayMiss
from .retrieve import index_for
from .stats import course_stats

app = FastAPI(title="Maris", docs_url="/api/docs", openapi_url="/api/openapi.json")


class Jobs(dict):
    """Job records, kept in memory and written to data/jobs.json on every change.

    The page polls a job it started; if the server restarts mid-way, the record is still
    there (as running or as it last stood) instead of a 404 that leaves the page waiting.
    """

    def __init__(self) -> None:
        super().__init__()
        try:
            path = settings.data_dir / "jobs.json"
            if path.exists():
                super().update(json.loads(path.read_text(encoding="utf-8")))
        except (OSError, ValueError):
            pass

    def _save(self) -> None:
        # settings is read here, not at import, so a test (or a changed data dir) writes where it points.
        try:
            path = settings.data_dir / "jobs.json"
            path.parent.mkdir(parents=True, exist_ok=True)
            keep = dict(list(self.items())[-40:])        # the recent ones are all anyone polls
            path.write_text(json.dumps(keep), encoding="utf-8")
        except OSError:
            pass

    def __setitem__(self, key, value):
        if isinstance(value, dict) and value.get("status") == "running":
            value["heartbeat"] = time.time()      # the last moment this job was known to be alive
        super().__setitem__(key, value)
        self._save()

    def update(self, *args, **kwargs):
        super().update(*args, **kwargs)
        self._save()


jobs: dict[str, dict] = Jobs()


def course(course_id: str) -> Database:
    if not re.fullmatch(r"[a-z0-9][a-z0-9-]*", course_id) or not settings.course_db(course_id).exists():
        raise HTTPException(404, f"unknown course '{course_id}'")
    return open_course(course_id)


@app.exception_handler(LLMError)
@app.exception_handler(ReplayMiss)
async def model_unavailable(_, error: Exception) -> JSONResponse:
    return JSONResponse({"detail": f"language model unavailable: {error}"}, status_code=503)


# ---- course ---------------------------------------------------------------------------------

@app.get("/api/courses")
def list_courses() -> list[dict]:
    out = []
    kb_root = settings.data_dir / "kb"
    for path in sorted(kb_root.glob("*/kb.sqlite")) if kb_root.exists() else []:
        course_id = path.parent.name
        manifest = settings.course_dir / course_id / "course.yaml"
        title = course_id
        if manifest.exists():
            title = yaml.safe_load(manifest.read_text(encoding="utf-8")).get("title", course_id)
        out.append({"id": course_id, "title": title})
    return out


class NewCourse(BaseModel):
    title: str


def _slug(text: str) -> str:
    from .ingest.concepts import _slug as slug

    return slug(text)


@app.post("/api/courses")
def create_course(body: NewCourse) -> dict:
    """Make a course for a subject, by name ("BCV755B Environmental Studies", "Class 10 Maths").

    Uploads (PDFs, slides, YouTube lectures) go to the course they were added from, so each
    subject keeps its own material, map and learner progress. An existing name returns the
    existing course rather than a second one.
    """
    title = body.title.strip()[:80]
    if not title:
        raise HTTPException(400, "a course needs a name")
    for existing in list_courses():
        if existing["title"].lower() == title.lower():
            return {**existing, "created": False}
    course_id = _slug(title)[:40].strip("-") or new_id("course")
    open_course(course_id)            # creates the database with its schema
    folder = settings.course_dir / course_id
    folder.mkdir(parents=True, exist_ok=True)
    manifest = folder / "course.yaml"
    if not manifest.exists():
        # The name lives here, as for every course, so a restart keeps it.
        manifest.write_text(yaml.safe_dump({"id": course_id, "title": title, "description": "", "sources": []}, sort_keys=False, allow_unicode=True),
                            encoding="utf-8")
    return {"id": course_id, "title": title, "created": True}


@app.get("/api/courses/{course_id}/overview")
def overview(course_id: str) -> dict:
    db = course(course_id)
    sources = db.all("SELECT * FROM sources ORDER BY kind = 'textbook' DESC, kind = 'slides' DESC, id")
    counts: dict[str, dict] = {}
    for row in db.all("SELECT source_id, kind, modality, COUNT(*) AS n FROM units GROUP BY source_id, kind, modality"):
        entry = counts.setdefault(row["source_id"], {"units": 0, "by_kind": {}, "by_modality": {}})
        entry["units"] += row["n"]
        entry["by_kind"][row["kind"]] = entry["by_kind"].get(row["kind"], 0) + row["n"]
        entry["by_modality"][row["modality"]] = entry["by_modality"].get(row["modality"], 0) + row["n"]
    concept_units = {r["concept_id"]: r["n"] for r in db.all("SELECT concept_id, COUNT(*) AS n FROM unit_concepts GROUP BY concept_id")}
    concept_questions = {r["concept_id"]: r["n"] for r in db.all(
        "SELECT concept_id, COUNT(*) AS n FROM questions WHERE status = 'verified' GROUP BY concept_id")}
    return {
        "id": course_id,
        "stats": course_stats(db),
        "sources": [{**s, **counts.get(s["id"], {"units": 0, "by_kind": {}, "by_modality": {}})} for s in sources],
        "topics": db.all("SELECT * FROM topics ORDER BY ord"),
        "concepts": [{**c, "units": concept_units.get(c["id"], 0), "questions": concept_questions.get(c["id"], 0)}
                     for c in db.all("SELECT * FROM concepts ORDER BY ord")],
        "prereqs": db.all("SELECT * FROM prereqs"),
        # Saved but not read yet, so the Library can show them before Proceed.
        "pending": pending_files(course_id, {src["file"] for src in sources}),
    }


def pending_files(course_id: str, known: set[str]) -> list[str]:
    """Raw files saved to the course that no source has read yet, by name."""
    raw = settings.raw_dir / course_id
    if not raw.exists():
        return []
    return sorted(p.name for p in raw.iterdir() if p.is_file() and p.name not in known)


@app.get("/api/courses/{course_id}/units")
def list_units(course_id: str, source_id: str | None = None, concept_id: str | None = None, limit: int = 400) -> list[dict]:
    db = course(course_id)
    index = index_for(course_id, db)
    units = index.units
    if source_id:
        units = [u for u in units if u["source_id"] == source_id]
    if concept_id:
        units = [u for u in units if concept_id in index.unit_concepts.get(u["id"], [])]
    return [{**citation(course_id, u, index.sources[u["source_id"]]), "text": u["text"],
             "concepts": index.unit_concepts.get(u["id"], [])} for u in units[:limit]]


@app.get("/api/courses/{course_id}/units/{unit_id}")
def get_unit(course_id: str, unit_id: str) -> dict:
    db = course(course_id)
    index = index_for(course_id, db)
    unit = index.by_id.get(unit_id)
    if not unit:
        raise HTTPException(404, "unknown unit")
    sibling = index.by_id.get(unit["locator"].get("sibling", ""))
    return {**citation(course_id, unit, index.sources[unit["source_id"]]), "text": unit["text"],
            "sibling_text": sibling["text"] if sibling else None, "concepts": index.unit_concepts.get(unit_id, [])}


@app.delete("/api/courses/{course_id}/sources/{source_id}")
def delete_source(course_id: str, source_id: str) -> dict:
    """Remove one source and everything read from it: its units, embeddings and concept tags.

    Questions grounded only in that source's units are removed with it (a question citing
    nothing could not be shown with its sources). Learner mastery and evidence are kept:
    they record what the student did, not where it came from.
    The uploaded file is removed from data/raw too: a deleted source must not be read back
    in by the next Proceed. To have it again, upload it again.
    """
    db = course(course_id)
    source = db.one("SELECT * FROM sources WHERE id = ?", [source_id])
    if not source:
        raise HTTPException(404, "unknown source")
    unit_ids = {r["id"] for r in db.all("SELECT id FROM units WHERE source_id = ?", [source_id])}
    removed_questions = 0
    with db.lock:
        for q in db.all("SELECT id, unit_ids FROM questions"):
            if q["unit_ids"] and set(q["unit_ids"]) <= unit_ids:
                db.run("DELETE FROM questions WHERE id = ?", [q["id"]])
                removed_questions += 1
        db.run("DELETE FROM embeddings WHERE unit_id IN (SELECT id FROM units WHERE source_id = ?)", [source_id])
        db.run("DELETE FROM unit_concepts WHERE unit_id IN (SELECT id FROM units WHERE source_id = ?)", [source_id])
        db.run("DELETE FROM units WHERE source_id = ?", [source_id])
        db.run("DELETE FROM sources WHERE id = ?", [source_id])
    index_for(course_id, db).reload()
    raw = settings.raw_dir / course_id / (source["file"] or "")
    if source["file"] and raw.is_file():
        try:
            raw.unlink()
        except OSError:
            pass            # still deleted from the course; the file alone is harmless
    return {"deleted": source_id, "units": len(unit_ids), "questions": removed_questions}


@app.get("/api/courses/{course_id}/search")
def search(course_id: str, q: str, k: int = 8) -> list[dict]:
    db = course(course_id)
    index = index_for(course_id, db)
    return [{**citation(course_id, h.unit, index.sources[h.unit["source_id"]], q), "score": round(h.score, 3),
             "dense_rank": h.dense_rank, "lexical_rank": h.lexical_rank} for h in index.search(q, k=k)]


# ---- students -------------------------------------------------------------------------------

class NewStudent(BaseModel):
    name: str
    password: str | None = None


def _hash(password: str, salt: str | None = None) -> str:
    """A salted scrypt hash, stored as `scrypt$<salt>$<hex>`. Never the password itself."""
    salt = salt or secrets.token_hex(16)
    digest = hashlib.scrypt(password.encode(), salt=salt.encode(), n=2**14, r=8, p=1, dklen=32)
    return f"scrypt${salt}${digest.hex()}"


def _check_password(stored: str | None, given: str) -> bool:
    if not stored:
        return False
    _, salt, expected = stored.split("$", 2)
    return hmac.compare_digest(_hash(given, salt), stored) and bool(expected)


@app.get("/api/courses/{course_id}/students")
def list_students(course_id: str) -> list[dict]:
    # The password hash never leaves the database.
    return course(course_id).all(
        "SELECT id, name, created, profile FROM students WHERE json_extract(profile, '$.simulated') IS NULL ORDER BY created")


@app.post("/api/courses/{course_id}/students")
def create_student(course_id: str, body: NewStudent) -> dict:
    db = course(course_id)
    student = {"id": new_id("s"), "name": body.name.strip()[:60] or "Student", "created": now(), "profile": {},
               "password": _hash(body.password) if body.password else None}
    db.insert("students", student)
    return {k: v for k, v in student.items() if k != "password"}


@app.get("/api/courses/{course_id}/students/{student_id}")
def student_state(course_id: str, student_id: str) -> dict:
    db = course(course_id)
    student = db.one("SELECT * FROM students WHERE id = ?", [student_id])
    if not student:
        raise HTTPException(404, "unknown student")
    learner = Learner(db, student_id)
    return {
        "student": student,
        "concepts": learner.snapshot(),
        "evidence": db.all("SELECT * FROM evidence WHERE student_id = ? ORDER BY id DESC LIMIT 60", [student_id]),
        "assessments": db.all(
            "SELECT id, kind, created, finished, json_extract(report, '$.score.pct') AS pct FROM assessments "
            "WHERE student_id = ? ORDER BY created DESC LIMIT 20", [student_id]),
        "attempts": db.one("SELECT COUNT(*) AS n, COUNT(DISTINCT question_id) AS distinct_questions FROM attempts WHERE student_id = ?", [student_id]),
    }


@app.post("/api/courses/{course_id}/login")
def login(course_id: str, body: NewStudent) -> dict:
    """Sign in by name and password, creating the student on first visit.

    Names are matched case-insensitively, so "asha" finds "Asha" rather than making a
    second student. A new name must set a password (at least 4 characters); an existing
    student must give the one stored for them. Returns the student and whether they were new.
    """
    db = course(course_id)
    name = body.name.strip()[:60]
    if not name:
        raise HTTPException(400, "a name is needed to sign in")
    password = (body.password or "").strip()
    student = db.one("SELECT * FROM students WHERE lower(name) = lower(?) ORDER BY created LIMIT 1", [name])
    if student:
        if not student["password"]:
            # An account made before passwords existed: the first sign-in sets one.
            if len(password) < 4:
                raise HTTPException(400, f"{student['name']} has no password yet: set one (at least 4 characters)")
            db.run("UPDATE students SET password = ? WHERE id = ?", [_hash(password), student["id"]])
        elif not _check_password(student["password"], password):
            raise HTTPException(401, "that password does not match this name")
        return {"student": {k: v for k, v in student.items() if k != "password"}, "created": False}
    if len(password) < 4:
        raise HTTPException(400, "a new student needs a password of at least 4 characters")
    student = {"id": new_id("s"), "name": name, "created": now(), "profile": {}, "password": _hash(password)}
    db.insert("students", student)
    return {"student": {k: v for k, v in student.items() if k != "password"}, "created": True}


@app.post("/api/courses/{course_id}/students/{student_id}/password")
def change_password(course_id: str, student_id: str, body: NewStudent) -> dict:
    """Change a student's password. The old one is required once one is set."""
    db = course(course_id)
    student = db.one("SELECT * FROM students WHERE id = ?", [student_id])
    if not student:
        raise HTTPException(404, "unknown student")
    if student["password"] and not _check_password(student["password"], (body.password or "").strip()):
        raise HTTPException(401, "the current password is needed to change it")
    new = (body.name or "").strip()
    if len(new) < 4:
        raise HTTPException(400, "the new password needs at least 4 characters")
    db.run("UPDATE students SET password = ? WHERE id = ?", [_hash(new), student_id])
    return {"ok": True}


class ChatBody(BaseModel):
    message: str
    language: str = "en"
    allow_outside: bool = False


@app.post("/api/courses/{course_id}/students/{student_id}/chat")
def chat(course_id: str, student_id: str, body: ChatBody) -> dict:
    db = course(course_id)
    message = body.message.strip()[:2000]
    try:
        reply = tutor.respond(db, index_for(course_id, db), course_id, student_id, message,
                              language=body.language, allow_outside=body.allow_outside)
    except (LLMError, ReplayMiss):
        if settings.llm_api_key:
            raise
        # No key: a question the repository holds an answer for (the suggested ones) is answered
        # from the cache, as a standalone question. Anything else still says a key is needed.
        reply = tutor.respond(db, index_for(course_id, db), course_id, student_id, message, language=body.language,
                              allow_outside=body.allow_outside, personalise=False, record=False, understand=False)
    return {k: v for k, v in reply.items() if k != "contexts"}


@app.get("/api/courses/{course_id}/students/{student_id}/suggestions")
def suggestions(course_id: str, student_id: str) -> dict:
    """Opening questions for the tutor, made from this course's own concepts.

    Empty when nothing has been read into the course: there is nothing to suggest from,
    and the tutor page stays bare until material exists. With no model reachable, a
    deterministic set is built from the concept names instead.
    """
    from .llm import llm

    db = course(course_id)
    rows = db.all("SELECT name, description FROM concepts ORDER BY ord")
    if not rows:
        return {"ready": False, "suggestions": []}
    names = [r["name"] for r in rows]
    prompt = ("Write 5 short questions a student could open a tutoring session with, about this course. "
              "Each must be answerable from the course material, name one of these concepts, and be one sentence.\n"
              "Concepts: " + "; ".join(f"{r['name']} ({r['description']})" if r["description"] else r["name"] for r in rows) +
              '\nReturn JSON {"questions": ["...", ...]}.')
    try:
        reply = llm().chat([{"role": "user", "content": prompt}], models=settings.bulk_models, namespace="tutor-starters",
                           schema={"type": "object", "properties": {"questions": {"type": "array", "items": {"type": "string"}}},
                                   "required": ["questions"]})
        questions = [q.strip() for q in reply.json().get("questions", []) if q.strip()][:5]
    except Exception:
        # No model: the concepts themselves, in the order of the course.
        questions = [f"Explain {name}." for name in names[:5]]
    return {"ready": True, "suggestions": questions}


@app.get("/api/courses/{course_id}/students/{student_id}/messages")
def messages(course_id: str, student_id: str) -> list[dict]:
    return course(course_id).all("SELECT * FROM messages WHERE student_id = ? ORDER BY id", [student_id])


@app.post("/api/courses/{course_id}/students/{student_id}/chat/stream")
def chat_stream(course_id: str, student_id: str, body: ChatBody) -> StreamingResponse:
    """The same turn as /chat, sent as server-sent events while the answer is written.

    Events: `segment` (a finished segment of the answer, as the model writes it),
    `final` (the enforced reply, exactly what /chat returns and what is stored), or
    `error`. The browser falls back to /chat when it cannot read a stream.
    """
    db = course(course_id)
    index = index_for(course_id, db)
    message = body.message.strip()[:2000]

    def events():
        # respond() is blocking, so it runs in a thread and hands events over through a queue;
        # this generator yields each one to the browser as it arrives.
        pending: queue.Queue = queue.Queue()
        outcome: dict = {}

        def emit(event: dict) -> None:
            if event.get("type") != "final":      # the enforced reply is sent below, not a preview
                pending.put(event)

        def work() -> None:
            try:
                outcome["reply"] = tutor.respond(db, index, course_id, student_id, message, language=body.language,
                                                 allow_outside=body.allow_outside, on_delta=emit)
            except (LLMError, ReplayMiss) as error:
                outcome["error"] = f"language model unavailable: {error}"
            except Exception as error:  # a bug should reach the browser as a message, not a dead stream
                outcome["error"] = f"{type(error).__name__}: {error}"
            finally:
                pending.put(None)

        threading.Thread(target=work, daemon=True).start()
        while True:
            event = pending.get()
            if event is None:
                break
            yield f"data: {json.dumps(event, ensure_ascii=False)}\n\n"
        if "error" in outcome:
            yield f"data: {json.dumps({'type': 'error', 'error': outcome['error']})}\n\n"
            return
        reply = {k: v for k, v in outcome["reply"].items() if k != "contexts"}
        yield f"data: {json.dumps({'type': 'final', 'reply': reply}, ensure_ascii=False)}\n\n"

    return StreamingResponse(events(), media_type="text/event-stream",
                             headers={"Cache-Control": "no-cache", "X-Accel-Buffering": "no"})


@app.get("/api/courses/{course_id}/students/{student_id}/schedule")
def get_schedule(course_id: str, student_id: str, days: int = 14, minutes: int = 45) -> dict:
    return schedule.build(course(course_id), course_id, student_id, days=min(max(days, 2), 60), minutes_per_day=min(max(minutes, 15), 240))


@app.get("/api/courses/{course_id}/students/{student_id}/flashcards")
def get_flashcards(course_id: str, student_id: str, concept_id: str | None = None) -> list[dict]:
    return revision.flashcards(course(course_id), course_id, student_id, concept_id=concept_id)


# ---- assessments ----------------------------------------------------------------------------

class NewAssessment(BaseModel):
    kind: str = "quiz"
    concept_ids: list[str] | None = None
    n: int | None = None
    types: list[str] | None = None


class Answer(BaseModel):
    question_id: str
    response: str | int | float | None = None


@app.post("/api/courses/{course_id}/students/{student_id}/assessments")
def start_assessment(course_id: str, student_id: str, body: NewAssessment) -> dict:
    if body.kind not in session.DEFAULT_LENGTH:
        raise HTTPException(400, "kind must be diagnostic, quiz or exam")
    started = session.start(course(course_id), student_id, body.kind, body.concept_ids,
                            min(body.n, 30) if body.n else None, body.types)
    if started["question"] is None:
        raise HTTPException(409, "no unseen verified questions are left for this scope")
    return started


@app.post("/api/courses/{course_id}/assessments/{assessment_id}/answers")
def submit_answer(course_id: str, assessment_id: str, body: Answer) -> dict:
    return session.answer(course(course_id), course_id, assessment_id, body.question_id, body.response)


@app.get("/api/courses/{course_id}/assessments/{assessment_id}")
def get_assessment(course_id: str, assessment_id: str) -> dict:
    row = course(course_id).one("SELECT * FROM assessments WHERE id = ?", [assessment_id])
    if not row:
        raise HTTPException(404, "unknown assessment")
    return row


# ---- lessons --------------------------------------------------------------------------------

class NewLesson(BaseModel):
    concept_id: str | None = None
    language: str = "en"
    voice_id: str | None = None     # one of the narrator's voices for that language


@app.get("/api/courses/{course_id}/students/{student_id}/lessons")
def list_lessons(course_id: str, student_id: str) -> dict:
    """This student's lessons, newest first, and the concept the next one should be on."""
    from . import lesson
    from .lesson import voice

    db = course(course_id)
    if not db.one("SELECT id FROM students WHERE id = ?", [student_id]):
        raise HTTPException(404, "unknown student")
    rows = db.all("SELECT board FROM lessons WHERE student_id = ? ORDER BY created DESC", [student_id])
    # Which languages the narrator can speak, and the voices to choose from for one.
    languages = {code: voice.choices(code) for code in ("en", "hi", "kn", "te", "ta")}
    common = {"lessons": [r["board"] for r in rows], "voice": voice.available(), "languages": languages}
    try:
        concept_id, why = lesson.next_concept(db, student_id)
    except lesson.NotEnoughMaterial as error:
        return {"next": None, **common, "notice": str(error)}
    name = db.one("SELECT name FROM concepts WHERE id = ?", [concept_id])["name"]
    return {"next": {"concept_id": concept_id, "name": name, "why": why}, **common}


@app.post("/api/courses/{course_id}/students/{student_id}/lessons")
def make_lesson(course_id: str, student_id: str, body: NewLesson) -> dict:
    """Start cutting a lesson. It takes a minute or two; poll the job."""
    from . import lesson

    db = course(course_id)
    if not db.one("SELECT id FROM students WHERE id = ?", [student_id]):
        raise HTTPException(404, "unknown student")
    job_id = new_id("job")
    jobs[job_id] = {"id": job_id, "status": "running", "step": "starting", "progress": 0.0}

    def work() -> None:
        try:
            board = lesson.make(db, index_for(course_id, db), course_id, student_id, body.concept_id, body.language,
                                lambda step, done: jobs[job_id].update(step=step, progress=round(done, 3)), body.voice_id)
            jobs[job_id].update(status="done", lesson=board, progress=1.0)
        except lesson.NotEnoughMaterial as error:
            jobs[job_id].update(status="failed", error=str(error))
        except (LLMError, ReplayMiss) as error:
            jobs[job_id].update(status="failed", error=f"language model unavailable: {error}")
        except Exception as error:  # surfaced to the UI through the job record
            jobs[job_id].update(status="failed", error=f"{type(error).__name__}: {error}")
            traceback.print_exc()

    threading.Thread(target=work, daemon=True).start()
    return jobs[job_id]


# ---- uploads --------------------------------------------------------------------------------

def _ingest_in_background(course_id: str, source: dict, target: Path, job_id: str, build_map: bool = True) -> None:
    """Read one file into the course in a background thread; the job record reports progress.

    Units are stored, tagged against the concept map, and the search index reloaded, so the
    tutor can cite the new material as soon as the job says done. When the course has no
    concept map yet (a new subject just uploaded), one is built from everything read, so the
    tutor and the lessons can work straight away instead of waiting for a separate step.
    """
    from .ingest import concepts as concept_map, ingest_source, organise, store_units

    db = open_course(course_id)

    def work() -> None:
        import numpy as np

        from . import embed

        log = jobs[job_id].setdefault("log", []).append
        try:
            units = ingest_source(source, target, settings.asset_dir(course_id), log)
            store_units(db, source, units)
            concepts = db.all("SELECT * FROM concepts ORDER BY ord")
            if concepts and units:
                vectors = np.stack([embed.from_blob(r["vec"]) for r in db.all(
                    "SELECT e.vec FROM embeddings e JOIN units u ON u.id = e.unit_id WHERE u.source_id = ? ORDER BY u.ord", [source["id"]])])
                rows = []
                for row in concept_map.tag_units(units, concepts, vectors, log):
                    # The map can be rebuilt while this runs: a tag for a concept that is
                    # gone would fail the foreign key and lose the whole file's tags.
                    if db.one("SELECT id FROM concepts WHERE id = ?", [row["concept_id"]]) and \
                            db.one("SELECT id FROM units WHERE id = ?", [row["unit_id"]]):
                        rows.append(row)
                db.insert_many("unit_concepts", rows, replace=True)
            if build_map and not concepts:
                if not settings.llm_api_key and settings.llm_mode != "replay":
                    # Building the map needs a model; without one, say so once and move on
                    # rather than pay for a failing call on every later upload.
                    log(f"no model key set: the concept map is not built. Add LLM_API_KEY to .env, or run `maris organise {course_id}` later.")
                else:
                    log("building the concept map from the material read so far")
                    try:
                        organise(db, log)
                    except Exception as error:   # the material is read either way; the map can be rebuilt later
                        log(f"the concept map could not be built ({type(error).__name__}: {error}); run `maris organise {course_id}` when a model is available")
            index_for(course_id, db).reload()
            jobs[job_id].update(status="done", units=len(units))
        except Exception as error:  # surfaced to the UI through the job record
            jobs[job_id].update(status="failed", error=f"{type(error).__name__}: {error}")
            traceback.print_exc()

    jobs[job_id].setdefault("log", []).append(f"ingesting {source['file']}")
    threading.Thread(target=work, daemon=True).start()


@app.post("/api/courses/{course_id}/upload")
async def upload(course_id: str, files: list[UploadFile] = File(...)) -> dict:
    """Save one or more PDFs, PPTXs or videos to a course. Nothing is read yet.

    Reading is the student's call: the files wait until they press Proceed in the app
    (POST /organise), which reads them all and builds the course map. This keeps a big
    upload from starting hours of work, or costing model calls, before it is wanted.
    """
    from .ingest import SUFFIX_KIND

    course(course_id)
    saved, skipped = [], []
    for file in files:
        name = re.sub(r"[^A-Za-z0-9._-]+", "-", Path(file.filename or "upload").name)
        suffix = Path(name).suffix.lower()
        if suffix not in SUFFIX_KIND:
            raise HTTPException(400, f"supported files: .pdf, .pptx, .mp4, .mov, .mkv, .webm (got {name})")
        target = settings.raw_dir / course_id / name
        if target.exists() and target.stat().st_size == (file.size or -1):
            # The same file, already saved: say so rather than read it twice as two sources.
            skipped.append(name)
            continue
        target.parent.mkdir(parents=True, exist_ok=True)
        with target.open("wb") as handle:
            while block := await file.read(1 << 20):
                handle.write(block)
        saved.append(name)
    message = f"{len(saved)} file{'s' if len(saved) != 1 else ''} saved. Press Proceed to read them into the course."
    if skipped:
        message += f" Already here, so not saved again: {', '.join(skipped)}."
    return {"status": "pending", "files": saved, "skipped": skipped, "message": message}


class Proceed(BaseModel):
    files: list[str] | None = None     # names to read; None means every file not read yet


@app.post("/api/courses/{course_id}/organise")
def organise_course(course_id: str, body: Proceed | None = None) -> dict:
    """Proceed: read the uploaded files that have not been read yet, then build the course map.

    Runs in the background; poll /api/jobs/{id}. A file is identified by its name (the source
    id is made from it), so a file already in the course is skipped: pressing Proceed again
    reads only what is new instead of re-reading everything and replacing what was there.
    `files` limits it to the ones the student ticked in the app; nothing is read that was
    not chosen, and the course's older material is never re-read.
    """
    from .ingest import SUFFIX_KIND, organise

    db = course(course_id)
    raw = settings.raw_dir / course_id
    known = {s["file"] for s in db.all("SELECT file FROM sources")}
    source_of = lambda target: {"id": "up-" + re.sub(r"[^a-z0-9]+", "-", target.stem.lower()).strip("-")[:40],  # noqa: E731
                               "kind": SUFFIX_KIND[target.suffix.lower()],
                               "title": target.stem.replace("-", " ").replace("_", " "),
                               "file": target.name, "licence": "uploaded by the student"}
    waiting = [name for name in pending_files(course_id, known) if (raw / name).suffix.lower() in SUFFIX_KIND]
    if body and body.files is not None:
        chosen = set(body.files)
        unknown = chosen - set(waiting)
        if unknown:
            raise HTTPException(400, f"not waiting to be read: {', '.join(sorted(unknown))}")
        waiting = [name for name in waiting if name in chosen]
    pending = [raw / name for name in waiting]
    if not pending and not db.one("SELECT id FROM units LIMIT 1"):
        raise HTTPException(409, "nothing to proceed on: upload material first")
    job_id = new_id("job")
    jobs[job_id] = {"id": job_id, "status": "running", "files": len(pending),
                    "log": [f"proceeding: reading {len(pending)} new file{'s' if len(pending) != 1 else ''}, then building the course map"]}

    def work() -> None:
        read, failed_files = 0, []
        for i, target in enumerate(pending):
            name = target.name
            source = source_of(target)
            sub = f"{job_id}-{i}"
            jobs[sub] = {"id": sub, "status": "running", "log": []}
            _ingest_in_background(course_id, source, target, sub, build_map=False)
            while jobs[sub]["status"] == "running":
                # Show the file's own progress while it is read, not only once it is done.
                last = (jobs[sub].get("log") or [""])[-1]
                if last and jobs[job_id]["log"][-1] != last:
                    jobs[job_id]["log"].append(last)
                time.sleep(0.5)
            if jobs[sub]["status"] == "done":
                read += 1
                jobs[job_id]["log"].append(f"{name}: read ({jobs[sub].get('units', 0)} units)")
            else:
                failed_files.append(name)
                jobs[job_id]["log"].append(f"{name}: FAILED, {jobs[sub].get('error', 'could not be read')}")
        try:
            if not db.one("SELECT id FROM units LIMIT 1"):
                raise RuntimeError("nothing has been read into this course yet: upload material and press Proceed")
            jobs[job_id]["log"].append("building the course map from all the material")
            result = organise(db, jobs[job_id]["log"].append)
            index_for(course_id, db).reload()
            jobs[job_id].update(status="done", read=read, failed=failed_files,
                                concepts=len(result["concepts"]), topics=len(result["topics"]))
            if failed_files:
                jobs[job_id]["log"].append(f"{len(failed_files)} file(s) could not be read; the rest are in the course.")
        except Exception as error:       # the files are still read; the map can be rebuilt later
            jobs[job_id].update(status="done" if read else "failed", read=read, failed=failed_files,
                                error=f"the map could not be built: {type(error).__name__}: {error}")

    threading.Thread(target=work, daemon=True).start()
    return jobs[job_id]


@app.post("/api/courses/{course_id}/bank")
def bank_course(course_id: str, rounds: int = 2) -> dict:
    """Build the question bank (the `maris bank` command, from the app).

    Runs in the background; poll /api/jobs/{id}. Each concept gets questions generated and
    verified against its sources; Practice then serves checked ones instead of writing new
    ones on every request. Running it again adds more, never duplicates.
    """
    from .assess.generate import build_bank

    db = course(course_id)
    if not db.one("SELECT id FROM concepts LIMIT 1"):
        raise HTTPException(409, "the course has no concept map yet: press Proceed first")
    job_id = new_id("job")
    jobs[job_id] = {"id": job_id, "status": "running",
                    "log": [f"writing and verifying questions for every concept ({min(max(rounds, 1), 5)} round(s))"]}

    def work() -> None:
        try:
            result = build_bank(db, min(max(rounds, 1), 5), lambda message: jobs[job_id]["log"].append(message))
            jobs[job_id].update(status="done", **result)
            jobs[job_id]["log"].append(f"bank: {result['generated']} written, {result['verified']} verified")
        except Exception as error:       # surfaced to the page through the job record
            jobs[job_id].update(status="failed", error=f"{type(error).__name__}: {error}")

    threading.Thread(target=work, daemon=True).start()
    return jobs[job_id]


# ---- tidying ------------------------------------------------------------------------------

@app.post("/api/courses/{course_id}/clean")
def clean_course(course_id: str) -> dict:
    """Remove what a course no longer needs: files already read (data/raw keeps only unread ones)
    and assets of sources that no longer exist.

    A raw file that is already a source has been read; its copy is only needed to read it
    again, which uploading does, so keeping it doubles the disk for nothing. Assets are the
    page images a citation opens: they are kept for every source still in the course,
    removed for the rest. Nothing that is still in the course waits to be read is touched.
    """
    db = course(course_id)
    sources = db.all("SELECT id, file FROM sources")
    known_files = {s["file"] for s in sources}
    raw = settings.raw_dir / course_id
    removed_files = []
    if raw.exists():
        for path in raw.iterdir():
            if path.is_file() and path.name in known_files:
                try:
                    path.unlink()
                    removed_files.append(path.name)
                except OSError:
                    pass
    assets = settings.asset_dir(course_id)
    known_ids = {s["id"] for s in sources}
    removed_assets = 0
    if assets.exists():
        for folder in assets.iterdir():
            if folder.is_dir() and folder.name not in known_ids:
                try:
                    shutil.rmtree(folder)
                    removed_assets += 1
                except OSError:
                    pass
    return {"raw_files_removed": removed_files, "asset_folders_removed": removed_assets,
            "kept_sources": len(known_ids)}


# ---- YouTube lectures ----------------------------------------------------------------------

class YoutubeRead(BaseModel):
    url: str
    topic: str


@app.get("/api/courses/{course_id}/youtube")
def youtube_search(course_id: str, q: str, limit: int = 6) -> list[dict]:
    """Lecture videos on YouTube for a topic: metadata only, nothing is downloaded."""
    from . import youtube

    course(course_id)
    try:
        return youtube.search(q, limit=min(max(limit, 1), 10))
    except RuntimeError as error:
        raise HTTPException(503, str(error)) from error


@app.post("/api/courses/{course_id}/youtube")
def youtube_read(course_id: str, body: YoutubeRead) -> dict:
    """Read a lecture's captions for the topic into this course (no video is downloaded).

    The video's transcript is cut to the passages that explain the topic and stored as a
    source, so the tutor can explain from them and cite the exact second.
    """
    from . import youtube
    from .ingest import store_units

    db = course(course_id)
    vid = youtube.video_id(body.url)
    if not vid:
        raise HTTPException(400, "not a YouTube video link")
    source = {"id": f"yt-{vid}", "kind": "video", "title": youtube.fetch_page_title(body.url),
              "file": vid, "licence": "see the source", "attribution": body.url}
    try:
        units = youtube.units_for(source, body.url, body.topic, print)
    except RuntimeError as error:
        raise HTTPException(422, str(error)) from error
    except Exception as error:       # a yt-dlp or network failure must not read as a server crash
        raise HTTPException(422, f"the video could not be read ({type(error).__name__}: {error})") from error
    store_units(db, source, units)
    index_for(course_id, db).reload()
    return {"source": source, "units": len(units),
            "excerpts": [{"unit_id": u["id"], "t_start": u["locator"]["t_start"], "text": u["text"][:280]} for u in units[:4]]}


@app.get("/api/jobs/{job_id}")
def job(job_id: str) -> dict:
    if job_id not in jobs:
        raise HTTPException(404, "unknown job")
    record = jobs[job_id]
    if record.get("status") == "running":
        last = record.get("heartbeat") or 0
        if last and time.time() - last > 15 * 60:
            # Nothing has touched it for a quarter of an hour: the process it ran in is gone.
            record = {"id": job_id, "status": "lost",
                      "error": "the server stopped while this was running, so it is no longer progressing. What was read is kept: press Proceed again to continue."}
            jobs[job_id] = record
    return record


# ---- evaluation results and files -----------------------------------------------------------

@app.get("/api/courses/{course_id}/evaluation")
def evaluation(course_id: str) -> dict:
    out = {}
    results = ROOT / "evaluation" / "results"
    for path in sorted(results.glob("*.json")) if results.exists() else []:
        out[path.stem] = json.loads(path.read_text(encoding="utf-8"))
    return out


@app.get("/media/{course_id}/{name}")
def media(course_id: str, name: str) -> FileResponse:
    path = (settings.raw_dir / course_id / name).resolve()
    if settings.raw_dir.resolve() not in path.parents or not path.exists():
        raise HTTPException(404)
    return FileResponse(path)   # Starlette serves byte ranges, so the player can seek


@app.get("/assets/{course_id}/{source_id}/{name}")
def asset(course_id: str, source_id: str, name: str) -> FileResponse:
    root = settings.asset_dir(course_id).resolve()
    path = (root / source_id / name).resolve()
    if root not in path.parents or not path.exists():
        raise HTTPException(404)
    return FileResponse(path, headers={"Cache-Control": "public, max-age=86400"})


class WebApp(StaticFiles):
    """The browser app. `no-cache` makes the browser revalidate each file, so an updated
    module is never mixed with stale ones (there is no build step to fingerprint names)."""

    async def get_response(self, path: str, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "no-cache"
        return response


app.mount("/", WebApp(directory=ROOT / "web", html=True), name="web")
