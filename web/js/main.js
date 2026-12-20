// App shell: loads the course, keeps the student picker, routes #/section to a view.
import { api, calmMotion, coursePath, h, icon, kineticHeading, state, toast } from "./core.js";
import { closeViewer } from "./viewer.js";
import { libraryView } from "./views/library.js";
import { mapView } from "./views/map.js";
import { tutorView } from "./views/tutor.js";
import { lessonsView } from "./views/lessons.js";
import { practiceView } from "./views/practice.js";
import { progressView } from "./views/progress.js";
import { evidenceView } from "./views/evidence.js";

const sections = [
  { id: "tutor", label: "Tutor", icon: "chat", view: tutorView },
  { id: "lessons", label: "Lessons", icon: "video", view: lessonsView },
  { id: "practice", label: "Practice", icon: "quiz", view: practiceView },
  { id: "progress", label: "Progress", icon: "chart", view: progressView },
  { id: "map", label: "Course map", icon: "map", view: mapView },
  { id: "library", label: "Library", icon: "library", view: libraryView },
  { id: "evidence", label: "Evidence", icon: "proof", view: evidenceView },
];

function renderNav(active) {
  const nav = document.getElementById("nav");
  const links = sections.map((s) =>
    h(`a${s.id === active ? ".on" : ""}`, { href: `#/${s.id}`, title: s.label, "data-id": s.id, onpointerenter: () => {
      // Hovering moves the pill to that tab too, and it glides back on leave.
      const pill = document.getElementById("nav-sliding-pill");
      if (!pill) return;
      pill.style.transform = `translateY(${links.find((a) => a.dataset.id === s.id).offsetTop}px)`;
    } }, icon(s.icon), h("span", s.label)));
  nav.replaceChildren(...links);
  // One pill glides between the tabs instead of each tab lighting up on its own. The active
  // tab keeps the dark pill; hovering another tab shows a lighter one under it.
  const pill = h("span.nav-pill.on", { id: "nav-sliding-pill", "aria-hidden": "true" });
  nav.prepend(pill);
  const moveTo = (id) => {
    const link = links.find((a) => a.dataset.id === id);
    if (!link || !link.offsetHeight) { pill.style.opacity = 0; return; }
    pill.style.opacity = 1;
    pill.style.transform = `translateY(${link.offsetTop}px)`;
    pill.style.height = `${link.offsetHeight}px`;
  };
  const place = () => moveTo(active);
  for (const link of links) {
    link.addEventListener("pointerenter", () => { pill.classList.remove("on"); moveTo(link.dataset.id); });
  }
  nav.addEventListener("pointerleave", () => { pill.classList.add("on"); place(); });
  requestAnimationFrame(place);
  window.addEventListener("resize", place, { once: true });
}

/** The rail can be full, icons-only, or closed (remembered). Closed leaves a small button to bring it back. */
function setupRail() {
  const app = document.getElementById("app");
  const rail = app.querySelector(".rail");
  const mode = localStorage.getItem("maris.rail") || "full";
  const apply = (next) => {
    app.classList.toggle("rail-thin", next === "thin");
    app.classList.toggle("rail-closed", next === "closed");
    localStorage.setItem("maris.rail", next);
    toggle.title = next === "full" ? "Fold the menu" : next === "thin" ? "Close the menu" : "Open the menu";
    toggle.setAttribute("aria-expanded", String(next !== "closed"));
  };
  // One button walks full -> icons -> closed; the edge button brings it back.
  const toggle = h("button.rail-toggle", { title: "Fold the menu", "aria-label": "Fold or close the menu", onclick: () => {
    const now = app.classList.contains("rail-closed") ? "closed" : app.classList.contains("rail-thin") ? "thin" : "full";
    apply(now === "full" ? "thin" : now === "thin" ? "closed" : "full");
  } }, icon("close"));
  rail.querySelector(".brand").append(toggle);
  const edge = h("button.rail-edge", { title: "Open the menu", "aria-label": "Open the menu", onclick: () => apply("full") }, icon("library"));
  app.prepend(edge);
  apply(mode);
}

