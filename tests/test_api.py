"""HTTP routes, exercised through FastAPI's TestClient on the synthetic course.

Every route here is deterministic (no model call): listing, overview, units, students,
assessment start/answer, and the static app. Routes that need a model are covered by the
tutor tests instead.
"""
import json
from dataclasses import replace

import pytest

pytest.importorskip("fastapi")
from fastapi.testclient import TestClient  # noqa: E402

from maris import api as api_module  # noqa: E402
from maris import db as db_module  # noqa: E402
from maris.config import settings  # noqa: E402
from maris.db import Database  # noqa: E402


@pytest.fixture
def client(db, tmp_path, monkeypatch):
    """The real app, with the course database reachable as `mechanics` under a temporary data directory."""
    (tmp_path / "kb" / "mechanics").mkdir(parents=True)
    target = tmp_path / "kb" / "mechanics" / "kb.sqlite"
    copy = Database(target)
    db.conn.backup(copy.conn)   # the fixture's rows, schema included, in a real file the app can open
    copy.conn.close()
    monkeypatch.setattr(api_module, "settings", replace(settings, data_dir=tmp_path))
    monkeypatch.setattr(db_module, "_open", {})   # open_course caches connections; start empty
    return TestClient(api_module.app)


def test_unknown_course_is_a_404(client):
    assert client.get("/api/courses/not-a-course/overview").status_code == 404
    assert client.get("/api/courses/Bad_ID/overview").status_code == 404   # invalid id shape


def test_overview_and_units(client):
    overview = client.get("/api/courses/mechanics/overview").json()
    assert overview["stats"]["concepts"] == 3
    assert [c["id"] for c in overview["concepts"]] == ["position", "velocity", "acceleration"]

    units = client.get("/api/courses/mechanics/units").json()
    assert len(units) == 3
    assert {"unit_id", "source_id", "place", "locator", "excerpt"} <= set(units[0])

    one = client.get(f"/api/courses/mechanics/units/{units[0]['unit_id']}").json()
    assert one["locator"]["page"] == 1


def test_login_checks_the_password_and_is_case_insensitive(client):
    created = client.post("/api/courses/mechanics/login", json={"name": "Asha", "password": "hunter22"}).json()
    assert created["created"] is True and created["student"]["name"] == "Asha"
    assert "password" not in created["student"]            # the hash never leaves the server
    again = client.post("/api/courses/mechanics/login", json={"name": "asha", "password": "hunter22"}).json()
    assert again["created"] is False and again["student"]["id"] == created["student"]["id"]
    assert client.post("/api/courses/mechanics/login", json={"name": "asha", "password": "wrong"}).status_code == 401


def test_a_new_name_needs_a_password_of_four_characters(client):
    assert client.post("/api/courses/mechanics/login", json={"name": "Ravi"}).status_code == 400
    assert client.post("/api/courses/mechanics/login", json={"name": "Ravi", "password": "abc"}).status_code == 400
    assert client.post("/api/courses/mechanics/login", json={"name": "Ravi", "password": "abcd"}).json()["created"] is True


def test_an_account_from_before_passwords_sets_one_on_first_sign_in(client, db):
    db.insert("students", {"id": "old", "name": "Old", "created": 0.0, "profile": {}, "password": None})
    assert client.post("/api/courses/mechanics/login", json={"name": "Old"}).status_code == 400
    assert client.post("/api/courses/mechanics/login", json={"name": "Old", "password": "fresh1"}).json()["created"] is False
    assert client.post("/api/courses/mechanics/login", json={"name": "Old", "password": "fresh1"}).status_code == 200
    assert client.post("/api/courses/mechanics/login", json={"name": "Old", "password": "other1"}).status_code == 401


def test_the_student_list_never_includes_a_password(client):
    client.post("/api/courses/mechanics/login", json={"name": "Asha", "password": "hunter22"})
    rows = client.get("/api/courses/mechanics/students").json()
    assert rows and all("password" not in row for row in rows)


