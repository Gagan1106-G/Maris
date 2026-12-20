// Shared helpers: DOM construction, API calls, app state, and safe rendering of text with maths.

export const state = {
  course: null,        // {id, title}
  courses: [],         // every course on this computer, for the pickers
  overview: null,      // sources, topics, concepts, prereqs, stats
  students: [],
  student: null,       // {id, name}
  language: localStorage.getItem("maris.language") || "en",
  allowOutside: localStorage.getItem("maris.outside") === "1",
};

/** The languages the app speaks, one list for the tutor, read-aloud and voice input. */
export const LANGUAGES = [
  ["en", "English", "en-IN"],
  ["hi", "हिंदी", "hi-IN"],
  ["kn", "ಕನ್ನಡ", "kn-IN"],
  ["te", "తెలుగు", "te-IN"],
  ["ta", "தமிழ்", "ta-IN"],
];
export const speechLocale = (id) => (LANGUAGES.find(([code]) => code === id) || LANGUAGES[0])[2];

/** h("div.card", {onclick}, child, ...) -> element. Strings become text nodes; null is skipped. */
export function h(spec, attrs, ...children) {
  // The second argument is attributes only when it is a plain object; anything else is a child.
  if (attrs !== null && attrs !== undefined && (typeof attrs !== "object" || attrs instanceof Node || Array.isArray(attrs))) {
    children.unshift(attrs);
    attrs = null;
  }
  const [tag, ...classes] = spec.split(".");
  const svg = ["svg", "g", "path", "rect", "text", "line", "circle", "polyline", "tspan"].includes(tag);
  const el = svg ? document.createElementNS("http://www.w3.org/2000/svg", tag) : document.createElement(tag || "div");
  if (classes.length) el.setAttribute("class", classes.join(" "));
  for (const [key, value] of Object.entries(attrs || {})) {
    if (value === null || value === undefined || value === false) continue;
    if (key.startsWith("on")) el.addEventListener(key.slice(2), value);
    else if (key === "class") el.setAttribute("class", `${el.getAttribute("class") || ""} ${value}`.trim());
    else if (key === "html") el.innerHTML = value;
    else if (key in el && !svg && key !== "list") el[key] = value;
    else el.setAttribute(key, value === true ? "" : value);
  }
  for (const child of children.flat(Infinity)) {
    if (child === null || child === undefined || child === false) continue;
    el.append(child instanceof Node ? child : document.createTextNode(String(child)));
  }
  return el;
}

/** Replace an element's children, with the same rules as h(): arrays are flattened, null and false are skipped. */
export function fill(el, ...children) {
  el.replaceChildren(...children.flat(Infinity)
    .filter((child) => child !== null && child !== undefined && child !== false)
    .map((child) => (child instanceof Node ? child : document.createTextNode(String(child)))));
  return el;
}

export async function api(path, body, method) {
  const options = body === undefined ? { method: method || "GET" } : {
    method: method || "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  };
  const response = await fetch(`/api${path}`, options);
  if (!response.ok) {
    let detail = response.statusText;
    try { detail = (await response.json()).detail || detail; } catch { /* not JSON */ }
    throw new Error(detail);
  }
  return response.json();
}

export const coursePath = (rest = "") => `/courses/${state.course.id}${rest}`;
export const studentPath = (rest = "") => coursePath(`/students/${state.student.id}${rest}`);

/** POST and read a server-sent-events reply, calling onEvent for each `data:` object.
 *  Returns false when the body is not a readable stream, so the caller can fall back to api(). */
export async function streamApi(path, body, onEvent) {
  const response = await fetch(`/api${path}`, {
    method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body),
  });
  if (!response.ok || !response.body) return false;
  if (!(response.headers.get("content-type") || "").startsWith("text/event-stream")) return false;
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let buffer = "";
  try {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      // Events are separated by a blank line; keep the last, possibly incomplete, one.
      const events = buffer.split("\n\n");
      buffer = events.pop();
      for (const event of events) {
        const line = event.split("\n").find((l) => l.startsWith("data:"));
        if (!line) continue;
        try { onEvent(JSON.parse(line.slice(5).trim())); } catch { /* skip a malformed event */ }
      }
    }
  } finally {
    reader.releaseLock();
  }
  return true;
}

const escapeHtml = (text) => text.replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

function tex(source, display) {
  try {
    return window.katex.renderToString(source, { displayMode: display, throwOnError: false, strict: "ignore" });
  } catch {
    return `<code>${escapeHtml(source)}</code>`;
  }
}