/** The letter portal: the "M" fills the screen, holds a breath, and dissolves into the app. */
function portal(replay = false) {
  if (calmMotion()) return;
  // Once at start-up, and once at sign-in (a login sets a flag this function reads and clears).
  const fresh = localStorage.getItem("maris.portal-again") === "1";
  if (fresh) localStorage.removeItem("maris.portal-again");
  if (!replay && !fresh && sessionStorage.getItem("maris.portal-seen") === "1") return;
  sessionStorage.setItem("maris.portal-seen", "1");
  const mark = h("div.portal-mark", "M");
  const veil = h("div.portal", { "aria-hidden": "true" }, mark);
  document.body.append(veil);
  // The veil's own fade-out ends it (the mark ends earlier); a click skips it, a timer is the floor.
  veil.addEventListener("animationend", (event) => { if (event.target === veil) veil.remove(); });
  veil.addEventListener("click", () => veil.remove());
  setTimeout(() => veil.remove(), 1600);
}

/** Light or dark: the choice is remembered, and defaults to what the system prefers. */
function setupTheme() {
  const root = document.documentElement;
  const saved = localStorage.getItem("maris.theme");
  const dark = saved ? saved === "dark" : window.matchMedia("(prefers-color-scheme: dark)").matches;
  const apply = (theme) => {
    root.dataset.theme = theme;
    localStorage.setItem("maris.theme", theme);
    for (const b of document.querySelectorAll(".theme-toggle button")) b.classList.toggle("on", b.dataset.theme === theme);
  };
  apply(dark ? "dark" : "light");
  const toggle = h("div.theme-toggle", { role: "group", "aria-label": "Colour theme" },
    h("button", { "data-theme": "light", title: "Light", "aria-label": "Light theme", onclick: () => apply("light") }, "☀"),
    h("button", { "data-theme": "dark", title: "Dark", "aria-label": "Dark theme", onclick: () => apply("dark") }, "☾"));
  const row = document.querySelector(".who .row");
  if (row) row.append(toggle);
  for (const b of toggle.querySelectorAll("button")) b.classList.toggle("on", b.dataset.theme === root.dataset.theme);
  state.themeToggle = toggle;
}

function loadStudents() {
  return api(coursePath("/students")).then((students) => {
    state.students = students;
    const saved = localStorage.getItem(`maris.student.${state.course.id}`);
    state.student = state.students.find((s) => s.id === saved) || null;
    renderWho();
  });
}

// What floats in depth behind the sign-in page: one card per concept of the course, drawn
// from the course itself (name, topic, how many sources hold it) so the entrance shows what
// Maris actually has. The colours say where a card comes from: textbook, lecture, slides.
const FLOAT_SOURCES = [
  { k: "var(--cite)", tag: "textbook" },
  { k: "var(--mastered)", tag: "lecture" },
  { k: "var(--indigo)", tag: "slides" },
];
// Used while the course is still empty (nothing ingested yet), so the page keeps its character.
const FLOAT_SAMPLE = [
  ["Newton's second law", "Newton's laws"], ["Work and kinetic energy", "Work and energy"],
  ["Static friction", "Applications of Newton's laws"], ["Kinetic energy", "Work and energy"],
  ["Free-body diagram", "Applications of Newton's laws"], ["The board, read", "Kinematics"],
  ["Displacement", "Kinematics"], ["Vectors", "Kinematics"],
  ["Conservation of energy", "Work and energy"], ["Power", "Work and energy"],
];
// Positions and depths around the left two thirds of the screen, away from the sign-in panel.
const FLOAT_PLACES = [
  ["3%", "7%", "-8deg", 1.4, 0.55], ["24%", "60%", "6deg", 1.8, 0.6],
  ["42%", "8%", "4deg", 1.0, 0.4], ["50%", "68%", "-5deg", 1.5, 0.45],
  ["14%", "33%", "3deg", 0.8, 0.28], ["66%", "10%", "8deg", 1.1, 0.32],
  ["72%", "62%", "-6deg", 1.3, 0.38], ["58%", "38%", "-3deg", 0.7, 0.2],
  ["6%", "76%", "5deg", 1.6, 0.45], ["34%", "86%", "-4deg", 0.9, 0.3],
];

