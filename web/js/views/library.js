// Library: what is in the knowledge base, how each piece was read, and a place to add more.
import { api, coursePath, h, icon, kindIcon, rich, state, toast } from "../core.js";
import { openCitation } from "../viewer.js";
import { refreshOverview } from "../main.js";

const kindLabel = { text: "passages", equation: "equations", figure: "figures", slide: "slides", transcript: "spoken passages", frame: "board readings" };

/** One-line preview of a unit: headings and line breaks flattened, cut on a word (never inside maths). */
function preview(text) {
  const flat = text.replace(/^### (.+)$/gm, "$1:").replace(/\$\$/g, "$").replace(/\s+/g, " ").trim();
  if (flat.length <= 260) return flat;
  let cut = flat.slice(0, 260);
  if ((cut.match(/\$/g) || []).length % 2) cut = cut.slice(0, cut.lastIndexOf("$"));
  return `${cut.slice(0, cut.lastIndexOf(" "))} …`;
}

function modalityBar(by) {
  const total = Object.values(by).reduce((a, b) => a + b, 0) || 1;
  return h("div.bar", { title: Object.entries(by).map(([k, v]) => `${k}: ${v}`).join(", ") },
    ["text", "vision", "speech"].map((m) => (by[m] ? h(`i.${m}`, { style: `width:${(by[m] / total) * 100}%` }) : null)));
}

export async function libraryView() {
  const overview = await refreshOverview();
  const stats = overview.stats;
  const units = h("div");
  const total = stats.units;
  const vision = stats.units_by_modality.vision || 0;

  async function deleteSource(source) {
    const sure = confirm(`Remove "${source.title}"?\n\nIts ${source.units} units, embeddings and concept tags go with it, and questions that only it supported. This cannot be undone.`);
    if (!sure) return;
    try {
      const out = await api(coursePath(`/sources/${encodeURIComponent(source.id)}`), undefined, "DELETE");
      toast(`Removed ${out.units} units${out.questions ? ` and ${out.questions} questions` : ""}.`);
      location.reload();
    } catch (error) {
      toast(`Could not remove it: ${error.message}`);
    }
  }

  // One source: click the row to read its units, or the × to remove it (with a confirmation).
  function sourceRow(s) {
    const remove = h("button.btn.ghost.sm.danger", {
      title: "Remove this source", "aria-label": `Remove ${s.title}`,
      onclick: (event) => { event.stopPropagation(); deleteSource(s); },
    }, icon("close"));
    return h("div.src", { onclick: () => showUnits(s) },
      icon(kindIcon(s.kind)),
      h("div", h("div.t", s.title),
        h("div.tiny", Object.entries(s.by_kind).map(([k, v]) => `${v} ${kindLabel[k] || k}`).join(" · "), s.licence ? ` · ${s.licence}` : ""),
        h("div", { style: "max-width:420px;margin-top:5px" }, modalityBar(s.by_modality))),
      h("div", { style: "display:flex;align-items:center;gap:10px" }, h("span.tiny", `${s.units} units`), remove));
  }

  async function showUnits(source) {
    units.replaceChildren(h("div.card", h("p.muted", "Loading…")));
    const rows = await api(coursePath(`/units?source_id=${encodeURIComponent(source.id)}&limit=600`));
    units.replaceChildren(h("div.card", { style: "padding:0" },
      h("div", { style: "padding:14px 18px;display:flex;justify-content:space-between;gap:12px;align-items:baseline" },
        h("h2", source.title), h("span.tiny", `${rows.length} citable units · ${source.licence || ""}`)),
      rows.map((u) => h("div.unit", { onclick: () => openCitation(u) },
        h("div", h("div.small", h("strong", u.place)), h(`span.chip.${u.modality}`, u.kind)),
        h("div", h("div.tiny", u.section || ""), h("div.x", { html: rich(preview(u.text)) }))))));
    units.scrollIntoView({ behavior: "smooth", block: "start" });
  }

  // Search the knowledge base: the same hybrid retrieval the tutor uses, shown with its sources.
  const hits = h("div");
  const box = h("input.field", { type: "search", placeholder: "Search your course material…", "aria-label": "Search the course material" });
  let timer = null;
  let asked = 0;
  async function runSearch() {
    const q = box.value.trim();
    if (q.length < 2) { hits.replaceChildren(); return; }
    const mine = ++asked;
    hits.replaceChildren(h("p.muted", "Searching…"));
    try {
      const rows = await api(coursePath(`/search?q=${encodeURIComponent(q)}&k=8`));
      if (mine !== asked) return;          // a newer keystroke has already asked
      hits.replaceChildren(rows.length
        ? h("div.card", { style: "padding:0" }, rows.map((u) => h("div.unit", { onclick: () => openCitation(u) },
            h("div", h("div.small", h("strong", u.source_title), h("span.muted", ` · ${u.place}`)), h(`span.chip.${u.modality}`, u.kind)),
            h("div", { html: rich(preview(u.text)) }))))
        : h("p.muted", "Nothing in the course matches that."));
    } catch (error) {
      if (mine === asked) hits.replaceChildren(h("p.muted", `Search failed: ${error.message}`));
    }
  }
  box.addEventListener("input", () => { clearTimeout(timer); timer = setTimeout(runSearch, 250); });
  box.addEventListener("keydown", (e) => { if (e.key === "Enter") { clearTimeout(timer); runSearch(); } });

  const log = h("div.log", { hidden: true });
  const drop = h("div.drop",
    icon("upload"), h("div", { style: "margin-top:6px" }, h("strong", "Add a source"), " · drop a PDF, PPTX or lecture video here, or "),
    h("label.btn.sm", { style: "margin-top:8px" }, "Choose files", h("input", { type: "file", multiple: true, accept: ".pdf,.pptx,.mp4,.mov,.mkv,.webm", hidden: true, onchange: (e) => upload([...e.target.files]) })),
    h("div.tiny", { style: "margin-top:8px" }, "A whole subject at once is fine: select all its PDFs. Pages are rendered and read with vision, slides are parsed and rendered, video is transcribed."),
    log);
  drop.addEventListener("dragover", (e) => { e.preventDefault(); drop.classList.add("over"); });
  drop.addEventListener("dragleave", () => drop.classList.remove("over"));
  drop.addEventListener("drop", (e) => { e.preventDefault(); drop.classList.remove("over"); upload([...e.dataTransfer.files]); });

  async function upload(files) {
    if (!files || !files.length) return;
    log.hidden = false;
    log.textContent = `uploading ${files.length} file${files.length === 1 ? "" : "s"}…`;
    const form = new FormData();
    for (const file of files) form.append("files", file);
    let response;
    try {
      response = await fetch(`/api${coursePath("/upload")}`, { method: "POST", body: form });
    } catch (error) {
      log.textContent = `upload failed: ${error.message}. Is the Maris server still running?`;
      return;
    }
    if (!response.ok) {
      let detail = response.statusText;
      try { detail = (await response.json()).detail || detail; } catch { /* not JSON */ }
      log.textContent = `upload failed: ${detail}`;
      return;
    }
    const saved = await response.json();
    // Nothing is read yet: the files wait for Proceed, so a big upload starts no work by itself.
    const savedList = h("div.pending-files", saved.files.map((name) => h("div.pending-file", icon("book"), h("span", name))));
    log.replaceChildren(
      h("div", saved.files.length
        ? `${saved.files.length} file${saved.files.length === 1 ? "" : "s"} saved to this course:`
        : "Nothing new to save: those files are already in this course."),
      saved.files.length ? savedList : null,
      saved.skipped && saved.skipped.length
        ? h("div.tiny", `Already in this course: ${saved.skipped.join(", ")}. To read one again, remove it from Sources first.`)
        : null,
      h("div.tiny", { style: "margin-top:4px" }, "Nothing has been read yet. Press Proceed when you have added everything, and Maris will read it all and build the course map."),
      h("button.btn.sm", { style: "margin-top:8px", onclick: () => proceed() }, "Proceed now"));
    // Show them at once in the column too, ticked, so an upload is never invisible.
    for (const name of saved.files) { waiting.add(name); chosen.add(name); }
    // The list of sources lives higher on this page, so it is drawn whenever it is on screen;
    // the log right here always says what was added, and offers to read it.
    drawPending();
    if (!column()) toast(`${saved.files.length} file(s) saved: press Proceed to read them (Sources, at the top)`);
  }

  // Which uploaded files to read: each waits with a tick, all ticked at first (a whole subject
  // at once is the common case), and the student can untick the ones that are not this course.
  const waiting = new Set(overview.pending || []);
  const chosen = new Set(waiting);
  const column = () => document.getElementById("src-list");

  function pendingRow(name) {
    const tick = h("input", { type: "checkbox", checked: true, "aria-label": `Read ${name}`,
      onchange: (e) => { e.target.checked ? chosen.add(name) : chosen.delete(name); refreshCount(); } });
    return h("div.src.pending", h("span.dot.unknown"),
      h("label", { style: "display:flex;gap:8px;align-items:center;cursor:pointer" }, tick,
        h("div", h("div.t", name), h("div.tiny", "Saved, waiting to be read"))),
      h("button.btn.sm", { onclick: () => proceed([name]) }, "Read this"));
  }
  const pendingList = h("div");
  const proceedCount = h("span");
  function refreshCount() {
    proceedCount.textContent = chosen.size === waiting.size ? `Proceed (${waiting.size})` : `Proceed (${chosen.size} of ${waiting.size})`;
  }
  function drawPending() {
    pendingList.replaceChildren(...[...waiting].map(pendingRow));
    refreshCount();
  }

  // Clean: after everything is read, remove the raw copies and the assets of removed sources,
  // so a course does not quietly keep gigabytes it no longer needs.
  async function clean() {
    try {
      const out = await api(coursePath("/clean"), {});
      toast(`Freed ${out.raw_files_removed.length} file(s) already read and ${out.asset_folders_removed} removed source(s)' images. ${out.kept_sources} source(s) kept.`);
    } catch (error) {
      toast(`Could not clean: ${error.message}`);
    }
  }

  // Bank: write and verify practice questions for every concept, so Practice serves them at once.
  async function buildBank() {
    const lines = h("div.pre");
    log.hidden = false;
    log.replaceChildren(h("div.tiny", "Writing and verifying questions for every concept… (this needs the model, and can take a while)"), lines);
    try {
      const job = await api(coursePath("/bank"), {});
      let current = job;
      while (current.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 2000));
        try { current = await api(`/jobs/${job.id}`); } catch (error) { lines.textContent = `stopped following the job: ${error.message}`; return; }
        lines.textContent = (current.log || []).slice(-8).join("\n");
      }
      if (current.status === "done") {
        // Say what actually happened: an empty bank usually means no tagged material, not success.
        const rejected = Object.values(current.rejected || {}).reduce((a, b) => a + b, 0);
        const skipped = current.skipped || [];
        if (current.verified > 0) {
          toast(`Question bank: ${current.verified} verified questions (${current.generated} written). Practice now serves them.`);
        } else if (skipped.length) {
          // A concept is skipped when its question call failed: a quota, no key, or no tagged material.
          toast(`No questions were written: ${skipped.length} concept(s) were skipped. First reason: ${skipped[0]}`);
        } else {
          toast(`No question could be verified (${current.generated} written, ${rejected} rejected). The material is tagged (the Library shows it), so the questions themselves failed a check; the log below has the per-concept counts.`);
        }
        lines.textContent = (current.log || []).slice(-12).join("\n");
      } else {
        lines.textContent += `\nfailed: ${current.error}`;
      }
    } catch (error) {
      lines.textContent = `failed: ${error.message}`;
    }
  }

  // Proceed: after uploading a subject's PDFs, build one course map from all of them.
  // While a job runs the button is disabled: a second Proceed would only queue the same work again.
  let running = false;
  // Show a running job's log with a live mark: the ● alternates while it is polled, so a slow
  // job and a stopped one look different, and no new line for 90 s is said out loud.
  async function follow(job) {
    const lines = h("div.pre");
    const alive = h("div.tiny.live", { style: "margin-top:6px" });
    log.hidden = false;
    log.replaceChildren(h("div.tiny", { style: "margin-top:8px" }, "Reading the new files, then building the course map…"), lines, alive);
    let beats = 0, idle = 0, lastLog = "";
    const beat = () => {
      beats += 1;
      alive.textContent = `${beats % 2 ? "●" : "○"} working · checked ${beats}s ago`;
    };
    let current = job;
    try {
      while (current.status === "running") {
        await new Promise((resolve) => setTimeout(resolve, 1500));
        beat();
        try {
          current = await api(`/jobs/${job.id}`);
        } catch (error) {
          lines.textContent += `\nthe job could not be followed any more: ${error.message}. The files read so far are kept; reload the page and press Proceed again for the rest.`;
          alive.textContent = "✕ stopped";
          return;
        }
        const text = (current.log || []).slice(-8).join("\n");
        idle = text === lastLog ? idle + 1 : 0;
        lastLog = text;
        lines.textContent = text;
        log.scrollTop = log.scrollHeight;
        if (idle > 60) alive.textContent = "… no new line for 90 s: a long page, or the model is slow. It is still being checked.";
      }
    } catch (error) {
      lines.textContent += `\nfailed: ${error.message}`;
      alive.textContent = "✕ stopped";
      return;
    }
    alive.textContent = current.status === "done" ? "✓ done" : "✕ stopped";
    if (current.status === "done") {
      toast(current.concepts !== undefined
        ? `Read ${current.read || 0} file(s). Course map: ${current.topics} topics, ${current.concepts} concepts.`
        : `Read ${current.read || 0} file(s).`);
      if (current.failed && current.failed.length) toast(`${current.failed.length} file(s) could not be read: ${current.failed.join(", ")}`);
      location.reload();
    } else {
      lines.textContent += `\nfailed: ${current.error}`;
      log.append(h("button.btn.sm", { style: "margin-top:8px", onclick: () => location.reload() }, "Reload the page"));
    }
  }

  async function proceed(only = null) {
    if (running) return;
    const files = only || [...chosen];
    if (!files.length) {
      if (waiting.size) {
        toast("Tick at least one file to read (the boxes under Sources).");
        column()?.scrollIntoView({ behavior: "smooth", block: "start" });
      } else if (overview.sources && overview.sources.length) {
        // Everything uploaded is already read: Proceed's remaining work is the course map,
        // which is exactly what rebuilds after a map was lost.
        try {
          const job = await api(coursePath("/organise"), { files: [] });
          toast("Every file is already read. Rebuilding the course map from them…");
          await follow(job);
        } catch (error) {
          toast(`Could not rebuild the map: ${error.message}`);
        }
      } else {
        toast("Nothing is waiting to be read: upload a file first.");
      }
      return;
    }
    running = true;
    document.querySelectorAll(".btn").forEach((b) => { if (/Proceed|Read this/.test(b.textContent)) b.disabled = true; });
    try {
      await follow(await api(coursePath("/organise"), { files }));
    } catch (error) {
      toast(`Proceed failed: ${error.message}`);
    } finally {
      running = false;
    }
  }

  drawPending();
  return h("div",
    h("div.head", h("div", h("h1", "Library"), h("p", "Everything the tutor is allowed to say comes from here. Each source is cut into citable units that remember their page, slide or timestamp."))),
    h("div.grid.cols-4",
      h("div.card.stat", h("div.n", overview.sources.length), h("div.l", "sources"), h("div.s", Object.entries(stats.sources).map(([k, v]) => `${v} ${k}`).join(" · "))),
      h("div.card.stat", h("div.n", total.toLocaleString()), h("div.l", "citable units"), h("div.s", `${stats.units_tagged} tagged to a concept`)),
      h("div.card.stat", h("div.n", `${Math.round((vision / Math.max(total, 1)) * 100)}%`), h("div.l", "needed vision to read"), h("div.s", "equations, figures, slides with pictures, the board")),
      h("div.card.stat", h("div.n", Object.values(stats.questions_verified).reduce((a, b) => a + b, 0)), h("div.l", "verified questions"), h("div.s", Object.entries(stats.questions_verified).map(([k, v]) => `${v} ${k}`).join(" · ")))),
    h("section",
      h("div.section-title", h("h2", "Sources"),
        h("div.legend", h("span", h("i", { style: "background:#b4ad9c" }), "text layer"), h("span", h("i", { style: "background:#5a6ad0" }), "read by vision"), h("span", h("i", { style: "background:#3aa37c" }), "speech to text"))),
      h("div.card", { style: "padding:0" },
        h("div.src.src-head",
          h("span"),
          h("div", h("div.t", "Sources"), h("div.tiny", "Click one to read its units, or remove it")),
          h("div", { style: "display:flex;gap:6px" },
            h("button.btn.sm", { onclick: () => drop.scrollIntoView({ behavior: "smooth", block: "center" }) }, icon("upload"), "Add source"),
            h("button.btn.sm", { title: "Read the ticked files and build the course map", onclick: () => proceed() }, icon("arrow"), "Proceed"),
            h("button.btn.sm", { title: "Write and verify practice questions for every concept", onclick: buildBank }, icon("quiz"), "Build question bank"),
            h("button.btn.sm", { title: "Remove files already read and images of removed sources", onclick: clean }, icon("close"), "Clean"))),
        h("div", { id: "src-list" },
          waiting.size ? h("div.pending-head", h("div", h("strong", "Waiting to be read"),
            h("div.tiny", "Untick anything that is not part of this course.")), h("span", proceedCount)) : null,
          pendingList,
          overview.sources.map(sourceRow)))),
    h("section",
      h("div.section-title", h("h2", "Search"),
        h("div.legend", h("span", "Hybrid search over every unit: exact words and meaning, re-ranked. Click a hit to open its source."))),
      h("div.card", box, h("div", { style: "margin-top:10px" }, hits))),
    h("section", drop),
    h("section", units));
}