/** Text with $inline$ / $$display$$ maths, **bold** and "### headings" -> safe HTML. */
export function rich(text) {
  if (!text) return "";
  // A model sometimes writes an unclosed $ (or leaves a formula bare): close an odd one at the
  // end of its line, and wrap bare subscripts/superscripts so H_2O does not read as markup.
  text = String(text).split("\n").map((line) => {     // an odd number of $ on a line means one is unclosed
    const marks = (line.match(/(?<!\\)\$/g) || []).length;
    return marks % 2 ? `${line.trimEnd()} $` : line;
  }).join("\n");
  text = text.replace(/(?<![\\$])\b([A-Za-z][A-Za-z0-9]*(?:_\{[^}]*\}|_[A-Za-z0-9]+|\^\{[^}]*\}|\^[A-Za-z0-9]+)+)\b/g, (m) => `$${m}$`);
  const parts = text.split(/(\$\$[\s\S]+?\$\$|\$[^$\n]+?\$)/g);
  return parts.map((part) => {
    if (part.startsWith("$$") && part.endsWith("$$") && part.length > 4) return tex(part.slice(2, -2).trim(), true);
    if (part.startsWith("$") && part.endsWith("$") && part.length > 2) return tex(part.slice(1, -1), false);
    return escapeHtml(part)
      .replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>")
      .replace(/^### (.+)$/gm, "<strong>$1</strong>")
      .replace(/\n{2,}/g, "<br><br>")
      .replace(/\n/g, "<br>");
  }).join("");
}

export const richEl = (spec, text) => h(spec, { html: rich(text) });

export const pct = (value) => `${Math.round(value * 100)}%`;
export const levelColor = { weak: "var(--weak)", developing: "var(--developing)", mastered: "var(--mastered)", unknown: "var(--unknown)" };
export const levelOf = (c) => c.level;

/** Fill colour for a mastery value, so the map and bars agree. */
export function masteryColor(concept) {
  return levelColor[concept.level] || levelColor.unknown;
}

const paths = {
  book: '<path d="M4 5a2 2 0 0 1 2-2h13v16H6a2 2 0 0 0-2 2z"/><path d="M19 19v2H6"/>',
  slides: '<rect x="3" y="4" width="18" height="12" rx="2"/><path d="M12 16v4M8 20h8"/>',
  video: '<rect x="3" y="5" width="13" height="14" rx="2"/><path d="m16 10 5-3v10l-5-3z"/>',
  map: '<circle cx="6" cy="6" r="2.5"/><circle cx="18" cy="8" r="2.5"/><circle cx="10" cy="18" r="2.5"/><path d="m8.3 7 7.3.7M7 8.3l2.2 7.4M16.5 10l-5 6.4"/>',
  chat: '<path d="M4 5h16v11H9l-5 4z"/>',
  quiz: '<path d="M9 11l2 2 4-4"/><rect x="4" y="4" width="16" height="16" rx="3"/>',
  chart: '<path d="M4 20V10M10 20V4M16 20v-7M22 20H2"/>',
  proof: '<path d="M12 3l7 3v6c0 4.5-3 7.6-7 9-4-1.4-7-4.5-7-9V6z"/><path d="m9 12 2 2 4-4"/>',
  library: '<path d="M4 4v16M9 4v16M14 5l5 14"/>',
  mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
  speaker: '<path d="M4 9v6h4l5 4V5L8 9z"/><path d="M16 9a4 4 0 0 1 0 6"/>',
  send: '<path d="M4 12 20 4l-6 16-3-7z"/>',
  close: '<path d="M6 6l12 12M18 6 6 18"/>',
  arrow: '<path d="M5 12h14M13 6l6 6-6 6"/>',
  upload: '<path d="M12 16V4M7 9l5-5 5 5M4 20h16"/>',
  eye: '<path d="M2 12s4-7 10-7 10 7 10 7-4 7-10 7S2 12 2 12z"/><circle cx="12" cy="12" r="3"/>',
};

export function icon(name, cls = "") {
  const el = document.createElementNS("http://www.w3.org/2000/svg", "svg");
  el.setAttribute("viewBox", "0 0 24 24");
  el.setAttribute("fill", "none");
  el.setAttribute("stroke", "currentColor");
  el.setAttribute("stroke-width", "1.7");
  el.setAttribute("stroke-linecap", "round");
  el.setAttribute("stroke-linejoin", "round");
  if (cls) el.setAttribute("class", cls);
  el.innerHTML = paths[name] || "";
  return el;
}