function floatSpecs(overview) {
  const concepts = (overview && overview.concepts) || [];
  const topics = Object.fromEntries(((overview && overview.topics) || []).map((t) => [t.id, t.title]));
  const items = concepts.length
    ? concepts.slice(0, 10).map((c, i) => {
        const held = c.units || 0;
        return [`${c.name}`, topics[c.topic_id] || "the course", held ? `${held} source${held === 1 ? "" : "s"}` : "to be read", i];
      })
    : FLOAT_SAMPLE.map(([name, topic], i) => [name, topic, "sample", i]);
  return items.map(([title, topic, meta, i]) => {
    const [x, y, r, d, o] = FLOAT_PLACES[i % FLOAT_PLACES.length];
    const source = FLOAT_SOURCES[i % FLOAT_SOURCES.length];
    return { x, y, r, d, o, k: source.k, tag: `${source.tag} · ${topic}`, title, meta, cite: String(i + 1), w: `${128 + Math.round(d * 40)}px` };
  });
}

function floatCard(c) {
  return h("div.float", { "aria-hidden": "true", style: `--x:${c.x};--y:${c.y};--r:${c.r};--w:${c.w};--depth:${c.d};--o:${c.o};--k:${c.k};--dur:${9 + c.d * 3}s;--delay:${-c.d * 4}s` },
    h("div.float-card",
      h("span.fc-tag", h("i.fc-dot"), c.tag),
      h("div.fc-title", c.title),
      h("div.fc-line.w1"), h("div.fc-line.w2"), h("div.fc-line.w3"),
      h("div.fc-foot", h("span.fc-mini", c.meta), h("span.fc-cite", c.cite))));
}

