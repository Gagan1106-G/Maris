// Lessons: a short narrated film on one concept, cut from the course's own pages, slides and
// lectures. Beside the player, every scene is listed with the source it shows; clicking the
// source opens it at the page, slide or second, exactly as a citation in the tutor does.
import { api, coursePath, fill, h, icon, liftable, pct, rich, state, studentPath } from "../core.js";
import { openCitation, sourceRow } from "../viewer.js";

const clock = (seconds) => `${Math.floor(seconds / 60)}:${String(Math.floor(seconds % 60)).padStart(2, "0")}`;
const shows = { read: "the textbook", figure: "a figure", slide: "a slide", board: "the lecture", listen: "the lecturer, in their own words" };
const part = { problem: "the problem", strategy: "the strategy", solution: "the solution", significance: "what it means" };
// What a scene is, in the list beside the film.
const label = (scene) => scene.kind === "example" ? `worked example · ${part[scene.role] || scene.role}`
  : scene.kind === "mistake" ? (scene.own ? "your own answer in practice" : "a mistake to avoid")
  : shows[scene.kind] || scene.kind;
const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

export async function lessonsView() {
  const [data, student] = await Promise.all([api(studentPath("/lessons")), api(studentPath())]);
  const byId = Object.fromEntries(student.concepts.map((c) => [c.concept_id, c]));
  const stage = h("div");
  const earlier = h("div");
  // "#/lessons/<concept>" arrives with a concept already chosen (from the course map or a report).
  const asked = location.hash.split("/")[2];
  let chosen = byId[asked] ? asked : data.next?.concept_id;

  function player(lesson) {
    const video = h("video.lesson-video", { src: lesson.video, controls: true, preload: "metadata", playsinline: true });
    const scenes = lesson.scenes.filter((scene) => scene.citation);
    const rows = scenes.map((scene) => {
      const head = h("button.scene-head", { onclick: () => { video.currentTime = scene.at + 0.05; video.play(); } },
        h("span.n", scene.n), h("span", label(scene)), h("span.tiny", clock(scene.at)));
      const said = scene.kind === "listen"
        ? h("div.said", h("em", `“${scene.focus}”`))
        : h("div.said", scene.narration);
      return h("div.scene", head, said, sourceRow(scene.citation, scene.n));
    });
    video.addEventListener("timeupdate", () => {
      scenes.forEach((scene, i) => rows[i].classList.toggle("on", video.currentTime >= scene.at && video.currentTime < scene.at + scene.seconds));
    });
    fill(stage, h("div.lesson",
      h("div",
        video,
        h("h2", { style: "margin:14px 0 4px" }, lesson.concept),
        h("p.muted.small", { style: "margin:0" }, `${clock(lesson.seconds)} · cut for ${lesson.student} because ${lesson.why}`,
          lesson.starts_from ? ` · opens with “${lesson.starts_from}”, which it rests on` : ""),
        h("div", { style: "margin-top:12px;display:flex;gap:8px;flex-wrap:wrap" },
          h("button.btn.primary", { onclick: () => { location.hash = "#/practice"; } }, "Check yourself in Practice", icon("arrow")),
          h("a.btn", { href: lesson.video, download: `${lesson.concept}.mp4` }, "Download the film"))),
      h("div.card",
        h("h2", "Every scene, and its source"),
        h("p.muted.small", { style: "margin:0 0 6px" }, "The film shows nothing but your own course. Open any source at the place the scene shows."),
        rows, ending(lesson, video))));
  }

  // What the lesson gathers at the end, and the question it leaves the student with.
  function ending(lesson, video) {
    const recap = lesson.scenes.find((scene) => scene.kind === "recap");
    const check = lesson.scenes.find((scene) => scene.kind === "check");
    const jump = (scene) => () => { video.currentTime = scene.at + 0.05; video.play(); };
    return [
      recap ? h("div.scene",
        h("button.scene-head", { onclick: jump(recap) }, h("span.n", "✓"), h("span", "to keep"), h("span.tiny", clock(recap.at))),
        h("ul.keep", recap.points.map((point) => h("li", h("span.n", point.n), h("span", point.text))))) : null,
      check ? h("div.scene",
        h("button.scene-head", { onclick: jump(check) }, h("span.n", "?"), h("span", "the question it ends on"), h("span.tiny", clock(check.at))),
        h("div.said", { html: rich(check.card.stem) }),
        check.card.options.length ? h("ol.options", check.card.options.map((option) => h("li", { html: rich(option) }))) : null,
        h("button.btn.sm", { style: "margin:6px 0 4px", onclick: () => { location.hash = "#/practice"; } }, "Answer it in Practice", icon("arrow"))) : null,
    ];
  }

  function listEarlier() {
    fill(earlier, data.lessons.length > 1 || (data.lessons.length && !stage.querySelector("video")) ? h("section", h("div.card", h("h2", "Your lessons"),
      data.lessons.map((lesson) => h("button.source-row", { onclick: () => { player(lesson); stage.scrollIntoView({ behavior: "smooth" }); } },
        h("span.n", icon("video")), h("span", h("div.t", lesson.concept), h("div.x", `${clock(lesson.seconds)} · ${new Date(lesson.created * 1000).toLocaleString()}`)), h("span"))))) : null);
  }

  async function make() {
    const bar = h("i", { style: "width:2%" });
    const step = h("p.muted", "Choosing sources and writing the narration…");
    fill(stage, h("div.card", h("h2", `Cutting a lesson on ${byId[chosen]?.name || "this concept"}`),
      h("div.progress", { style: "margin:14px 0 10px" }, bar), step,
      h("p.tiny", "About a minute. The narration is voiced and the film is cut on this machine; nothing is sent anywhere except the request that writes the script.")));
    try {
      let job = await api(studentPath("/lessons"), { concept_id: chosen, language: lessonLanguage, voice_id: lessonVoice || null });
      while (job.status === "running") {
        await wait(900);
        job = await api(`/jobs/${job.id}`);
        step.textContent = job.step === "cutting the film" ? `Cutting the film… ${pct(job.progress)}` : `${job.step[0].toUpperCase()}${job.step.slice(1)}…`;
        bar.style.width = `${job.step === "cutting the film" ? 30 + job.progress * 70 : 12}%`;
      }
      if (job.status !== "done") throw new Error(job.error || "the lesson could not be made");
      data.lessons.unshift(job.lesson);
      player(job.lesson);
      listEarlier();
    } catch (error) {
      fill(stage, h("div.card", h("h2", "No lesson this time"), h("p.muted", String(error.message || error)),
        h("p.tiny", "A lesson is only made when enough of its scenes can be tied to a source in your course.")));
    }
  }

  // Narration: the language, and one of its voices when there are several. Only English and
  // Hindi have a narrator; the others are cut with captions and the lecturer's own voice.
  let lessonLanguage = localStorage.getItem("maris.lesson.language") || "en";
  let lessonVoice = localStorage.getItem("maris.lesson.voice") || "";
  const voicesFor = (code) => data.languages?.[code] || [];
  const voiceSelect = h("select", { "aria-label": "Narrator voice", onchange: (e) => {
    lessonVoice = e.target.value; localStorage.setItem("maris.lesson.voice", lessonVoice);
  } });
  const fillVoices = () => {
    const list = voicesFor(lessonLanguage);
    fill(voiceSelect, list.map((v) => h("option", { value: v.id, selected: v.id === lessonVoice }, v.label)));
    lessonVoice = voiceSelect.value || "";
    voiceSelect.disabled = !list.length;
  };
  const languageSelect = h("select", { "aria-label": "Narration language", onchange: (e) => {
    lessonLanguage = e.target.value; localStorage.setItem("maris.lesson.language", lessonLanguage);
    fillVoices(); hint.textContent = voicesFor(lessonLanguage).length ? "" : "No narrator exists for this language yet: the film will have captions and the lecturer's own voice only.";
  } }, [["en", "English"], ["hi", "Hindi"], ["kn", "Kannada"], ["te", "Telugu"], ["ta", "Tamil"]].map(([id, label]) =>
    h("option", { value: id, selected: id === lessonLanguage }, label)));
  const hint = h("span.tiny.muted");
  fillVoices();
  hint.textContent = voicesFor(lessonLanguage).length ? "" : "No narrator exists for this language yet: the film will have captions and the lecturer's own voice only.";

  const picker = h("div.pick", state.overview.concepts.map((c) => {
    const button = h(`button${c.id === chosen ? ".on" : ""}`, { onclick: () => {
      chosen = c.id;
      picker.querySelectorAll("button").forEach((b) => b.classList.remove("on"));
      button.classList.add("on");
    } }, h(`span.dot.${byId[c.id]?.level || "unknown"}`), c.name);
    return button;
  }));

  // Find the part of the material that explains a topic, then let the tutor explain it.
  const topicBox = h("input.field", { placeholder: "A topic, e.g. friction, Newton's second law, tokenisation…", "aria-label": "Topic to find",
    onkeydown: (e) => { if (e.key === "Enter") findTopic(); } });
  const topicOut = h("div", { style: "margin-top:12px" });
  async function findTopic() {
    const q = topicBox.value.trim();
    if (q.length < 2) return;
    fill(topicOut, h("p.muted", `Looking through ${state.course.title} for ${q}…`));
    try {
      const rows = await api(coursePath(`/search?q=${encodeURIComponent(q)}&k=4`));
      if (!rows.length) {
        fill(topicOut,
          h("p.muted", "Nothing in this course matches that. Upload more material, or try another word."),
          h("button.btn", { style: "margin-top:8px", onclick: () => suggest(q) }, icon("video"), `Find a YouTube lecture on “${q}”`));
        return;
      }
      fill(topicOut,
        h("p.small.muted", "This is the part to read for it, best first:"),
        rows.map((u) => h("div.src", { onclick: () => openCitation(u) },
          icon({ textbook: "book", slides: "slides", video: "video" }[u.source_kind] || "book"),
          h("div", h("div.t", `${u.source_title} · ${u.place}`),
            h("div.x", { html: rich(u.excerpt) })),
          h("span.tiny", "open"))),
        h("div", { style: "display:flex;gap:8px;margin-top:10px;flex-wrap:wrap" },
          h("button.btn.primary", { onclick: () => { localStorage.setItem("maris.tutor.prefill", `Explain ${q}, using the course material.`); location.hash = "#/tutor"; } },
            icon("chat"), "Ask the tutor to explain it"),
          h("button.btn", { onclick: () => { localStorage.setItem("maris.tutor.prefill", `Make a lesson on ${q}.`); location.hash = "#/tutor"; } },
            icon("video"), "Turn it into a lesson"),
          h("button.btn", { onclick: () => suggest(q) }, icon("video"), "Find a YouTube lecture")));
    } catch (error) {
      fill(topicOut, h("p.muted", `Search failed: ${error.message}`));
    }
  }
  // YouTube lectures: search, read one for the topic (captions only), then explain from it.
  const ytOut = h("div", { style: "margin-top:10px" });
  const ytBox = h("input.field", { placeholder: "Find a lecture video, e.g. Newton's laws lecture", "aria-label": "Lecture video to find",
    onkeydown: (e) => { if (e.key === "Enter") findVideos(); } });
  function videoRow(v, topic) {
    const id = (v.url.match(/[?&]v=([A-Za-z0-9_-]{11})|youtu\.be\/([A-Za-z0-9_-]{11})/) || []).slice(1).find(Boolean) || "";
    return h("div.yt-row",
      h("a.yt-thumb-sm", { href: v.url, target: "_blank", rel: "noopener", title: "Open on YouTube" },
        id ? h("img", { src: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`, alt: "", loading: "lazy", onerror: (e) => e.target.remove() }) : null,
        h("span.yt-badge", v.minutes ? `${v.minutes < 1 ? "<1" : Math.round(v.minutes)} min` : "video")),
      h("div.yt-info",
        h("div.yt-title", v.title),
        h("div.yt-meta", [v.channel, v.views ? `${v.views.toLocaleString()} views` : ""].filter(Boolean).join(" · ")),
        h("div.yt-actions",
          h("button.btn.sm.primary", { onclick: () => readVideo(v.url, topic) }, icon("video"), "Read it"),
          h("a.btn.sm", { href: v.url, target: "_blank", rel: "noopener" }, "Open on YouTube"))));
  }
  async function showVideos(q, lead) {
    fill(ytOut, h("p.muted", `Searching YouTube for “${q}”…`));
    try {
      const rows = await api(coursePath(`/youtube?q=${encodeURIComponent(q)}`));
      fill(ytOut,
        lead ? h("p.small", lead) : null,
        rows.length
          ? h("div.yt-list", rows.map((v) => videoRow(v, q)))
          : h("p.muted", "No videos found. Try a more specific topic name."));
    } catch (error) {
      fill(ytOut, h("p.muted", `YouTube search failed: ${error.message}`));
    }
  }
  async function findVideos() {
    const q = ytBox.value.trim() || topicBox.value.trim();
    if (q) await showVideos(q);
  }
  async function suggest(topic) {
    // No video in the course on this topic: find one that explains it.
    ytBox.value = topic;
    youtubeCard?.scrollIntoView({ behavior: "smooth", block: "start" });
    await showVideos(topic, `No lecture on “${topic}” in your course yet. You can refer to one of these videos for it:`);
  }
  async function readVideo(url, topic) {
    fill(ytOut, h("p.muted", `Reading the captions of ${url} for “${topic}”… no video is downloaded.`));
    try {
      const out = await api(coursePath("/youtube"), { url, topic });
      fill(ytOut,
        h("p.small", `${out.units} passages of “${out.source.title}” explain ${topic}. They are now in your course.`),
        out.excerpts.map((e) => h("div.unit", h("div.small", h("strong", `from ${Math.floor(e.t_start / 60)}:${String(Math.floor(e.t_start % 60)).padStart(2, "0")}`)), h("div.x", { html: rich(e.text) }))),
        h("button.btn.primary", { style: "margin-top:10px", onclick: () => {
          localStorage.setItem("maris.tutor.prefill", `Explain ${topic}, using the course material.`);
          location.hash = "#/tutor";
        } }, icon("chat"), "Ask the tutor to explain it"));
    } catch (error) {
      fill(ytOut, h("p.muted", `Could not read it: ${error.message}`));
    }
  }
  const youtubeCard = h("div.card", { style: "margin-top:14px" },
    h("h2", "Read a YouTube lecture"),
    h("p.muted.small", { style: "margin:0 0 8px" }, "Maris reads the video's captions for your topic, keeps the parts that explain it, and cites each at its second. The video is never downloaded."),
    h("div", { style: "display:flex;gap:8px" }, ytBox, h("button.btn", { onclick: findVideos }, icon("video"), "Search")),
    ytOut);

  const topicCard = h("div.card",
    h("h2", "Find a topic in your material"),
    h("p.muted.small", { style: "margin:0 0 8px" }, "Maris shows you the exact pages, slides or lecture moments that explain it, and can explain it from them."),
    h("div", { style: "display:flex;gap:8px" }, topicBox, h("button.btn", { onclick: findTopic }, icon("library"), "Find")),
    topicOut);

  if (data.lessons.length) player(data.lessons[0]);
  listEarlier();
  return h("div",
    h("div.head", h("div", h("h1", "Lessons"),
      h("p", "A narrated film of about two minutes on one concept, cut from your own textbook, slides and lectures: the idea, the rule, a worked example from the book, a mistake (your own, if you have made one in practice), what to keep, and one question. The narrator may only say what a source says, and every scene shows that source."))),
    !data.voice ? h("div.note", { style: "margin-bottom:14px" }, "The narrator's voice is not installed (pip install kokoro-onnx). Lessons will be cut with captions and the lecturer's own voice only.") : null,
    liftable(h("div.card.featured",
      h("h2", "Your next lesson"),
      data.next
        ? h("p", { style: "margin:0 0 10px" }, h("strong", data.next.name), h("span.muted", `, because ${data.next.why}.`))
        : h("p.muted", data.notice || "Add material to this course first, then a lesson can be cut for you."),
      h("p.muted.small", { style: "margin:0 0 8px" }, "Or pick another concept. Dots show your current level."), picker,
      h("div", { style: "margin-top:14px" }, h("button.btn.primary", { onclick: make }, icon("video"), "Cut this lesson"))), { tilt: true }),
    h("div.card", { style: "margin-top:14px" },
      h("h2", "Narration"),
      h("div", { style: "display:flex;gap:10px;align-items:center;flex-wrap:wrap;margin-top:6px" }, languageSelect, voiceSelect, hint)),
    h("section", topicCard),
    h("section", youtubeCard),
    h("section", stage),
    earlier);
}