export const kindIcon = (sourceKind) => ({ textbook: "book", slides: "slides", video: "video" }[sourceKind] || "book");
export const modalityLabel = { text: "text layer", vision: "read by vision", speech: "speech to text" };

export function toast(message) {
  const el = h("div", { style: "position:fixed;left:50%;bottom:26px;transform:translateX(-50%);background:#1d1c1a;color:#f5f2ea;padding:10px 16px;border-radius:9px;z-index:50;max-width:70vw;box-shadow:0 8px 30px rgba(0,0,0,.25)" }, message);
  document.body.append(el);
  setTimeout(() => el.remove(), 4200);
}

/** Can this browser read `language` aloud with a voice of that language itself (not a fallback)? */
export function canSpeak(language) {
  if (!("speechSynthesis" in window)) return false;
  const wanted = speechLocale(language).split("-")[0].toLowerCase();
  return window.speechSynthesis.getVoices().some((v) => (v.lang || "").toLowerCase().startsWith(wanted));
}

/** The voice to speak a language with: one that says it is that language, else one that reads it
 *  (an Indian English voice still pronounces Hindi), else the browser's default. */
function voiceFor(language) {
  const voices = window.speechSynthesis.getVoices();
  const wanted = speechLocale(language).split("-")[0].toLowerCase();
  const exact = voices.find((v) => (v.lang || "").toLowerCase() === speechLocale(language).toLowerCase())
    || voices.find((v) => (v.lang || "").toLowerCase().startsWith(wanted));
  if (exact) return exact;
  return voices.find((v) => (v.lang || "").toLowerCase().startsWith("en-in"))
    || voices.find((v) => (v.lang || "").toLowerCase().startsWith("en"))
    || null;
}

/** Read text aloud with the browser's speech synthesis (the "audio brief"). Maths markup is dropped.
 *  Speaking again stops what is playing: every audio control toggles on and off. */