def test_a_quiz_runs_to_a_report(client):
    started = client.post("/api/courses/mechanics/students/s1/assessments", json={"kind": "quiz", "n": 3}).json()
    question = started["question"]
    assert "answer" not in question and "explanation" not in question
    seen = 0
    while question:
        response = 0 if question["type"] == "mcq" else "10"
        result = client.post(f"/api/courses/mechanics/assessments/{started['assessment_id']}/answers",
                             json={"question_id": question["id"], "response": response}).json()
        seen += 1
        question = result["next"]
    assert seen == 3
    assert result["report"]["score"]["possible"] == 3


def test_an_unknown_assessment_kind_is_rejected(client):
    assert client.post("/api/courses/mechanics/students/s1/assessments", json={"kind": "popquiz"}).status_code == 400


def test_the_web_app_is_served(client):
    page = client.get("/")
    assert page.status_code == 200 and "Maris" in page.text
    assert page.headers["cache-control"] == "no-cache"   # no build step: always revalidate


def test_the_same_upload_twice_is_saved_once(client, tmp_path):
    """Two uploads of the same PDF must not become two sources; a second file still gets in."""
    raw = tmp_path / "raw" / "mechanics"
    raw.mkdir(parents=True)
    body = b"%PDF-1.4 one page"
    first = client.post("/api/courses/mechanics/upload", files={"files": ("module-1.pdf", body, "application/pdf")})
    assert first.status_code == 200 and first.json()["files"] == ["module-1.pdf"]
    again = client.post("/api/courses/mechanics/upload", files={"files": ("module-1.pdf", body, "application/pdf")})
    assert again.json()["files"] == [] and again.json()["skipped"] == ["module-1.pdf"]
    second = client.post("/api/courses/mechanics/upload", files={"files": ("module-2.pdf", b"%PDF-1.4 two", "application/pdf")})
    assert second.json()["files"] == ["module-2.pdf"]
    assert sorted(p.name for p in raw.iterdir()) == ["module-1.pdf", "module-2.pdf"]


def test_a_job_outlives_the_page_that_started_it(client):
    """Job records are kept on disk, so a poll after a restart finds the job instead of a 404."""
    api_module.jobs["job_saved"] = {"id": "job_saved", "status": "done", "read": 2}
    assert client.get("/api/jobs/job_saved").json()["status"] == "done"
    saved = json.loads((api_module.settings.data_dir / "jobs.json").read_text())
    assert saved["job_saved"]["read"] == 2


def test_clean_removes_read_files_and_orphan_assets_only(client, tmp_path):
    """A file already read is removed; one waiting to be read is kept; assets of live sources stay."""
    raw = tmp_path / "raw" / "mechanics"
    raw.mkdir(parents=True)
    (raw / "read.pdf").write_bytes(b"%PDF")
    (raw / "waiting.pdf").write_bytes(b"%PDF")
    assets = tmp_path / "kb" / "mechanics" / "assets"
    for name in ("book", "gone"):
        (assets / name).mkdir(parents=True)
    db = api_module.course("mechanics")
    db.insert("sources", {"id": "book", "kind": "textbook", "title": "Book", "file": "read.pdf", "licence": "", "meta": {}})
    out = client.post("/api/courses/mechanics/clean").json()
    assert out["raw_files_removed"] == ["read.pdf"]
    assert sorted(p.name for p in raw.iterdir()) == ["waiting.pdf"]
    assert (assets / "book").exists() and not (assets / "gone").exists()


def test_proceed_reads_only_the_chosen_files(client, tmp_path):
    """The files ticked in the app are the ones read; an unknown name is refused, not ignored."""
    raw = tmp_path / "raw" / "mechanics"
    raw.mkdir(parents=True)
    for name in ("module-1.pdf", "module-2.pdf"):
        (raw / name).write_bytes(b"%PDF")
    refused = client.post("/api/courses/mechanics/organise", json={"files": ["not-uploaded.pdf"]})
    assert refused.status_code == 400 and "not-uploaded.pdf" in refused.json()["detail"]
    job = client.post("/api/courses/mechanics/organise", json={"files": ["module-2.pdf"]}).json()
    assert job["files"] == 1 and "1 new file" in job["log"][0]
