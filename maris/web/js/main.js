// App shell: loads the course, keeps the student picker, routes #/section to a view.
import { api, coursePath, h, icon, state, toast } from "./core.js";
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
  document.getElementById("nav").replaceChildren(...sections.map((s) =>
    h(`a${s.id === active ? ".on" : ""}`, { href: `#/${s.id}` }, icon(s.icon), s.label)));
}

function loadStudents() {
  return api(coursePath("/students")).then((students) => {
    state.students = students;
    const saved = localStorage.getItem(`maris.student.${state.course.id}`);
    state.student = state.students.find((s) => s.id === saved) || null;
    renderWho();
  });
}

/** The entry page, shown before the app: sign in by name, or continue as a student already here. */
function loginView() {
  const name = h("input.field", { placeholder: "Your name", "aria-label": "Your name", autocomplete: "off" });
  const error = h("p.tiny.entry-error");
  const enter = async (who) => {
    try {
      const reply = await api(coursePath("/login"), { name: who });
      state.student = reply.student;
      localStorage.setItem(`maris.student.${state.course.id}`, state.student.id);
      sessionStorage.setItem("maris.signed-in", "1");
      document.body.classList.remove("entry");
      app.hidden = false;
      entry.remove();
      if (!state.students.some((s) => s.id === reply.student.id)) state.students.push(reply.student);
      renderWho();
      if (reply.created) location.hash = "#/practice";   // a new student starts with the diagnostic
      await route();
    } catch (e) {
      error.textContent = e.message;
    }
  };
  name.addEventListener("keydown", (e) => { if (e.key === "Enter") enter(name.value.trim()); });
  const entry = h("div.entry",
    h("div.entry-card",
      h("div.brand", h("span.mark", "M"), h("span.word", "Maris")),
      h("h1", "Sign in to study"),
      h("p.muted", "Your name keeps your progress: mastery, answers and lessons are stored per student. A new name starts a new student."),
      h("div.entry-row", name, h("button.btn.primary", { onclick: () => enter(name.value.trim()) }, "Enter", icon("arrow"))),
      state.students.length ? h("div.entry-others",
        h("p.tiny", "Or continue as"),
        h("div.entry-chips", state.students.slice(0, 8).map((s) => h("button.btn.sm", { onclick: () => enter(s.name) }, s.name)))) : null,
      error));
  return entry;
}

async function boot() {
  const courses = await api("/courses");
  if (!courses.length) {
    document.getElementById("view").replaceChildren(h("div.empty",
      h("h1", "No course yet"),
      h("p", "Build the sample course first: "), h("p.mono", "maris fetch mechanics && maris ingest mechanics && maris bank mechanics")));
    return;
  }
  state.course = courses[0];
  document.title = `Maris · ${state.course.title}`;
  await refreshOverview();
  await loadStudents();
  window.addEventListener("hashchange", () => route());
  const app = document.getElementById("app");
  // Signed in for this browser tab already? Then go straight in.
  if (state.student && sessionStorage.getItem("maris.signed-in") === "1") return route();
  app.hidden = true;
  document.body.classList.add("entry");
  document.body.append(loginView());
}

function renderWho() {
  const select = h("select", { "aria-label": "Student", onchange: (event) => {
    state.student = state.students.find((s) => s.id === event.target.value);
    localStorage.setItem(`maris.student.${state.course.id}`, state.student.id);
    route();
  } }, state.students.map((s) => h("option", { value: s.id, selected: s.id === state.student.id }, s.name)));
  const add = h("button.btn.sm", { onclick: async () => {
    const name = prompt("Name of the new student");
    if (!name) return;
    const student = await api(coursePath("/students"), { name });
    state.students.push(student);
    state.student = student;
    localStorage.setItem(`maris.student.${state.course.id}`, student.id);
    renderWho();
    location.hash = "#/practice";
    route();
  } }, "New student");
  document.getElementById("who").replaceChildren(h("label", "Studying as"), select, h("div.row", add));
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
      return route(true);
    }
    view.replaceChildren(h("div.empty", h("h2", "Something went wrong"), h("p", String(error.message || error))));
  }
}

boot().catch((error) => toast(`Could not start: ${error.message}`));