export function speak(text, language = "en") {
  if (!("speechSynthesis" in window)) return toast("This browser has no speech synthesis.");
  if (window.speechSynthesis.speaking || window.speechSynthesis.pending) return stopSpeaking();
  const name = LANGUAGES.find(([code]) => code === language)?.[1] || language;
  const voice = voiceFor(language);
  if (!canSpeak(language)) {
    // No voice of that language: say so, and read it with a voice that can at least read the
    // script (an Indian English voice pronounces Hindi words), rather than nothing at all.
    toast(`No ${name} voice is installed in this browser: reading it with ${voice ? `the closest voice (${voice.name})` : "a fallback"}. Install a ${name} voice in your system settings for the real one.`);
  }
  const plain = text.replace(/\$\$?[^$]*\$\$?/g, " (formula) ").replace(/[*#]/g, "");
  const utterance = new SpeechSynthesisUtterance(plain);
  if (voice) utterance.voice = voice;              // without one Chrome picks a voice that cannot read Hindi
  utterance.lang = voice ? voice.lang : speechLocale(language);
  utterance.rate = 1.0;
  utterance.onend = () => dispatchEvent(new CustomEvent("maris:speech", { detail: { speaking: false } }));
  utterance.onerror = utterance.onend;
  window.speechSynthesis.speak(utterance);
  dispatchEvent(new CustomEvent("maris:speech", { detail: { speaking: true } }));
}

export function stopSpeaking() {
  if ("speechSynthesis" in window) window.speechSynthesis.cancel();
  dispatchEvent(new CustomEvent("maris:speech", { detail: { speaking: false } }));
}

/** A speaker button whose label follows what the audio is doing, so it can be turned off. */
export function audioButton(getText, language = () => state.language, label = "Listen", extraClass = "ghost sm") {
  const button = h(`button.btn.${extraClass}`, { title: "Read this aloud; click again to stop" },
    icon("speaker"), h("span", label));
  const paint = (speaking) => {
    button.classList.toggle("playing", speaking);
    button.querySelector("span").textContent = speaking ? "Stop" : label;
  };
  button.addEventListener("click", () => speak(getText(), language()));
  window.addEventListener("maris:speech", (event) => paint(event.detail.speaking));
  // A waveform beside the label, alive while this button is the one speaking.
  waveform(button, () => button.classList.contains("playing"));
  return button;
}

// ---- motion & micro-effects ---------------------------------------------------------------
// Everything here checks prefers-reduced-motion once at load: when the system asks for less
// motion, each helper does the plain thing (final text, final number, no tilt) and returns.

export const calmMotion = () => window.matchMedia("(prefers-reduced-motion: reduce)").matches;

/** Specular sheen: a glass surface catches the light where the pointer is (--mx / --my). */
export function sheen(el) {
  if (calmMotion()) return el;
  el.classList.add("sheen");
  el.addEventListener("pointermove", (e) => {
    const box = el.getBoundingClientRect();
    el.style.setProperty("--mx", `${e.clientX - box.left}px`);
    el.style.setProperty("--my", `${e.clientY - box.top}px`);
  });
  return el;
}

/** Count a number up to its value (used for the KPI tiles). `format` draws it. */
export function countUp(el, value, format = (v) => Math.round(v).toLocaleString(), ms = 900) {
  if (calmMotion() || !value) { el.textContent = format(value); return; }
  const start = performance.now();
  const step = (now) => {
    const t = Math.min((now - start) / ms, 1);
    el.textContent = format(value * (1 - Math.pow(1 - t, 3)));   // ease-out: fast first, settling
    if (t < 1 && el.isConnected) requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** A radial mastery ring: the arc sweeps in from nothing (stroke-dashoffset). */
export function masteryRing(value, color = "var(--mastered)", size = 54) {
  const r = (size - 6) / 2;
  const length = 2 * Math.PI * r;
  const arc = h("circle.ring-arc", { cx: size / 2, cy: size / 2, r, fill: "none", stroke: color, "stroke-width": 4.5,
    "stroke-linecap": "round", "stroke-dasharray": length, "stroke-dashoffset": calmMotion() ? length * (1 - value) : length,
    transform: `rotate(-90 ${size / 2} ${size / 2})` });
  const label = h("span.ring-label", `${Math.round(value * 100)}%`);
  const svg = h("svg.ring", { viewBox: `0 0 ${size} ${size}`, width: size, height: size, "aria-hidden": "true" },
    h("circle", { cx: size / 2, cy: size / 2, r, fill: "none", stroke: "var(--line)", "stroke-width": 4.5 }), arc);
  const wrap = h("div.ring-wrap", { style: `--ring-size:${size}px` }, svg, label);
  if (!calmMotion()) requestAnimationFrame(() => requestAnimationFrame(() => {
    arc.style.transition = "stroke-dashoffset 1.1s var(--ease) 0.1s";
    arc.setAttribute("stroke-dashoffset", length * (1 - value));
  }));
  return wrap;
}

/** A small area chart that draws itself: the line traces on, then the area fades in under it.
 *  `points` are values in order; `width`/`height` are the drawing size. */
export function areaChart(points, { width = 280, height = 80, color = "var(--cite)", label = "" } = {}) {
  const values = points.length ? points : [0];
  const max = Math.max(...values, 0.0001);
  const min = Math.min(...values, 0);
  const x = (i) => (values.length === 1 ? width / 2 : (i / (values.length - 1)) * (width - 8) + 4);
  const y = (v) => height - 6 - ((v - min) / (max - min || 1)) * (height - 16);
  const line = values.map((v, i) => `${i ? "L" : "M"}${x(i).toFixed(1)},${y(v).toFixed(1)}`).join(" ");
  const area = `${line} L${x(values.length - 1).toFixed(1)},${height} L${x(0).toFixed(1)},${height} Z`;
  const path = h("path.chart-line", { d: line, fill: "none", stroke: color, "stroke-width": 2, "stroke-linejoin": "round", "stroke-linecap": "round" });
  const fill = h("path.chart-area", { d: area, fill: color, opacity: 0 });
  const svg = h("svg.area-chart", { viewBox: `0 0 ${width} ${height}`, width, height, role: "img", "aria-label": label },
    h("defs", h("linearGradient", { id: `g-${Math.random().toString(36).slice(2, 8)}`, x1: 0, y1: 0, x2: 0, y2: 1 },
      h("stop", { offset: "0%", "stop-color": color, "stop-opacity": 0.35 }), h("stop", { offset: "100%", "stop-color": color, "stop-opacity": 0 }))),
    fill, path);
  if (!calmMotion() && path.getTotalLength) {
    const length = path.getTotalLength();
    path.style.strokeDasharray = length;
    path.style.strokeDashoffset = length;
    requestAnimationFrame(() => {
      path.style.transition = "stroke-dashoffset 1.2s var(--ease)";
      path.style.strokeDashoffset = 0;
      fill.style.transition = "opacity 0.8s var(--ease) 0.9s";
      fill.style.opacity = 1;
    });
  } else {
    fill.style.opacity = 1;
  }
  return svg;
}

/** Kinetic type: a heading's letter-spacing leans toward the pointer, like the words feel the air. */
export function kineticHeading(el, strength = 0.35) {
  if (calmMotion()) return el;
  el.classList.add("kinetic");
  el.addEventListener("pointermove", (e) => {
    const box = el.getBoundingClientRect();
    const offset = ((e.clientX - box.left) / box.width - 0.5) * 2;
    el.style.letterSpacing = `${(-0.02 + offset * 0.012 * strength).toFixed(4)}em`;
  });
  el.addEventListener("pointerleave", () => { el.style.letterSpacing = ""; });
  return el;
}

/** Tactile lift on hover, and (with tilt) a soft 3D turn that follows the pointer. */
export function liftable(el, { tilt = false, max = 6 } = {}) {
  if (calmMotion()) return el;
  el.classList.add("lift");
  if (!tilt) return el;
  el.classList.add("tilt");
  el.addEventListener("pointermove", (e) => {
    const box = el.getBoundingClientRect();
    const px = (e.clientX - box.left) / box.width - 0.5;
    const py = (e.clientY - box.top) / box.height - 0.5;
    el.style.setProperty("--rx", `${(-py * max).toFixed(2)}deg`);
    el.style.setProperty("--ry", `${(px * max).toFixed(2)}deg`);
    el.style.setProperty("--mx", `${e.clientX - box.left}px`);
    el.style.setProperty("--my", `${e.clientY - box.top}px`);
  });
  el.addEventListener("pointerleave", () => {
    el.style.setProperty("--rx", "0deg");
    el.style.setProperty("--ry", "0deg");
  });
  return el;
}

/** The rift: two diagonal panels close over the screen, then part to reveal what comes next.
 *  `reveal` runs at the moment the screen is covered, so the new view is there as it parts. */
export function rift(reveal, ms = 620) {
  if (calmMotion()) { reveal(); return; }
  const left = h("div.rift-panel.left");
  const right = h("div.rift-panel.right");
  const veil = h("div.rift", { "aria-hidden": "true" }, left, right);
  document.body.append(veil);
  const half = ms / 2;
  veil.classList.add("closing");
  setTimeout(() => {
    reveal();
    veil.classList.remove("closing");
    veil.classList.add("parting");
    setTimeout(() => veil.remove(), half + 120);
  }, half);
}

/** Glyph scramble: the text resolves from random glyphs to its final form, rune by rune left to right. */
export function scramble(el, text, { frames = 14, glyphs = "ಅಆಇಕಗಚಟಡಣತದನಪಬಮಯರಲವಶಸಹಹఅఆఇకగచటడణతదనపబమయరలవశసహहकगचटडणतदनपबमयरलवशसह・〆" } = {}) {
  const target = String(text);
  if (calmMotion()) { el.textContent = target; return; }
  const started = performance.now();
  const step = (now) => {
    const t = Math.min((now - started) / (frames * 33), 1);
    const settled = Math.floor(t * target.length);
    el.textContent = target.slice(0, settled) + [...target.slice(settled)].map((c) =>
      c === " " ? " " : glyphs[Math.floor(Math.random() * glyphs.length)]).join("");
    if (t < 1 && el.isConnected) requestAnimationFrame(step);
    else el.textContent = target;
  };
  requestAnimationFrame(step);
}

/** A live waveform for the Listen control, drawn from the speech's own rhythm (the browser's
 *  speech synthesis gives no audio samples, so the shape follows its on/off and the text). */
export function waveform(host, busy = () => false) {
  const canvas = h("canvas.waveform", { width: 120, height: 26, "aria-hidden": "true" });
  host.append(canvas);
  if (calmMotion()) return canvas;
  const ctx = canvas.getContext("2d");
  let frame = 0, t = 0;
  const draw = () => {
    if (!canvas.isConnected) return cancelAnimationFrame(frame);
    t += 0.12;
    ctx.clearRect(0, 0, 120, 26);
    ctx.strokeStyle = getComputedStyle(canvas).color || "currentColor";
    ctx.lineWidth = 1.6;
    ctx.beginPath();
    for (let x = 0; x <= 120; x += 3) {
      const envelope = Math.sin((x / 120) * Math.PI);                      // quiet at both ends
      const a = busy() ? 0.65 + 0.35 * Math.sin(t * 1.7 + x * 0.35) : 0.18;
      const y = 13 + Math.sin(x * 0.55 + t * 3) * 9 * envelope * a;
      x === 0 ? ctx.moveTo(x, y) : ctx.lineTo(x, y);
    }
    ctx.stroke();
    frame = requestAnimationFrame(draw);
  };
  frame = requestAnimationFrame(draw);
  return canvas;
}