/** The entry page, shown before the app: sign in by name and password, or continue as a student already here. */
function loginView() {
  const name = h("input.field", { placeholder: "Your name", "aria-label": "Your name", autocomplete: "username" });
  const password = h("input.field", { type: "password", placeholder: "Password", "aria-label": "Password", autocomplete: "current-password" });
  const hint = h("p.tiny.entry-hint", "First time? Enter a name and a password of at least 4 characters: the account is made for you.");
  const error = h("p.tiny.entry-error", { role: "alert" });
  // With no course yet, signing in opens a default one ("My course"): the student names it
  // later from the Course picker in the sidebar, never on this page.
  const courseFor = async () => {
    if (state.courses.length) return state.course;
    const made = await api("/courses", { title: "My course" });
    state.courses.push(made);
    state.course = made;
    localStorage.setItem("maris.course", made.id);
    return made;
  };
  const enter = async (who) => {
    try {
      await courseFor();
      const reply = await api(coursePath("/login"), { name: who, password: password.value });
      state.student = reply.student;
      localStorage.setItem(`maris.student.${state.course.id}`, state.student.id);
      sessionStorage.setItem("maris.signed-in", "1");
      document.body.classList.remove("entry");
      document.documentElement.dataset.theme = localStorage.getItem("maris.theme") || "light";
      app.hidden = false;
      entry.remove();
      if (!state.students.some((s) => s.id === reply.student.id)) state.students.push(reply.student);
      renderWho();
      if (reply.created) location.hash = "#/practice";   // a new student starts with the diagnostic
      localStorage.setItem("maris.portal-again", "1");
      portal();                                        // the letter portal greets a signed-in student
      await route();
    } catch (e) {
      error.textContent = e.message;
      password.focus();
    }
  };
  const submit = () => enter(name.value.trim());
  for (const field of [name, password]) field.addEventListener("keydown", (e) => { if (e.key === "Enter") submit(); });

  const card = h("div.entry-card",
    h("h1", "Sign in"),
    h("p.muted", "Your progress (mastery, answers, lessons) is kept per student. A new name starts a new student."),
    h("div.entry-row", name),
    h("div.entry-row", password, h("button.btn.primary", { onclick: submit }, "Enter", icon("arrow"))),
    hint,
    state.students.length ? h("div.entry-others",
      h("p.tiny", "Or continue as"),
      h("div.entry-chips", state.students.slice(0, 8).map((s) => {
        const chip = h("button.chip-student", { onclick: () => {
          name.value = s.name;
          document.querySelectorAll(".chip-student").forEach((c) => c.classList.toggle("on", c === chip));
          password.focus();
        } }, h("span.avatar", s.name.trim().charAt(0).toUpperCase()), h("span", s.name));
        return chip;
      }))) : null,
    error);

  const entry = h("div.entry",
    liquidCanvas(),
    h("div.entry-stage", floatSpecs(state.overview).map(floatCard)),
    h("section.entry-hero",
      h("div.brand", h("span.mark", "M"), h("span.word", "Maris")),
      kineticHeading(h("h1", "Every answer, back to its source.")),
      h("p", "A study companion that can only say what your course says, and shows you exactly where: the page, the slide, the second of the lecture."),
      h("div.entry-facts",
        h("span.fact", h("i"), "textbook p. 216"),
        h("span.fact.indigo", h("i"), "slide 13"),
        h("span.fact.green", h("i"), "lecture 2:13"))),
    h("div.entry-panel", card));

  // The field of cards tilts with the pointer, a little more for the nearer ones, and the
  // glass panel catches the light where the pointer is.
  if (!window.matchMedia("(prefers-reduced-motion: reduce)").matches) {
    const stage = entry.querySelector(".entry-stage");
    entry.addEventListener("pointermove", (e) => {
      const box = entry.getBoundingClientRect();
      const px = (e.clientX - box.left) / box.width - 0.5;
      const py = (e.clientY - box.top) / box.height - 0.5;
      stage.style.setProperty("--px", px * 2);
      stage.style.setProperty("--py", py * 2);
      const glass = card.getBoundingClientRect();
      card.style.setProperty("--mx", `${e.clientX - glass.left}px`);
      card.style.setProperty("--my", `${e.clientY - glass.top}px`);
    });
    entry.addEventListener("pointerleave", () => {
      stage.style.setProperty("--px", 0);
      stage.style.setProperty("--py", 0);
    });
  }
  queueMicrotask(() => name.focus());
  return entry;
}

/** The slow liquid behind the sign-in page: soft blobs in the course's own colours, drawn on a
 *  canvas and drifting. It reacts to the pointer as a current, and stays still for reduced motion.
 *  Cheap on purpose: a few blobs at half resolution, so it never competes with the app. */
