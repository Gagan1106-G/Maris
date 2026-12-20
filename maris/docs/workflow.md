# Workflow

The end-to-end working flow of Maris, from a course's raw files to what a student sees.
Each stage names the module that does the work; [architecture.md](architecture.md) explains
why each part is built the way it is, and [lessons.md](lessons.md), [grounding.md](grounding.md),
[learner-model.md](learner-model.md) and [evaluation.md](evaluation.md) go deeper on the
lesson, tutor, learner-model and evaluation stages.

```
PDF ─► render page ─┐
PPTX ─► parse + draw ├─► vision model ─► units with locators ─► embeddings ─► hybrid retrieval ─► tutor
video ─► ASR, frames ┘                         │                                   (cited segments, or decline)
                                               └─► concept map ─► verified question bank ─► adaptive assessment
                                                        └──────────► learner model ◄──── answers, conversations
                                                                        └──────────► lesson films, schedule, flashcards
```

## Stage 0: setup

1. `maris fetch <course>` reads `course/<id>/course.yaml` and downloads every source (textbook
   PDF, slide decks, lecture videos) into `data/raw/<course>/`, with retries and archive.org
   mirrors. Files shipped with the repository (the slide decks) are copied instead. Each
   source keeps its licence and attribution in the manifest.
2. The manifest is the course: id, title, description and a list of sources, each with an id,
   a kind (`textbook`, `slides`, `video`), a URL, a file name, a licence and an attribution.
   `chapters` on the textbook limits ingestion to named chapters.

## Stage 1: ingestion (`maris/ingest/`)

`build_course` loops over the manifest's sources and calls `ingest_source`, which picks the
reader by file type. Each file becomes **content units** in the course database.

| Input | Module | What it does | What a unit is |
|---|---|---|---|
| Textbook PDF | `ingest/pdf.py` | Finds chapter page ranges from the PDF outline; renders every page once at 1.6x; reads its text layer; sends the page image and the text layer to the vision model, one call per page; stops at end-of-chapter exercise lists | A passage, equation, figure or table, with `locator {"page", "rect"}` where `rect` is the highlight rectangle taken from the PDF's own character boxes |
| Slide deck PPTX | `ingest/slides.py` | Parses shapes itself (text, tables, pictures, and Office Math hidden in `mc:AlternateContent`); draws a preview of each slide with Pillow; asks the vision model for equations and a description of any diagram | One unit per slide, `locator {"slide": n}` |
| Lecture video | `ingest/video.py` | Transcribes with faster-whisper (word timestamps, cached per file hash in `data/asr_cache/`); groups words into ~40 s passages that end on sentences; grabs the frame at the end of each passage and reads the board with the vision model | A spoken passage (`locator {"t_start", "t_end"}`) and, when the board has content, a board reading that points at it as `sibling` |

The local models come from Hugging Face and are downloaded on first use: `bge-small-en-v1.5`
(embeddings) and `ms-marco-MiniLM-L-6-v2` (re-ranking) through fastembed, and Whisper
`small.en` for speech. They are named by `MARIS_EMBED_MODEL`, `MARIS_RERANK_MODEL` and
`MARIS_WHISPER_MODEL`, and any other Hugging Face model can be substituted.

The vision step (`ingest/vision.py`) is what makes the knowledge base usable: in the OpenStax
textbook every equation is vector graphics missing from the text layer, and the slide decks
hide their maths in blocks that ordinary extractors skip.

Every unit gets an id derived from its location (`textbook:p216:2`, `slides-ch5:s13`,
`v-l04v01:t133`), so ids stay stable across re-ingestions. `store_units` replaces a source's
units, inserts them, then embeds each unit with the local `bge-small-en-v1.5` model and stores
the vector in the `embeddings` table.

An upload from the Library page takes the same path. `POST /api/courses/{id}/upload` saves the
file under `data/raw/<course>/`, runs `ingest_source` on it in a background job, calls
`store_units`, tags the new units against the existing concept map and reloads the search
index. The result is rows in the course's SQLite database (`sources`, `units`, `embeddings`,
`unit_concepts`), not a JSON file. Only the JSON-valued columns (`locator`, `answer`,
`options`, `verification`, ...) are stored as JSON text inside that database, and the API
decodes them back into objects when they are read.

## Stage 2: organising the course map (`ingest/concepts.py`)

`organise` runs after ingestion:

1. A compact outline of the course is built from the units themselves (textbook sections,
   slide titles, lecture titles).
2. **One model call** turns the outline into 4-7 topics, 3-6 concepts per topic (each with a
   description and prerequisite ids).
3. **Code validates it**: unknown references are dropped, and an edge may only point
   backwards in teaching order, so the map is always a DAG.
4. **Tagging**: each unit is matched to one or two concepts. Embedding similarity shortlists
   six candidate concepts per unit and a model picks among them, in batches of 24. The result
   is written to `unit_concepts`.

## Stage 3: the question bank (`maris/assess/`)

`maris bank <course> --rounds 2` fills the bank for every concept:

1. **Assemble material** (`concept_material`): the units most strongly tagged with the
   concept, mixed across kinds (textbook, slides, figures, lecture, board).
2. **Generate** (`generate.py`): one model call per concept writes a blueprint of questions
   (MCQ, short answer, numerical; difficulties 1-5), grounded in those numbered excerpts.
3. **Verify**, four checks:
   - structure (fields, four distinct options, a valid key, a valid source);
   - grounding (every cited unit exists for this concept);
   - arithmetic (numerical items: the key is recomputed from the item's own formula by a
     whitelisted evaluator in `numeric.py`);
   - a blind solve by a *different* model, which must agree with the key.
4. **Novelty**: near-duplicates of banked questions are rejected by embedding similarity.
5. Only survivors are stored with `status = verified`; every check is kept in `verification`.

## Stage 4: retrieval (`maris/retrieve.py`)

`Index` loads all units and vectors into memory once per course. A search:

- runs BM25 over the units and dense cosine similarity over the embeddings;
- fuses the two rankings by reciprocal rank fusion;
- keeps a passage and its board reading from the same moment together;
- re-ranks the top candidates with the local cross-encoder (ms-marco-MiniLM);
- returns the best `k` hits with their scores.

At about a thousand units, exact in-memory search is enough, and it keeps results reproducible.

## Stage 5: the tutor (`maris/tutor.py`)

One turn is four steps:

1. **Understand** (small model): rewrite the message as a standalone English search query,
   classify the intent, read it as evidence about the student, and grade it if it answers a
   pending check question.
2. **Retrieve** (local): hybrid search plus re-ranking; if the student is weak on a
   prerequisite, its best passage is added and marked.
3. **Answer** (tutor model): the reply must be JSON of segments, each naming the excerpt ids
   that support it, plus a coverage verdict (`covered`, `partial`, `not_covered`), what is
   missing, optional outside knowledge, and an optional check question.
4. **Enforce** (code): a segment with no valid source is deleted, an answer with no surviving
   segment becomes a refusal, and outside knowledge is dropped unless the student allowed it.
   A retrieval score below `NO_EVIDENCE` refuses before the answer model is even called.

Small talk and "what should I study" are handled without retrieval; the latter is answered
from the learner model (`_advice`).

## Stage 6: assessment and the learner model (`maris/assess/session.py`, `maris/learner.py`)

Three assessment kinds share one lifecycle (`start`, `next_question`, `answer`, `finish`):

- **diagnostic**: 10 questions chosen by expected information about mastery, walking the
  prerequisite map (cold start);
- **quiz**: adaptive practice, each next question chosen for the weakest ready concept and
  the item whose predicted success rate is closest to 85 %;
- **exam**: a fixed paper with even coverage and a difficulty spread; feedback is held back
  until the end.

Every answer is graded (`grade.py`: deterministic for MCQ and numerical, a model for short
answers, with a key-point fallback), then folded into the learner model. For each student
and concept the model keeps one belief, updated by Bayesian knowledge tracing with
item-aware guess and slip, a learning step that can never reward a miss, forgetting, and
evidence that flows along the prerequisite graph. Every update is logged in `evidence` with
the belief before and after. At the end a report is built: score, per-concept results, weak
topics traced to their weakest prerequisite, misconceptions, next steps and study links.

## Stage 7: what the student sees (`maris/api.py`, `web/`)

`maris serve` starts FastAPI on 127.0.0.1:8000. The routes are thin wrappers over the package,
and the browser app (plain ES modules, no build step) is served by the same process:

| View | Uses |
|---|---|
| Tutor | `/chat`, `/messages`; numbered citations open the source viewer |
| Lessons | `/lessons` (GET/POST), `/jobs/{id}`; a lesson is cut in a background thread |
| Practice | `/assessments`, `/assessments/{id}/answers`; diagnostic, quiz, exam and report |
| Progress | `/students/{id}`, `/schedule`, `/flashcards`; mastery, evidence log, plan, cards |
| Course map | `/overview`, `/students/{id}`; the prerequisite graph coloured by mastery |
| Library | `/overview`, `/units`, `/upload`; sources, how each was read, upload |
| Evidence | `/evaluation`; the result files under `evaluation/results/` |

The source viewer opens a citation at its exact place: the textbook page with the passage
outlined, the slide, or the lecture video seeked to the second, beside the text the system
read there.

## Stage 8: lesson films (`maris/lesson/`)

`maris lesson <course> --student <name> [--concept <id>]` (or the Lessons page) cuts a
narrated film of about two minutes:

1. `script.next_concept`: the concept the learner model most wants taught.
2. `script.material`: a few units of each kind tagged with the concept, plus a prerequisite passage first if one is shaky.
3. `script.worked_example` and `script.mistake`: the textbook's own worked example (problem, strategy, solution, significance) and the student's own latest wrong answer, else a bank mistake.
4. `script.write`: one model call writes the narration, with focuses (quoted words to light) and things to keep.
5. `script._grounded` / `_steps`: code drops any scene that does not name a valid source, that reuses one, whose quote is not in the passage word for word, or whose lecture words are not in the transcript; the example's steps must follow the book's order and include the solution. Too few scenes left, and no lesson is made.
6. `build.py`: re-renders pages at 3x, finds the passage extent and the printed position of the quoted words, decodes lecture clips, synthesises the narrator's voice (Kokoro-82M, cached per line), typesets formulas on cards with the shipped KaTeX fonts.
7. `render.py`: Pillow draws every frame (slow camera moves, a passage outlined, captions, the source tag, a numbered citation), PyAV encodes H.264 + AAC.
8. The storyboard is stored in `lessons` and returned to the app with a source for every scene.

## Stage 9: scheduling and revision (`maris/schedule.py`, `maris/revision.py`)

- **Schedule**: a deterministic plan from the learner model: weak or unseen concepts first in
  prerequisite order, reviews placed where the forgetting curve says belief will slip below
  60 %, spaced reviews 2 and 5 days after first study, and a mock exam on the last day. Every
  item carries the reason it is there; what does not fit is reported, not dropped.
- **Flashcards**: cited cards for the weakest concepts, written from their source units; if no
  model is reachable, cards are drawn from the verified question bank instead.

## Stage 10: evaluation (`evaluation/`)

`make eval` runs each script, which writes a JSON result under `evaluation/results/`:

| Script | Measures |
|---|---|
| `retrieval.py` | hit@1/3/6 and MRR against known gold locations, for hybrid+rerank and ablations, with and without vision |
| `ablation.py` | RAGAS context recall with vision against a `--no-vision` knowledge base |
| `grounding.py` | refusal matrix on in/off-material questions, citation location, citation support judged by another model, with a judge control |
| `ragas_eval.py` | RAGAS faithfulness, answer relevancy, context precision and recall over the saved answers |
| `simulate.py` | 720 simulated students, 6 profiles x 3 policies: true-proficiency gain, model accuracy, repeats |
| `lessons.py` | scenes kept and dropped, worked examples, support of every spoken line, own-mistake hit rate |
| `report.py` | rewrites `docs/results.md` and the results block of the README from the JSON files |

## The two ways to run it

- **Live** (`MARIS_LLM_MODE=live`, the default): every model call goes to the OpenAI-compatible
  endpoint (`LLM_BASE_URL`, `LLM_API_KEY`) and its reply is appended to
  `data/llm_cache/<namespace>.jsonl`.
- **Replay** (`MARIS_LLM_MODE=replay`): no network at all; replies are read from the committed
  cache. `make course` and `make replay` build the whole sample course and the evaluation
  this way, without an API key.

## The commands

```bash
maris fetch mechanics        # download the course files
maris ingest mechanics       # read them into the knowledge base and build the concept map
maris bank mechanics         # generate and verify questions
maris serve                  # the web app at http://127.0.0.1:8000
maris lesson mechanics --concept friction-forces   # one lesson film
maris stats mechanics        # knowledge-base and question-bank counts
maris organise mechanics     # rebuild the concept map and tags only
```
