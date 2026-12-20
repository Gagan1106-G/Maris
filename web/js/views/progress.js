// Progress: the learner model made visible. Mastery per concept, the evidence behind each
// number, a study schedule built from weak topics and forgetting curves, and cited flashcards.
import { api, areaChart, audioButton, countUp, fill, h, icon, masteryColor, masteryRing, pct, rich, state, studentPath } from "../core.js";
import { sourceRow } from "../viewer.js";

const sourceLabel = { quiz: "quiz answer", diagnostic: "diagnostic answer", chat: "conversation", inferred: "inferred from the course map" };

function ago(ts) {
  const minutes = (Date.now() / 1000 - ts) / 60;
  if (minutes < 1) return "just now";
  if (minutes < 60) return `${Math.round(minutes)} min ago`;
  if (minutes < 1440) return `${Math.round(minutes / 60)} h ago`;
  return `${Math.round(minutes / 1440)} d ago`;
}

/** A KPI tile whose number counts up to its value. */
function statTile(format, value, label, empty = "0", sub = "") {
  const n = h("div.n");
  const tile = h("div.card.stat", n, h("div.l", label), sub ? h("div.s", sub) : null);
  requestAnimationFrame(() => (value === null || value === undefined ? (n.textContent = empty) : countUp(n, value, format)));
  return tile;
}