function liquidCanvas() {
  const canvas = h("canvas.entry-liquid", { "aria-hidden": "true" });
  if (window.matchMedia("(prefers-reduced-motion: reduce)").matches) return canvas;
  const ctx = canvas.getContext("2d");
  const blobs = [
    { x: 0.18, y: 0.3, r: 0.32, k: "#8c6f4a", vx: 0.00004, vy: 0.00003 },
    { x: 0.7, y: 0.75, r: 0.36, k: "#3c4a8f", vx: -0.00003, vy: 0.00004 },
    { x: 0.45, y: 0.55, r: 0.26, k: "#3aa37c", vx: 0.00005, vy: -0.00002 },
    { x: 0.85, y: 0.2, r: 0.22, k: "#c98a6a", vx: -0.00004, vy: -0.00003 },
  ];
  const pointer = { x: 0.5, y: 0.5, on: false };
  canvas.addEventListener("pointermove", (e) => {
    const box = canvas.getBoundingClientRect();
    pointer.x = (e.clientX - box.left) / box.width;
    pointer.y = (e.clientY - box.top) / box.height;
    pointer.on = true;
  });
  let frame = 0, t = 0, w = 0, hgt = 0;
  const size = () => {
    const box = canvas.getBoundingClientRect();
    w = Math.max(1, Math.round(box.width / 2));
    hgt = Math.max(1, Math.round(box.height / 2));
    canvas.width = w;
    canvas.height = hgt;
  };
  const draw = () => {
    if (!canvas.isConnected) return cancelAnimationFrame(frame);     // the entry page is gone
    if (canvas.width !== Math.round(canvas.clientWidth / 2) || canvas.height !== Math.round(canvas.clientHeight / 2)) size();
    t += 16;
    ctx.clearRect(0, 0, w, hgt);
    ctx.globalCompositeOperation = "lighter";
    for (const b of blobs) {
      b.x += b.vx + Math.sin(t * 0.0004 + b.r * 10) * 0.0002;
      b.y += b.vy + Math.cos(t * 0.0003 + b.r * 7) * 0.0002;
      if (b.x < -0.1 || b.x > 1.1) b.vx *= -1;
      if (b.y < -0.1 || b.y > 1.1) b.vy *= -1;
      let x = b.x, y = b.y;
      if (pointer.on) {                                // the pointer pulls the liquid a little
        x += (pointer.x - b.x) * 0.035;
        y += (pointer.y - b.y) * 0.035;
      }
      const radius = b.r * Math.max(w, hgt) * (1 + 0.06 * Math.sin(t * 0.0007 + b.r * 20));
      const gradient = ctx.createRadialGradient(x * w, y * hgt, 0, x * w, y * hgt, radius);
      gradient.addColorStop(0, b.k + "55");
      gradient.addColorStop(0.6, b.k + "1a");
      gradient.addColorStop(1, b.k + "00");
      ctx.fillStyle = gradient;
      ctx.beginPath();
      ctx.arc(x * w, y * hgt, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    frame = requestAnimationFrame(draw);
  };
  size();
  frame = requestAnimationFrame(draw);
  return canvas;
}

async function boot() {
  const courses = await api("/courses");
  if (!courses.length) {
    // No course yet is a normal first state, not an error: the sign-in page still shows, and it
    // names a course when there is none. Making one reloads into the app.
    state.courses = courses;
    state.course = { id: "", title: "Maris" };
    setupTheme();
    window.addEventListener("hashchange", () => route());
    const app = document.getElementById("app");
    app.hidden = true;
    document.body.classList.add("entry");
    document.documentElement.dataset.theme = "light";   // the entry page has its own dark stage
    document.body.append(loginView());
    return;
  }
  state.courses = courses;
  // The course picked last time (or the first one) is the course this session studies.
  const remembered = localStorage.getItem("maris.course");
  state.course = courses.find((c) => c.id === remembered) || courses[0];
  localStorage.setItem("maris.course", state.course.id);
  document.title = `Maris · ${state.course.title}`;
  setupRail();
  setupTheme();
  await loadStudents();
  // The overview fills the floating cards of the entry page with the course's own concepts,
  // so it is loaded before the page is built. If it fails, the entry still shows (with the sample).
  try { await refreshOverview(); } catch { /* the app reports the failure once signed in */ }
  window.addEventListener("hashchange", () => route());
  portal();
  // The reading surface gets three slow orbs behind the content.
  document.getElementById("view").prepend(h("div.orbs", { "aria-hidden": "true" },
    h("span.orb.a"), h("span.orb.b"), h("span.orb.c")));
  const app = document.getElementById("app");
  // Signed in for this browser tab already? Then go straight in.
  if (state.student && sessionStorage.getItem("maris.signed-in") === "1") return route();
  app.hidden = true;
  document.body.classList.add("entry");
  document.documentElement.dataset.theme = "light";   // the entry page has its own dark stage
  document.body.append(loginView());
}

function renderWho() {
  // The course switcher is kept even before signing in: a new subject can be named from here.
  const coursePicker = h("div.course-picker",
    h("label", "Course"),
    h("select", { "aria-label": "Course", onchange: (event) => {
      if (event.target.value === "__new") {
        const title = prompt("Name of the new course, e.g. BCV755B Environmental Studies");
        if (!title || !title.trim()) return;
        api("/courses", { title: title.trim() }).then((made) => {
          localStorage.setItem("maris.course", made.id);
          location.reload();
        }).catch((error) => toast(error.message));
        return;
      }
      localStorage.setItem("maris.course", event.target.value);
      location.reload();             // every view reads the course, so start clean
    } }, state.courses.map((c) => h("option", { value: c.id, selected: c.id === state.course.id }, c.title)),
      h("option", { value: "__new" }, "New course…")));
  if (!state.student) {                       // nobody signed in yet: only the course can be changed
    document.getElementById("who").replaceChildren(coursePicker);
    return;
  }
  const select = h("select", { "aria-label": "Student", onchange: (event) => {
    state.student = state.students.find((s) => s.id === event.target.value);
    localStorage.setItem(`maris.student.${state.course.id}`, state.student.id);
    route();
  } }, state.students.map((s) => h("option", { value: s.id, selected: s.id === state.student.id }, s.name)));
  const add = h("button.btn.sm", { onclick: async () => {
    const name = prompt("Name of the new student");
    if (!name) return;
    const password = prompt(`Password for ${name} (at least 4 characters)`);
    if (!password) return;
    try {
      const reply = await api(coursePath("/login"), { name, password });
      state.students.push(reply.student);
      state.student = reply.student;
      localStorage.setItem(`maris.student.${state.course.id}`, reply.student.id);
      renderWho();
      location.hash = "#/practice";
      route();
    } catch (error) {
      toast(error.message);
    }
  } }, "New student");
  const signOut = h("button.btn.sm", { onclick: () => {
    sessionStorage.removeItem("maris.signed-in");
    state.student = null;
    location.reload();          // back to the entry page
  } }, "Sign out");
  document.getElementById("who").replaceChildren(
    coursePicker, h("label", "Studying as"), select,
    h("div.row", add, signOut, state.themeToggle || null),
    // Only a signed-in student sees the opening again on demand.
    h("button.btn.sm.ghost.rail-replay", { title: "Play the opening again", onclick: () => portal(true) }, "↺ Replay portal"));
}

export async function refreshOverview() {
  state.overview = await api(coursePath("/overview"));
  return state.overview;
}

async function route(retried = false) {
  const id = (location.hash.replace(/^#\//, "").split("/")[0]) || "tutor";
  const section = sections.find((s) => s.id === id) || sections[0];
  renderNav(section.id);
  closeViewer();
  const view = document.getElementById("view");
  view.replaceChildren(h("div.empty", "Loading…"));
  try {
    const content = await section.view();
    view.replaceChildren(content);
    view.scrollTop = 0;
  } catch (error) {
    if (!retried && /unknown student/.test(String(error.message))) {
      // The remembered student was deleted elsewhere: pick up the current list and try once more.
      localStorage.removeItem(`maris.student.${state.course.id}`);
      await loadStudents();
      if (!state.student && state.students.length) {       // a view needs somebody: the first student here
        state.student = state.students[0];
        localStorage.setItem(`maris.student.${state.course.id}`, state.student.id);
        renderWho();
      }
      return route(true);
    }
    view.replaceChildren(h("div.empty", h("h2", "Something went wrong"), h("p", String(error.message || error))));
  }
}

boot().catch((error) => toast(`Could not start: ${error.message}`));