export async function progressView() {
  const data = await api(studentPath());
  const concepts = data.concepts;
  const byId = Object.fromEntries(concepts.map((c) => [c.concept_id, c]));
  const assessed = concepts.filter((c) => c.n_obs > 0);
  const counts = { mastered: 0, developing: 0, weak: 0, unknown: 0 };
  concepts.forEach((c) => { counts[c.level] += 1; });
  const repeats = data.attempts.n - data.attempts.distinct_questions;

  const mastery = h("div.card", h("div.section-title", h("h2", "Mastery by concept"),
    concepts.length ? masteryRing(assessed.length ? assessed.reduce((a, c) => a + c.mastery, 0) / assessed.length : 0, "var(--mastered)", 44) : null),
    h("div.legend", { style: "margin-bottom:10px" },
      ["mastered", "developing", "weak", "unknown"].map((l) => h("span", h(`i.dot.${l}`), `${l} (${counts[l]})`)),
      h("span", h("i", { style: "border-right:2px dashed var(--ink-3);width:2px;height:10px;border-radius:0" }), "before forgetting")),
    state.overview.topics.map((topic) => h("div", { style: "margin-top:10px" },
      h("div.tiny", { style: "text-transform:uppercase;letter-spacing:.08em;margin-bottom:2px" }, topic.title),
      concepts.filter((c) => c.topic_id === topic.id).map((c) => h("div.concept-row",
        h("div", { title: c.blocked_by ? `Rests on “${byId[c.blocked_by].name}”, which is not secure` : "" }, c.name,
          c.blocked_by ? h("span.tiny", { style: "color:var(--weak)" }, ` ← ${byId[c.blocked_by].name}`) : null),
        h("div.track", h("i", { style: `width:${c.mastery * 100}%;background:var(--${c.level})` }),
          c.stored - c.mastery > 0.02 ? h("i.ghost", { style: `width:${c.stored * 100}%` }) : null),
        h("div.num", { style: "text-align:right" }, c.n_obs ? pct(c.mastery) : "—"),
        h("div.tiny", c.n_obs ? `${c.n_obs} obs` + (c.review_in_days !== null && c.level === "mastered" ? ` · review in ${Math.max(0, Math.round(c.review_in_days))} d` : "") : "not assessed"))))));

  const recent = [...data.evidence].slice(0, 14).reverse().map((e) => e.p_after);
  const timeline = h("div.card", h("h2", "Why the numbers are what they are"),
    data.evidence.length > 1 ? h("div", { style: "margin:4px 0 10px" },
      areaChart(recent, { width: 320, height: 64, label: "Mastery estimate after each recent update" }),
      h("div.tiny", "the estimate after each of the last updates, oldest to newest")) : null,
    h("p.muted.small", "Every update to the model, newest first: what happened, and how far it moved the estimate."),
    data.evidence.length ? h("div.timeline", data.evidence.slice(0, 14).map((e) => {
      const up = e.p_after >= e.p_before;
      const note = e.detail.misconception || e.detail.note || (e.detail.from ? `because of “${byId[e.detail.from]?.name || e.detail.from}”` : "");
      return h("div.ev",
        h("span.tiny", ago(e.ts)),
        h("span", h("strong", byId[e.concept_id]?.name || e.concept_id), h("span.muted", ` · ${sourceLabel[e.source] || e.source}`),
          e.source !== "inferred" ? h("span.muted", e.correct >= 0.99 ? " · correct" : e.correct > 0 ? " · partly" : " · incorrect") : null,
          note ? h("div.tiny", note) : null),
        h("span.num", { style: `color:${up ? "var(--mastered)" : "var(--weak)"};text-align:right` }, `${pct(e.p_before)} → ${pct(e.p_after)}`));
    })) : h("p.muted", "No evidence yet. Take the diagnostic in Practice."));

  // ---- schedule ----
  const scheduleBody = h("div", h("p.muted", "Set your exam date and daily time, then build a plan."));
  const days = h("input.field", { type: "number", value: 10, min: 2, max: 60, style: "width:72px" });
  const minutes = h("input.field", { type: "number", value: 45, min: 15, max: 240, step: 5, style: "width:72px" });
  let lastPlan = null;
  function download(name, text, type) {
    const link = h("a", { href: URL.createObjectURL(new Blob([text], { type })), download: name });
    document.body.append(link); link.click(); link.remove();
  }
  /** The plan as CSV: one row per task, with its day, kind, minutes and reason, so it can be shared or opened in a sheet. */
  function exportSchedule() {
    if (!lastPlan) return;
    const quote = (v) => `"${String(v ?? "").replace(/"/g, '""')}"`;
    const rows = [["day", "date", "kind", "concept", "minutes", "why"]];
    for (const day of lastPlan.days) for (const item of day.items)
      rows.push([day.day, day.date, item.kind, item.name, item.minutes, item.why]);
    rows.push([], ["exam_date", lastPlan.exam_date], ["minutes_per_day", lastPlan.minutes_per_day]);
    if (lastPlan.unscheduled.length) {
      rows.push([], ["did not fit before the exam"]);
      for (const item of lastPlan.unscheduled) rows.push(["-", "-", item.kind, item.name, "", item.why]);
    }
    download(`maris-study-plan-${new Date().toISOString().slice(0, 10)}.csv`, rows.map((r) => r.map(quote).join(",")).join("\r\n"), "text/csv");
  }

  async function buildSchedule() {
    scheduleBody.replaceChildren(h("p.muted", "Planning…"));
    const plan = await api(studentPath(`/schedule?days=${days.value}&minutes=${minutes.value}`));
    lastPlan = plan;
    const slipping = plan.without_review.filter((c) => c.today - c.on_exam_day > 0.05).sort((a, b) => (b.today - b.on_exam_day) - (a.today - a.on_exam_day)).slice(0, 4);
    fill(scheduleBody,
      slipping.length ? h("div.note", { style: "margin-bottom:10px" }, "Without review, the forgetting curve predicts by exam day: ",
        slipping.map((c, i) => h("span", i ? "; " : "", h("strong", c.name), ` ${pct(c.today)} → ${pct(c.on_exam_day)}`)), ".") : null,
      plan.days.map((day) => h("div.day",
        h("div", h("strong", `Day ${day.day}`), h("div.tiny", day.date), h("div.tiny", `${day.minutes} min`)),
        h("div", day.items.map((item) => h("div", { style: "margin-bottom:6px" },
          h("div.task", h(`span.k.${item.kind}`, item.kind), h("strong", item.name), h("span.tiny", `${item.minutes} min · ${item.why}`)),
          item.links.length ? h("div", { style: "margin-left:4px" }, item.links.map((c) => sourceRow(c))) : null))))),
      plan.unscheduled.length ? h("div.note", { style: "margin-top:10px" }, `Did not fit before the exam: ${plan.unscheduled.map((u) => `${u.name} (${u.kind})`).join(", ")}. Add days or minutes.`) : null);
  }
  const scheduleCard = h("div.card", h("div.section-title", h("h2", "Study schedule"),
    h("span", { style: "margin-left:auto;display:flex;gap:8px;align-items:center" }, h("span.small.muted", "Exam in"), days, h("span.small.muted", "days,"), minutes, h("span.small.muted", "min/day"),
      h("button.btn.sm", { onclick: exportSchedule, title: "Download the plan as a CSV file you can share" }, icon("upload"), "Export"),
      h("button.btn.sm.primary", { onclick: buildSchedule }, "Build plan"))), scheduleBody);

  // ---- flashcards ----
  // The cards and the concept chosen are kept in localStorage: leaving Progress for another
  // section and coming back rebuilds this view, and the cards must still be there.
  const CARDS_KEY = `maris.cards.${state.course.id}.${state.student.id}`;
  const savedCards = () => { try { return JSON.parse(localStorage.getItem(CARDS_KEY) || "null"); } catch { return null; } };
  let cardsChoice = savedCards()?.concept_id || "";
  const cardsBody = h("div");
  const pickerConcepts = state.overview.concepts;
  const cardPicker = h("div.pick", [
    h(`button${cardsChoice ? "" : ".on"}`, { onclick: () => { cardsChoice = ""; markChoice(); } }, "My weakest concepts"),
    ...pickerConcepts.map((c) => {
      const button = h(`button${cardsChoice === c.id ? ".on" : ""}`, { onclick: () => { cardsChoice = c.id; markChoice(); } }, c.name);
      button.dataset.concept = c.id;
      return button;
    }),
  ]);
  function markChoice() {
    cardPicker.querySelectorAll("button").forEach((b) => b.classList.toggle("on", (b.dataset.concept || "") === cardsChoice));
  }
  function showCards(cards) {
    if (!cards || !cards.length) return cardsBody.replaceChildren(h("p.muted", "No cards yet: make them from your material."));
    // The cards run in a marquee: it drifts, pauses under the pointer, and each card flips in 3D.
    let shift = 0, paused = false;
    const strip = h("div.cards.marquee");
    const steady = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
    const draw = () => {
      if (!strip.isConnected) return;
      if (!paused && strip.scrollWidth > 0) {
        shift = (shift + 0.35) % (strip.scrollWidth / 2);
        strip.style.transform = `translateX(${-shift}px)`;
      }
      requestAnimationFrame(draw);
    };
    const step = (dir) => { shift = Math.max(0, shift + dir * 240); strip.style.transform = `translateX(${-shift}px)`; };
    const card = (card) => {
      let flipped = false;
      const face = h("div.f", { html: rich(card.front) });
      const foot = h("div.tiny", card.concept);
      const el = h("button.flash", { onclick: () => {
        flipped = !flipped;
        el.classList.toggle("flipped", flipped);
        el.style.transform = flipped ? "rotateY(180deg)" : "";
        face.innerHTML = rich(flipped ? card.back : card.front);
        foot.replaceChildren(flipped && card.citations[0] ? `${card.citations[0].source_title} · ${card.citations[0].place}` : card.concept);
      } }, h("div.tiny", { style: "text-transform:uppercase;letter-spacing:.08em" }, "flashcard"), face, h("span", { style: "flex:1" }), foot);
      return el;
    };
    // Every card twice: the strip can scroll a full lap and still read as endless.
    strip.replaceChildren(...[...cards, ...cards].map(card));
    cardsBody.replaceChildren(
      h("div.marquee-wrap", { onpointerenter: () => { paused = true; }, onpointerleave: () => { paused = false; } },
        h("button.btn.sm.marquee-prev", { "aria-label": "Earlier cards", onclick: () => step(-1) }, "‹"),
        strip,
        h("button.btn.sm.marquee-next", { "aria-label": "More cards", onclick: () => step(1) }, "›")),
      h("div", { style: "margin-top:10px" }, audioButton(() => cards.map((c) => `${c.front}. ${c.back}`).join(". "), undefined, "Play as audio brief", "sm")));
    if (!steady) requestAnimationFrame(draw);
  }
  async function loadCards() {
    cardsBody.replaceChildren(h("p.muted", "Writing cards from your material…"));
    try {
      const cards = await api(studentPath(`/flashcards${cardsChoice ? `?concept_id=${encodeURIComponent(cardsChoice)}` : ""}`));
      localStorage.setItem(CARDS_KEY, JSON.stringify({ concept_id: cardsChoice, at: Date.now(), cards }));
      showCards(cards);
    } catch (error) {
      cardsBody.replaceChildren(h("p.muted", `Could not write cards: ${error.message}`));
    }
  }
  showCards(savedCards()?.cards);
  const cardsCard = h("div.card", h("div.section-title", h("h2", "Revision cards"),
    h("button.btn.sm.primary", { style: "margin-left:auto", onclick: loadCards }, savedCards()?.cards ? "Make new cards" : "Make cards")),
    h("p.muted.small", { style: "margin:0 0 6px" }, "Cards are written from the sources, each with its citation. Pick a concept, or leave it on your weakest ones."),
    cardPicker, cardsBody);

  return h("div",
    h("div.head", h("div", h("h1", `${state.student.name}'s progress`), h("p", "A Bayesian knowledge-tracing model with forgetting and prerequisite structure. It updates after every quiz answer and every conversation."))),
    h("div.grid.cols-4",
      statTile((n) => `${Math.round(n)}/${concepts.length}`, assessed.length, "concepts assessed"),
      statTile((n) => `${Math.round(n)}%`, assessed.length ? assessed.reduce((a, c) => a + c.mastery, 0) / assessed.length * 100 : null, "mean mastery (assessed)", "—"),
      statTile((n) => Math.round(n).toLocaleString(), data.attempts.n, "questions answered"),
      statTile((n) => Math.round(n).toLocaleString(), repeats, "repeated questions", null, "the selector never re-serves an item")),
    h("section", h("div.grid.cols-2", mastery, timeline)),
    h("section", scheduleCard),
    h("section", cardsCard));
}
