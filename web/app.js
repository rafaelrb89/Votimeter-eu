/* Votimeter — static front end. Reads data.json (built from data/ by scripts/build_web_data.py). */
(function () {
  "use strict";

  const STORAGE_KEY = "votimeter:v1";
  // Build stamp from this script's own URL (app.js?v=<commit>, set by the deploy workflow), so a new
  // deploy also fetches fresh data instead of a cached copy.
  const BUILD = (() => {
    try { return new URL(document.currentScript.src).searchParams.get("v") || "dev"; } catch (e) { return "dev"; }
  })();
  const VALUES = [-2, -1, 0, 1, 2];
  // Four displayed axes. The data's single political axis is shown as two: its democracy/liberties sub-axes
  // form the liberal–authoritarian axis, its world/sovereignty sub-axes the internationalist–nationalist one.
  const AXES = ["economic", "social", "liberal", "international"];
  const SPLIT = { pol_checks: "liberal", pol_liberties: "liberal", pol_world: "international", pol_sovereignty: "international" };
  const subAxis = (sub) => SPLIT[sub.id] || sub.axis;
  const questionAxis = (q) => SPLIT[q.subaxis] || q.axis;
  const AXIS_PREFIX = { economic: "ECO", social: "SOC", liberal: "POL", international: "POL" };
  const AXIS_ENDS = {
    economic: ["web_left", "web_right"],
    social: ["web_conservative", "web_progressive"],
    liberal: ["web_end_authoritarian", "web_end_liberal"],
    international: ["web_end_nationalist", "web_end_internationalist"],
  };
  // Display order: the social, liberal and international axes (and their sub-axes) are drawn mirrored, with the
  // progressive/liberal/internationalist end on the left. Scores keep their sign internally; shown values follow the picture.
  const MIRRORED = new Set(["social", "liberal", "international"]);
  const axisOf = (key) => (AXES.includes(key) ? key : subAxis(DATA.subaxes.find((sub) => sub.id === key) || {}));
  const mirrored = (key) => MIRRORED.has(axisOf(key));
  const shown = (key, v) => (mirrored(key) ? -v : v);
  const endKeys = (key) => {
    const ends = AXES.includes(key) ? AXIS_ENDS[key] : ["sub_" + key + "_low", "sub_" + key + "_high"];
    return mirrored(key) ? [ends[1], ends[0]] : ends;
  };
  const firstSentence = (text) => text.split(/(?<=[.!?。])\s+/)[0];
  const UNAFFILIATED_COLOR = "#9AA1B5";
  const SVG_NS = "http://www.w3.org/2000/svg";

  let DATA = null;
  let state = {
    lang: "en",
    landscape: "eu",
    mode: "intro", // intro | quiz | midpoint | results
    kind: "full", // short | full
    sequence: [],
    idx: 0,
    answers: {},
  };
  let resumable = false;
  let partyBasis = "same"; // "same": parties scored on the user's answered questions; "full": on all questions
  // The two compasses on the results page and in the share image: together they cover all four axes.
  const COMPASSES = [{ x: "economic", y: "social" }, { x: "liberal", y: "international" }];

  const view = document.getElementById("view");
  const footer = document.getElementById("footer");

  // ------------------------------------------------------------------ utils
  const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  const md = (s) => esc(s).replace(/\*\*(.+?)\*\*/g, "<strong>$1</strong>").replace(/\n/g, "<br>");
  const fill = (s, vars) => String(s).replace(/\{(\w+)\}/g, (m, k) => (vars && k in vars ? vars[k] : m));
  const t = (key, vars) => fill(DATA.languages[state.lang].ui[key] ?? key, vars);
  const signed = (x) => (x > 0 ? "+" : x < 0 ? "−" : "") + Math.abs(x).toFixed(2);
  const landscape = () => DATA.landscapes.find((l) => l.id === state.landscape);
  // Landscape texts: the chosen language where written, English otherwise.
  const textOf = (l, key) => ((l.text[state.lang] || {})[key] ?? l.text.en[key]);
  const lt = (key, vars) => fill(textOf(landscape(), key) ?? key, vars);
  const partyInfo = (code) => ({ ...(landscape().text.en.parties[code] || {}), ...(((landscape().text[state.lang] || {}).parties || {})[code] || {}) });
  const partyColor = (code) => (landscape().parties.find((p) => p.code === code) || {}).color || UNAFFILIATED_COLOR;
  const questionText = (id) => DATA.languages[state.lang].questions[id];
  const allIds = () => DATA.questions.map((q) => q.id);
  const shortIds = () => DATA.questions.filter((q) => q.short).map((q) => q.id);
  const qIndex = {};

  function stripLabel(desc) {
    // "**Economic Axis**: Measures ..." -> "Measures ..."
    const i = desc.indexOf(":");
    return i >= 0 ? desc.slice(i + 1).trim() : desc;
  }

  function svg(tag, attrs, parent) {
    const el = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs || {})) el.setAttribute(k, v);
    if (parent) parent.appendChild(el);
    return el;
  }

  // ---------------------------------------------------------------- storage
  function save() {
    try {
      localStorage.setItem(STORAGE_KEY, JSON.stringify(state));
    } catch (e) { /* storage unavailable: nothing to do */ }
  }

  function restore() {
    try {
      const saved = JSON.parse(localStorage.getItem(STORAGE_KEY) || "null");
      if (saved && typeof saved === "object") return saved;
    } catch (e) { /* ignore */ }
    return null;
  }

  function readUrl() {
    try {
      const params = new URLSearchParams(location.search);
      return { lang: params.get("lang"), landscape: params.get("landscape") };
    } catch (e) {
      return {};
    }
  }

  function writeUrl() {
    try {
      const url = new URL(location.href);
      url.searchParams.set("lang", state.lang);
      url.searchParams.set("landscape", state.landscape);
      history.replaceState(null, "", url);
    } catch (e) { /* sandboxed: ignore */ }
  }

  // ---------------------------------------------------------------- scoring
  function affinity(answers, L = landscape()) {
    const ids = Object.keys(answers);
    if (!ids.length) return [];
    return L.parties
      .map((p) => {
        const pos = L.positions[p.code];
        const dist = ids.reduce((sum, id) => sum + Math.abs(pos[qIndex[id]] - answers[id]), 0);
        return { code: p.code, dist, score: Math.min(1, Math.max(0, 1 - dist / (4 * ids.length))) };
      })
      // Equal distances are true ties: never let data order pick a winner. Tied parties share a rank
      // and are listed alphabetically, which is neutral and easy to explain.
      .sort((a, b) => a.dist - b.dist || a.code.localeCompare(b.code, "en", { sensitivity: "base" }))
      .map((r, i, all) => {
        r.rank = i && r.dist === all[i - 1].dist ? all[i - 1].rank : i + 1;
        return r;
      });
  }

  // "A, B and C" in the interface language, as plain text.
  function listText(items) {
    try { return new Intl.ListFormat(state.lang, { type: "conjunction" }).format(items); } catch (e) { return items.join(", "); }
  }

  // The same as HTML; `wrap` turns each item into markup.
  function listJoin(items, wrap = (x) => esc(x)) {
    let parts;
    try {
      parts = new Intl.ListFormat(state.lang, { type: "conjunction" }).formatToParts(items);
    } catch (e) {
      parts = items.flatMap((x, i) => (i ? [{ type: "literal", value: ", " }, { type: "element", value: x }] : [{ type: "element", value: x }]));
    }
    // Keep a trailing comma on the same line as its item.
    let html = "";
    parts.forEach((p, i) => {
      if (p.type !== "element") return;
      const next = parts[i + 1] && parts[i + 1].type === "literal" ? parts[i + 1].value : "";
      const m = next.match(/^([,،、]*)([\s\S]*)$/);
      html += `<span class="nobr">${wrap(p.value)}${esc(m[1])}</span>${esc(m[2])}`;
    });
    return html;
  }

  const MIN_ANSWERS_OVERALL = 12; // below this no party match is shown
  // Below this an axis score is not shown (not drawn as a centrist 0). The two halves of the political
  // dimension have 4 short-test questions each, so they need 3.
  const MIN_ANSWERS_PER_AXIS = { economic: 4, social: 4, liberal: 3, international: 3 };
  function compass(valueOf, minPerAxis = 0) {
    const minFor = (axis) => (typeof minPerAxis === "object" ? minPerAxis[axis] : minPerAxis);
    const scores = {};
    for (const axis of AXES) {
      let sum = 0;
      let n = 0;
      for (const q of DATA.questions) {
        if (questionAxis(q) !== axis) continue;
        const v = valueOf(q.id);
        if (v === undefined || v === null) continue;
        sum += v * q.multiplier;
        n += 1;
      }
      scores[axis] = n && n >= minFor(axis) ? Math.max(-1, Math.min(1, sum / (2 * n))) : null;
    }
    return scores;
  }
  const MAX_SKIPPED_PER_SUBAXIS = 2; // beyond this a sub-axis score is not shown
  function subaxisScores(valueOf) {
    const scores = {};
    for (const sub of DATA.subaxes) {
      const qs = DATA.questions.filter((q) => q.subaxis === sub.id);
      let sum = 0;
      let n = 0;
      for (const q of qs) {
        const v = valueOf(q.id);
        if (v === undefined || v === null) continue;
        sum += v * q.multiplier;
        n += 1;
      }
      scores[sub.id] = n && n >= qs.length - MAX_SKIPPED_PER_SUBAXIS ? Math.max(-1, Math.min(1, sum / (2 * n))) : null;
    }
    return scores;
  }
  const isFullTest = () => state.kind === "full" && state.sequence.length === allIds().length;
  const userCompass = () => compass((id) => state.answers[id], MIN_ANSWERS_PER_AXIS);
  // Parties are placed using only the questions the user answered, so both sit on the same basis.
  // Where the user has too few answers for a score, the party's full-test score is shown instead.
  const onlyAnswered = (code) => (id) => (state.answers[id] === undefined ? undefined : landscape().positions[code][qIndex[id]]);
  const allAnswers = (code) => (id) => landscape().positions[code][qIndex[id]];
  function sameBasis(scoreFn, code, userScores) {
    const mine = scoreFn(onlyAnswered(code)), all = scoreFn(allAnswers(code));
    return Object.fromEntries(Object.keys(all).map((k) => [k, userScores[k] === null || userScores[k] === undefined ? all[k] : mine[k]]));
  }
  const partyCompass = (code, userScores) => sameBasis(compass, code, userScores);

  // -------------------------------------------------------------- hemicycle
  function seatLayout(total) {
    const rows = Math.max(4, Math.round(Math.sqrt(total / 5.2)));
    const r0 = 0.38;
    const radii = Array.from({ length: rows }, (_, i) => r0 + ((1 - r0) * i) / (rows - 1));
    const rsum = radii.reduce((a, b) => a + b, 0);
    const counts = radii.map((r) => Math.round((total * r) / rsum));
    counts[rows - 1] += total - counts.reduce((a, b) => a + b, 0);
    const seats = [];
    radii.forEach((r, i) => {
      const n = counts[i];
      for (let j = 0; j < n; j++) {
        const a = n === 1 ? Math.PI / 2 : Math.PI - (Math.PI * j) / (n - 1);
        seats.push({ x: r * Math.cos(a), y: -r * Math.sin(a), a, r });
      }
    });
    seats.sort((p, q) => q.a - p.a || p.r - q.r);
    const size = Math.min(((1 - r0) / (rows - 1)) * 0.42, (Math.PI * r0) / Math.max(1, counts[0] - 1) * 0.42);
    return { seats, size };
  }

  function drawHemicycle(container, options) {
    const L = landscape();
    const total = L.hemicycle.reduce((s, [, n]) => s + n, 0);
    if (!total) return null;
    const { seats, size } = seatLayout(total);
    const root = svg("svg", { viewBox: `${-1 - size} ${-1 - size} ${2 + 2 * size} ${1 + 2 * size + 0.02}`, role: "img", "aria-label": lt("hemicycle_note") });
    let k = 0;
    const byParty = {};
    const focusSet = new Set([].concat((options && options.focus) || []));
    for (const [code, n] of L.hemicycle) {
      byParty[code] = [];
      for (let i = 0; i < n; i++, k++) {
        const s = seats[k];
        const dimmed = focusSet.size > 0 && !focusSet.has(code);
        const c = svg("circle", { cx: s.x.toFixed(4), cy: s.y.toFixed(4), r: size.toFixed(4), class: "seat" }, root);
        c.style.fill = dimmed ? "var(--dim-seat)" : partyColor(code);
        if (!(options && options.static)) c.style.animation = `rise .5s ease-out ${(k / total) * 0.5}s both`;
        byParty[code].push(s);
      }
    }
    for (const code of focusSet) {
      const own = byParty[code];
      if (!own || !own.length) continue;
      const outer = own.filter((s) => s.r === Math.max(...own.map((q) => q.r)));
      const seat = outer[Math.floor(outer.length / 2)];
      svg("circle", { cx: seat.x, cy: seat.y, r: size * 2.4, fill: "none", stroke: "var(--gold)", "stroke-width": size * 0.9 }, root);
      svg("circle", { cx: seat.x, cy: seat.y, r: size * 1.15, fill: "var(--gold)", stroke: "var(--ink)", "stroke-width": size * 0.25 }, root);
    }
    container.appendChild(root);
    return root;
  }

  function legendHtml(focusCodes) {
    const focusSet = new Set([].concat(focusCodes || []));
    const dim = (code) => focusSet.size > 0 && !focusSet.has(code);
    const isParty = (code) => landscape().parties.some((p) => p.code === code);
    const rows = landscape().hemicycle.filter(([code]) => isParty(code));
    const other = landscape().hemicycle.filter(([code]) => !isParty(code)).reduce((sum, [, n]) => sum + n, 0);
    const item = (label, n, color) => `<li><span class="swatch" style="background:${color}"></span>${esc(label)} <span class="num">${n}</span></li>`;
    return `<ul class="legend">${rows
      .map(([code, n]) => item(code, n, dim(code) ? "var(--dim-seat)" : partyColor(code)))
      .join("")}${other ? item(lt("unaffiliated_label"), other, focusSet.size ? "var(--dim-seat)" : UNAFFILIATED_COLOR) : ""}</ul>`;
  }

  // ------------------------------------------------------------------ chrome
  function renderSwitches() {
    const langSelect = document.getElementById("lang-select");
    const setLabel = (id, key) => { const el = document.getElementById(id); if (el) el.textContent = t(key); };
    setLabel("lang-label", "web_label_language");
    setLabel("landscape-label", "web_label_parliament");
    langSelect.innerHTML = Object.entries(DATA.languages)
      .sort(([ca, a], [cb, b]) => (cb === DATA.defaults.lang) - (ca === DATA.defaults.lang) || a.name.localeCompare(b.name))
      .map(([code, l]) => `<option value="${code}" lang="${code}"${code === state.lang ? " selected" : ""}>${esc(l.name)}</option>`)
      .join("");
    const select = document.getElementById("landscape-select");
    const option = (l) => `<option value="${l.id}"${l.id === state.landscape ? " selected" : ""}>${esc(textOf(l, "short_name"))}</option>`;
    const countries = DATA.landscapes.filter((l) => l.id !== "eu")
      .sort((a, b) => textOf(a, "short_name").localeCompare(textOf(b, "short_name"), state.lang));
    select.innerHTML = DATA.landscapes.filter((l) => l.id === "eu").map(option).join("")
      + `<optgroup label="${esc(t("web_countries"))}">${countries.map(option).join("")}</optgroup>`;
    document.documentElement.lang = state.lang;
  }

  function renderFooter() {
    footer.innerHTML = `
      <h2>${esc(t("web_about"))}</h2>
      <p class="small">${md(lt("inclusion_note"))}</p>
      <p class="small">${md(t("positions_note", { contact: "ribeirobarbosarafael@gmail.com" }))}</p>
      <p class="small">${md(t("affinity_note"))}</p>
      <p class="small">${md(t("details_disclaimer"))}</p>
      <p class="small">${md(t("web_privacy"))}</p>`;
  }

  function render() {
    if (state.mode !== "intro") state._last = state.mode; // screen to offer when the visitor returns
    renderSwitches();
    renderFooter();
    view.innerHTML = "";
    ({ intro: renderIntro, quiz: renderQuiz, midpoint: renderMidpoint, results: renderResults }[state.mode] || renderIntro)();
    save();
    writeUrl();
  }

  // ------------------------------------------------------------------- intro
  function renderIntro() {
    const nShort = shortIds().length;
    const nAll = allIds().length;
    const answered = Object.keys(state.answers).length;
    const hero = document.createElement("section");
    hero.className = "hero";
    hero.innerHTML = `
      <div class="hero-copy">
        <p class="eyebrow">${esc(lt("name"))}</p>
        <h1 class="hero-title">${esc(t("web_tagline"))}</h1>
        <p class="hero-lede">${esc(t("web_lede", { n: nAll }))}</p>
        <div class="btn-row">
          ${nShort ? `<button class="btn btn-primary" data-action="start-short">${esc(t("start_short", { n: nShort }))}<small>${esc(t("web_duration_short"))}</small></button>` : ""}
          <button class="btn" data-action="start-full">${esc(t("start_full", { n: nAll }))}<small>${esc(t("web_duration_full"))}</small></button>
        </div>
        <p class="note">${esc(t("intro_subaxes_note", { n: DATA.subaxes.length }))}</p>
        ${resumable && answered ? `<button class="btn btn-quiet resume" data-action="resume">↻ ${esc(t("web_resume", { n: answered }))}</button>` : ""}
      </div>
      <figure class="chamber" style="margin:0"></figure>`;
    view.appendChild(hero);
    const fig = hero.querySelector(".chamber");
    drawHemicycle(fig, {});
    fig.insertAdjacentHTML("beforeend", `${legendHtml()}<figcaption class="small">${esc(lt("hemicycle_note"))}</figcaption>
      <p class="change-hint">${md(t("web_home_change_hint"))}</p>`);

    const counts = {};
    DATA.questions.forEach((q) => (counts[questionAxis(q)] = (counts[questionAxis(q)] || 0) + 1));
    const axes = document.createElement("section");
    axes.className = "section";
    axes.innerHTML = `
      <div class="section-head">
        <h2 class="section-title">${esc(t("web_axes_title"))}</h2>
        <p class="prose">${esc(t("statements_note").replace(/[:：]\s*$/, "."))}</p>
        <p class="prose">${esc(t("subaxes_explainer", { n: DATA.subaxes.length }))}</p>
      </div>
      <div class="axes">
        ${AXES.map((axis) => `
          <article class="axis-card">
            <p class="eyebrow">${AXIS_PREFIX[axis]} · ${esc(t("web_axis_statements", { n: counts[axis] }))}</p>
            <h3>${esc(t("web_axis_" + axis))}</h3>
            <p>${esc(firstSentence(stripLabel(t("axis_" + axis + "_desc"))))}</p>
            <div class="spectrum"><div class="spectrum-bar${mirrored(axis) ? " is-mirrored" : ""}"></div>
              <div class="spectrum-ends"><span>${esc(t(endKeys(axis)[0]))}</span><span>${esc(t(endKeys(axis)[1]))}</span></div></div>
            <ul class="subaxis-list">
              ${DATA.subaxes.filter((sub) => subAxis(sub) === axis).map((sub) => `
                <li><span>${esc(t(endKeys(sub.id)[0]))}</span><span aria-hidden="true">↔</span><span>${esc(t(endKeys(sub.id)[1]))}</span></li>`).join("")}
            </ul>
          </article>`).join("")}
      </div>`;
    view.appendChild(axes);
  }

  function startTest(kind) {
    state.kind = kind;
    state.sequence = kind === "short" ? shortIds() : allIds();
    state.idx = 0;
    state.answers = {};
    state.mode = "quiz";
    resumable = false;
    render();
    focusView();
  }

  // -------------------------------------------------------------------- quiz
  function renderQuiz() {
    const seq = state.sequence;
    if (!(state.idx >= 0 && state.idx < seq.length)) {
      state.mode = "intro";
      return renderIntro();
    }
    const id = seq[state.idx];
    const q = DATA.questions[qIndex[id]];
    const current = state.answers[id];
    const answered = seq.filter((x) => x in state.answers).length;
    const wrap = document.createElement("section");
    wrap.className = "quiz";
    wrap.innerHTML = `
      <div style="display:grid;gap:10px">
        <div class="progress" aria-hidden="true">
          ${seq.map((x, i) => `<span${x in state.answers ? ` data-v="${state.answers[x]}"` : ""}${i === state.idx ? ' class="is-current"' : ""}></span>`).join("")}
        </div>
        <div class="progress-meta">
          <p class="eyebrow">${esc(id.replace(/(\D+)(\d+)/, "$1 · $2"))} — ${esc(t("web_axis_" + questionAxis(q)))}</p>
          <p class="eyebrow">${esc(t("question_header", { i: state.idx + 1, n: seq.length }))} · ${esc(t("web_answered", { n: answered }))}</p>
        </div>
      </div>
      <h1 class="statement enter" tabindex="-1">${esc(questionText(id))}</h1>
      <div class="scale" role="group" aria-label="${esc(t("question_prompt"))}">
        ${VALUES.map((v, i) => `<button type="button" class="choice" data-answer="${v}" data-v="${v}" aria-pressed="${current === v}">${esc(t("answer_" + v))}<span class="key" aria-hidden="true">${i + 1}</span></button>`).join("")}
      </div>
      <div class="quiz-nav">
        <div class="btn-row">
          ${state.idx > 0 ? `<button type="button" class="btn btn-quiet" data-action="back">← ${esc(t("back"))}</button>` : ""}
          <button type="button" class="btn btn-quiet" data-action="skip">${esc(t("skip"))} →</button>
        </div>
        <p class="hint">${esc(t("web_keyboard_hint"))}</p>
      </div>`;
    view.appendChild(wrap);
  }

  function answer(value) {
    const id = state.sequence[state.idx];
    if (value === null) delete state.answers[id];
    else state.answers[id] = value;
    state.idx += 1;
    if (state.idx >= state.sequence.length) state.mode = state.kind === "short" ? "midpoint" : "results";
    render();
    focusView();
  }

  function back() {
    if (state.idx > 0) {
      state.idx -= 1;
      render();
      focusView();
    }
  }

  function focusView() {
    const target = view.querySelector(".statement") || view;
    try { target.focus({ preventScroll: true }); } catch (e) { /* ignore */ }
    window.scrollTo({ top: 0 });
  }

  // ---------------------------------------------------------------- midpoint
  function renderMidpoint() {
    const nShort = shortIds().length;
    const nAll = allIds().length;
    const wrap = document.createElement("section");
    wrap.className = "midpoint";
    wrap.innerHTML = `
      <p class="eyebrow">${esc(t("web_answered", { n: Object.keys(state.answers).length }))}</p>
      <h1 class="section-title">${esc(t("midpoint_header", { n: nShort }))}</h1>
      <p class="prose">${esc(t("midpoint_text"))}</p>
      <p class="note">${esc(t("midpoint_subaxes_note", { n: DATA.subaxes.length }))}</p>
      <div class="btn-row">
        <button class="btn btn-primary" data-action="see-results">${esc(t("see_results", { n: nShort }))}</button>
        <button class="btn" data-action="continue">${esc(t("continue_test", { n: nAll }))}</button>
      </div>`;
    view.appendChild(wrap);
  }

  function continueFull() {
    const short = shortIds();
    state.sequence = short.concat(allIds().filter((id) => !short.includes(id)));
    state.idx = short.length;
    state.kind = "full";
    state.mode = "quiz";
    render();
    focusView();
  }

  // ----------------------------------------------------------------- results
  function renderResults() {
    const answers = state.answers;
    const n = Object.keys(answers).length;
    if (!n) {
      view.innerHTML = `<section class="midpoint"><h1 class="section-title">${esc(t("no_answers"))}</h1><div class="btn-row"><button class="btn btn-primary" data-action="restart">${esc(t("restart"))}</button></div></section>`;
      return;
    }
    if (n < MIN_ANSWERS_OVERALL) {
      view.innerHTML = `<section class="midpoint"><h1 class="section-title">${esc(t("web_too_few_title"))}</h1>
        <p class="prose">${esc(t("web_too_few_text", { n, min: MIN_ANSWERS_OVERALL }))}</p>
        <div class="btn-row"><button class="btn btn-primary" data-action="answer-more">${esc(t("web_answer_more"))}</button>
          <button class="btn" data-action="restart">${esc(t("restart"))}</button></div></section>`;
      return;
    }
    const ranking = affinity(answers);
    const top = ranking[0];
    const leaders = ranking.filter((r) => r.rank === 1).map((r) => r.code);
    const tie = leaders.length > 1;
    // Whole percentages unless two parties with different scores would then look tied.
    const decimals = ranking.some((r, i) => i && r.dist !== ranking[i - 1].dist && Math.round(r.score * 100) === Math.round(ranking[i - 1].score * 100)) ? 1 : 0;
    const pctR = (x) => `${(x * 100).toFixed(decimals)}%`;
    const seated = new Set(landscape().hemicycle.filter(([, seats]) => seats > 0).map(([code]) => code));
    const seatedLeaders = leaders.filter((c) => seated.has(c));
    const unseatedLeaders = leaders.filter((c) => !seated.has(c));
    const you = userCompass();
    const thinAxes = AXES.filter((a) => you[a] === null);
    const chip = (code) => `<span class="party"><span class="swatch" style="background:${partyColor(code)}"></span>${esc(code)}</span>`;
    const nShort = shortIds().length;
    const basis = state.kind === "short" && state.sequence.length === nShort && n === nShort
      ? t("results_short", { n })
      : n === allIds().length ? t("results_full", { n }) : t("results_partial", { n });

    // 1. Verdict + chamber
    const verdict = document.createElement("section");
    verdict.className = "verdict";
    verdict.innerHTML = `
      <div class="verdict-copy">
        <p class="eyebrow">${esc(t("web_your_seat"))} · ${esc(lt("short_name"))}
          <button type="button" class="change-link" data-action="change-parliament">${esc(t("web_change"))} ↑</button></p>
        <h1 class="verdict-title${tie ? " is-tie" : ""}">${fill(esc(t("web_you_sit_with", { party: "{party}" })), { party: listJoin(leaders, chip) })}</h1>
        <p class="verdict-name">${leaders.map((c) => esc(partyInfo(c).name || "")).filter(Boolean).join(" · ")}</p>
        <p class="verdict-score"><strong>${pctR(top.score)}</strong><span>${esc(t("web_match"))}</span></p>
        ${tie ? `<p class="basis">${esc(t("web_tie_note"))}</p>` : ""}
        ${thinAxes.length ? `<p class="basis">${esc(t("web_axes_missing", { axes: listText(thinAxes.map((a) => t("web_axis_" + a))) }))}</p>` : ""}
        <p class="basis">${esc(basis)}</p>
        <p class="change-hint">${md(t("web_results_change_hint"))}</p>
      </div>
      <figure class="chamber" style="margin:0"></figure>`;
    view.appendChild(verdict);
    const fig = verdict.querySelector(".chamber");
    if (drawHemicycle(fig, { focus: seatedLeaders, static: true })) {
      if (unseatedLeaders.length) fig.insertAdjacentHTML("beforeend", `<p class="seat-note">${esc(t("web_no_seats", { party: listText(unseatedLeaders) }))}</p>`);
      fig.insertAdjacentHTML("beforeend", `${legendHtml(seatedLeaders)}<figcaption class="small">${esc(lt("hemicycle_note"))}</figcaption>`);
    }

    // 2. Ranking
    const rank = document.createElement("section");
    rank.className = "section";
    rank.innerHTML = `
      <div class="section-head"><h2 class="section-title">${esc(lt("results_title"))}</h2>
        <p class="prose">${esc(t("affinity_explainer"))}</p></div>
      <ol class="ranking">
        ${ranking.map((r, i) => `
          <li class="rank">
            <span class="rank-pos">${String(r.rank).padStart(2, "0")}</span>
            <span class="rank-name"><span class="swatch" style="background:${partyColor(r.code)}"></span><span>${esc(r.code)}</span></span>
            <span class="rank-track"><span class="rank-fill" style="display:block;width:${(r.score * 100).toFixed(1)}%;background:${partyColor(r.code)};animation-delay:${i * 40}ms"></span></span>
            <span class="rank-pct">${pctR(r.score)}</span>
          </li>`).join("")}
      </ol>`;
    view.appendChild(rank);

    // 3. Compass, then the three dimensions; after the full test each one opens into its four sub-axes
    const partiesFor = (basis) => landscape().parties.map((p) => ({ code: p.code, color: p.color,
      ...(basis === "full" ? compass(allAnswers(p.code)) : partyCompass(p.code, you)) }));
    const full = isFullTest();
    const subYou = full ? subaxisScores((id) => state.answers[id]) : {};
    const subPartiesFor = (basis) => (full
      ? landscape().parties.map((p) => ({ code: p.code, color: p.color,
        ...(basis === "full" ? subaxisScores(allAnswers(p.code)) : sameBasis(subaxisScores, p.code, subYou)) }))
      : []);
    const partial = n < allIds().length;
    if (!partial) partyBasis = "same";
    const subLabel = (id) => `${t(endKeys(id)[0])} – ${t(endKeys(id)[1])}`;
    const comp = document.createElement("section");
    comp.className = "section";
    comp.innerHTML = `
      <div class="section-head"><h2 class="section-title">${esc(t("compass_title"))}</h2>
        <p class="prose">${esc(t("web_compass_caption_two"))}</p>
        ${partial ? `<p class="note same-basis">${esc(t("web_parties_same_questions", { n }))}</p>
          <label class="basis-toggle"><input type="checkbox" class="basis-input"${partyBasis === "full" ? " checked" : ""}>
            <span>${esc(t("web_show_full_positions", { m: allIds().length }))}</span></label>` : ""}</div>
      <div class="compass-pair">
        ${COMPASSES.map(({ x, y }) => {
          const missing = [x, y].filter((a) => you[a] === null);
          return `<div class="compass-cell">
            <h3 class="compass-heading">${esc(t("web_axis_" + x))} × ${esc(t("web_axis_" + y))}</h3>
            <figure class="compass" data-x="${x}" data-y="${y}" style="margin:0"></figure>
            ${missing.length ? `<p class="small">${esc(t("web_compass_no_you_axes", { axes: listText(missing.map((a) => t("web_axis_" + a))) }))}</p>` : ""}
          </div>`;
        }).join("")}
      </div>`;
    view.appendChild(comp);

    const dims = document.createElement("section");
    dims.className = "section";
    dims.innerHTML = `
      <div class="section-head"><h2 class="section-title">${esc(t("web_dimensions_title"))}</h2>
        <p class="prose">${esc(t("web_dimensions_intro", { name: t("subaxes_title") }))}</p></div>
      <div class="strips">
        ${AXES.map((a) => `
          <div class="strip">
            <div class="strip-head"><h3>${esc(t("web_axis_" + a))}</h3><span class="strip-score">${you[a] === null ? esc(t("subaxis_insufficient")) : `${esc(t("you"))} ${signed(shown(a, you[a]))}`}</span></div>
            <p class="strip-desc">${esc(firstSentence(stripLabel(t("axis_" + a + "_desc"))))}</p>
            <div class="strip-plot" data-axis="${a}"></div>
            <div class="spectrum-ends"><span>${esc(t(endKeys(a)[0]))}</span><span>${esc(t(endKeys(a)[1]))}</span></div>
            ${full ? `
            <button type="button" class="sub-toggle" data-action="toggle-sub" aria-expanded="false" aria-controls="sub-${a}">
              <span class="chev" aria-hidden="true">▸</span> ${esc(t("subaxes_title"))} <span class="sub-count">${DATA.subaxes.filter((sub) => subAxis(sub) === a).length}</span>
            </button>
            <div class="sub-panel" id="sub-${a}" hidden>
              ${DATA.subaxes.filter((sub) => subAxis(sub) === a).map((sub) => `
                <div class="strip strip-sub">
                  <div class="strip-head"><h4>${esc(subLabel(sub.id))}</h4>
                    <span class="strip-score">${subYou[sub.id] === null ? esc(t("subaxis_insufficient")) : `${esc(t("you"))} ${signed(shown(sub.id, subYou[sub.id]))}`}</span></div>
                  <p class="strip-desc">${esc(t("sub_" + sub.id + "_desc"))}</p>
                  <div class="strip-plot" data-sub="${sub.id}"></div>
                  <div class="spectrum-ends"><span>${esc(t(endKeys(sub.id)[0]))}</span><span>${esc(t(endKeys(sub.id)[1]))}</span></div>
                </div>`).join("")}
            </div>` : ""}
          </div>`).join("")}
      </div>
      ${full
        ? `<p class="small sub-note">${esc(t("subaxes_caption"))}</p>`
        : `<div class="sub-locked"><h3>${esc(t("subaxes_title"))}</h3><p>${esc(t("subaxes_locked", { n: DATA.subaxes.length, m: allIds().length }))}</p>
            ${state.kind === "short" ? `<div class="btn-row"><button class="btn" data-action="continue">${esc(t("continue_test", { n: allIds().length }))}</button></div>` : ""}</div>`}`;
    view.appendChild(dims);
    const drawCharts = () => {
      const ps = partiesFor(partyBasis), subPs = subPartiesFor(partyBasis);
      comp.querySelectorAll(".compass[data-x]").forEach((fig) => {
        fig.innerHTML = "";
        drawCompass(fig, you, ps, { x: fig.dataset.x, y: fig.dataset.y });
      });
      dims.querySelectorAll(".strip-plot").forEach((el) => { el.innerHTML = ""; });
      dims.querySelectorAll(".strip-plot[data-axis]").forEach((el) => drawStrip(el, el.dataset.axis, you, ps, t("web_axis_" + el.dataset.axis)));
      dims.querySelectorAll(".strip-plot[data-sub]").forEach((el) => drawStrip(el, el.dataset.sub, subYou, subPs, subLabel(el.dataset.sub)));
    };
    drawCharts();
    const toggle = comp.querySelector(".basis-input");
    if (toggle) toggle.addEventListener("change", () => { partyBasis = toggle.checked ? "full" : "same"; drawCharts(); });

    // 4. Group details
    const scoreOf = Object.fromEntries(ranking.map((r) => [r.code, r.score]));
    const groups = document.createElement("section");
    groups.className = "section";
    groups.innerHTML = `
      <div class="section-head"><h2 class="section-title">${esc(lt("details_title"))}</h2></div>
      <div class="groups">
        ${ranking.map((r) => {
          const d = partyInfo(r.code);
          const url = landscape().parties.find((p) => p.code === r.code).url;
          const facts = [
            [lt("leader_label"), d.leader], [t("founded_label"), d.founded], [t("spectrum_label"), d.spectrum],
            [t("ideologies_label"), d.ideologies], [t("priorities_label"), d.priorities],
          ].filter(([, v]) => v);
          return `
          <details class="group">
            <summary>
              <span class="swatch" style="background:${partyColor(r.code)}"></span>
              <span><span class="group-code">${esc(r.code)}</span><span class="group-full">${esc(d.name || "")}</span></span>
              <span class="group-pct">${pctR(scoreOf[r.code])}</span>
            </summary>
            <div class="group-body">
              <p>${esc(d.description || "")}</p>
              <dl class="facts">${facts.map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join("")}</dl>
              <div class="links">
                ${url ? `<a href="${esc(url)}" target="_blank" rel="noopener">${esc(t("official_site"))} ↗</a>` : ""}
                ${d.program_url ? `<a href="${esc(d.program_url)}" target="_blank" rel="noopener">${esc(t("program_link"))} ↗</a>` : ""}
                ${d.wiki_url ? `<a href="${esc(d.wiki_url)}" target="_blank" rel="noopener">${esc(t("wiki_link"))} ↗</a>` : ""}
              </div>
            </div>
          </details>`;
        }).join("")}
      </div>`;
    view.appendChild(groups);

    // 5. Share + restart
    const shareText = tie
      ? t("share_text_tie", { party: listText(leaders), affinity: pctR(top.score) })
      : t("share_text", { party: top.code, affinity: pctR(top.score) });
    const pageUrl = location.href.split("#")[0];
    const enc = encodeURIComponent;
    const share = document.createElement("section");
    share.className = "section";
    share.innerHTML = `
      <div class="share">
        <div class="share-layout">
        <div class="share-main">
        <h2>${esc(t("share_title"))}</h2>
        <p class="share-text" id="share-text">${esc(shareText)}\n\n${esc(pageUrl)}</p>
        <div class="btn-row">
          <button type="button" class="copy" data-action="copy">${esc(t("web_copy_result"))}</button>
          <a href="https://twitter.com/intent/tweet?text=${enc(shareText)}&url=${enc(pageUrl)}&hashtags=${enc(lt("hashtags"))}" target="_blank" rel="noopener">X</a>
          <a href="https://wa.me/?text=${enc(shareText + "\n\n" + pageUrl)}" target="_blank" rel="noopener">WhatsApp</a>
          <a href="https://www.facebook.com/sharer/sharer.php?u=${enc(pageUrl)}" target="_blank" rel="noopener">Facebook</a>
          <a href="mailto:?subject=${enc(t("share_email_subject"))}&body=${enc(shareText + "\n\n" + pageUrl)}">Email</a>
        </div>
        <div class="btn-row share-image-row">
          <button type="button" class="image-btn" data-share-image="download">⤓ ${esc(t("web_share_download"))}</button>
          <button type="button" class="image-btn" data-share-image="share" hidden>${esc(t("web_share_image"))}</button>
        </div>
        <p class="share-status" id="share-status" role="status"></p>
        </div>
        <figure class="share-preview is-loading">
          <a class="share-preview-link" target="_blank" rel="noopener" aria-label="${esc(t("web_share_preview_alt"))}">
            <img class="share-preview-img" alt="${esc(t("web_share_preview_alt"))}" width="1080" height="1920"></a>
          <figcaption>${esc(t("web_share_preview_caption"))}</figcaption>
        </figure>
        </div>
      </div>
      <div class="btn-row"><button class="btn" data-action="restart">↺ ${esc(t("restart"))}</button></div>`;
    view.appendChild(share);

    // Shareable image: drawn in the browser from the results on screen; nothing is sent anywhere.
    const eu = DATA.landscapes.find((l) => l.id === "eu");
    const pctOf = (list) => {
      const dec = list.some((r, i) => i && r.dist !== list[i - 1].dist && Math.round(r.score * 100) === Math.round(list[i - 1].score * 100)) ? 1 : 0;
      return (x) => `${(x * 100).toFixed(dec)}%`;
    };
    const colorIn = (L, code) => (L.parties.find((p) => p.code === code) || {}).color || UNAFFILIATED_COLOR;
    // On the card: the code where people know the party by it (PS, PAN, FDP), otherwise its usual name.
    const labelIn = (L, code) => (L.parties.find((p) => p.code === code) || {}).label || code;
    const topOf = (L, list) => { const f = pctOf(list); return list.slice(0, 3).map((r) => ({ code: r.code, pct: f(r.score), color: colorIn(L, r.code), name: labelIn(L, r.code) })); };
    const imageData = () => {
      const L = landscape();
      const top = topOf(L, ranking);
      const ps = partiesFor(partyBasis), subPs = subPartiesFor(partyBasis);
      const topCodes = top.map((p) => p.code);
      const pick = (list) => topCodes.map((code) => list.find((p) => p.code === code)).filter(Boolean);
      const line = (key, youV, parties) => ({ left: t(endKeys(key)[0]), right: t(endKeys(key)[1]),
        you: youV === null || youV === undefined ? null : shown(key, youV),
        marks: parties.map((p) => ({ color: p.color, v: p[key] === null || p[key] === undefined ? null : shown(key, p[key]) })) });
      return {
        headline: t(leaders.length > 1 ? "web_img_headline_tie" : "web_img_headline", { party: listText(leaders) }),
        me: t("web_img_me"),
        title: lt("short_name"),
        national: top,
        europe: state.landscape === "eu" || !eu ? null : { title: textOf(eu, "short_name"), top: topOf(eu, affinity(answers, eu)) },
        compass: { you, parties: ps.map((p) => ({ ...p, top: topCodes.includes(p.code) })) },
        profileTitle: full ? t("subaxes_title") : t("web_dimensions_title"),
        groups: AXES.map((a) => ({ title: t("web_axis_" + a),
          lines: full ? DATA.subaxes.filter((sub) => subAxis(sub) === a).map((sub) => line(sub.id, subYou[sub.id], pick(subPs)))
            : [line(a, you[a], pick(ps))] })),
        note: full ? "" : t("web_img_full_test", { n: DATA.subaxes.length }),
        url: (location.host + location.pathname).replace(/index\.html$/, "").replace(/\/$/, ""),
        cta: t("web_img_cta"),
      };
    };
    const status = share.querySelector("#share-status");
    const fileName = `votimeter-${state.landscape}.png`;
    const shareBtn = share.querySelector('[data-share-image="share"]');
    try {
      shareBtn.hidden = !(navigator.canShare && navigator.canShare({ files: [new File([""], fileName, { type: "image/png" })] }));
    } catch (e) { shareBtn.hidden = true; }
    // Preview: drawn once when the results load, redrawn if the party positions change; the
    // buttons reuse it (sharing right away also keeps phones from rejecting a delayed share).
    let cached = null, previewUrl = "";
    const figure = share.querySelector(".share-preview");
    const refreshPreview = async () => {
      cached = null;
      figure.classList.add("is-loading");
      try {
        const blob = await shareImageBlob(imageData());
        cached = blob;
        if (previewUrl) URL.revokeObjectURL(previewUrl);
        previewUrl = URL.createObjectURL(blob);
        share.querySelector(".share-preview-img").src = previewUrl;
        share.querySelector(".share-preview-link").href = previewUrl;
        figure.classList.remove("is-loading");
      } catch (e) { figure.hidden = true; }
    };
    refreshPreview();
    if (toggle) toggle.addEventListener("change", refreshPreview);
    share.querySelectorAll("[data-share-image]").forEach((btn) => btn.addEventListener("click", async () => {
      status.textContent = cached ? "" : t("web_share_preparing");
      try {
        const blob = cached || await shareImageBlob(imageData());
        if (btn.dataset.shareImage === "share") {
          await navigator.share({ files: [new File([blob], fileName, { type: "image/png" })], text: `${shareText}\n\n${pageUrl}` });
          status.textContent = "";
        } else {
          const a = document.createElement("a");
          a.href = URL.createObjectURL(blob);
          a.download = fileName;
          document.body.appendChild(a);
          a.click();
          setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
          status.textContent = t("web_share_saved");
        }
      } catch (e) {
        status.textContent = e && e.name === "AbortError" ? "" : t("web_copy_failed");
      }
    }));
  }

  // ------------------------------------------------------------ share image
  const IMG = { W: 1080, H: 1920, M: 60, bg: "#0B1330", panel: "#121C40", rule: "#26315A", ink: "#EEF1F8", ink2: "#BAC1D6", muted: "#8A93AE", gold: "#F7C531" };
  const FONT = "Archivo, 'Helvetica Neue', Arial, sans-serif";

  // Fit a name in maxW: largest single line down to 72% of the size, then wrapped lines (two, or three in
  // the top row), then an ellipsis as a last resort.
  function fitName(name, maxW, r, setFont) {
    const ctx = fitName.ctx || (fitName.ctx = document.createElement("canvas").getContext("2d"));
    const width = (str, sz) => { setFont.call(null, sz); ctx.font = fitName.font(sz, r.weight); return ctx.measureText(str).width; };
    for (let sz = r.size; sz >= Math.round(r.size * 0.72); sz--) if (width(name, sz) <= maxW) return { size: sz, lines: [name] };
    const words = name.split(/\s+/);
    const wrap = (sz) => {
      const lines = [""];
      for (const w of words) {
        const cand = lines[lines.length - 1] ? `${lines[lines.length - 1]} ${w}` : w;
        if (width(cand, sz) <= maxW || !lines[lines.length - 1]) lines[lines.length - 1] = cand;
        else lines.push(w);
      }
      return lines;
    };
    for (let sz = r.two; sz >= r.min; sz--) {
      const lines = wrap(sz);
      if (lines.length <= (r.lines || 2) && lines.every((ln) => width(ln, sz) <= maxW)) return { size: sz, lines };
    }
    const lines = wrap(r.min), keep = (r.lines || 2) - 1;
    const rest = lines.slice(keep).join(" ");
    let last = rest;
    while (last.length > 2 && width(last + "…", r.min) > maxW) last = last.slice(0, -1);
    return { size: r.min, lines: [...lines.slice(0, keep), last + (last !== rest ? "…" : "")].filter(Boolean) };
  }
  fitName.font = (sz, weight) => `${weight} ${sz}px ${FONT}`;

  async function shareImageBlob(d) {
    try { await Promise.all(["400", "600", "800"].map((w) => document.fonts.load(`${w} 32px Archivo`))); } catch (e) { /* fall back to system fonts */ }
    const c = document.createElement("canvas");
    c.width = IMG.W; c.height = IMG.H;
    drawShareImage(c.getContext("2d"), d);
    return new Promise((resolve, reject) => c.toBlob((b) => (b ? resolve(b) : reject(new Error("canvas"))), "image/png"));
  }

  function drawShareImage(ctx, d) {
    const { W, H, M } = IMG;
    const font = (size, weight = 400) => { ctx.font = `${weight} ${size}px ${FONT}`; };
    const text = (str, x, y, { size = 28, weight = 400, color = IMG.ink, align = "left", max = 0, caps = false, min = 0.6 } = {}) => {
      let s = caps ? String(str).toLocaleUpperCase(state.lang) : String(str);
      let sz = size;
      font(sz, weight);
      if (max) {
        while (ctx.measureText(s).width > max && sz > Math.round(size * min)) { sz -= 1; font(sz, weight); }
        while (ctx.measureText(s).width > max && s.length > 2) s = s.slice(0, -2) + "…";
      }
      ctx.fillStyle = color; ctx.textAlign = align; ctx.textBaseline = "alphabetic";
      ctx.fillText(s, x, y);
      return ctx.measureText(s).width;
    };
    const rrect = (x, y, w, h, r, fill) => { ctx.beginPath(); ctx.roundRect(x, y, w, h, r); ctx.fillStyle = fill; ctx.fill(); };
    const dot = (x, y, r, color, alpha = 1) => {
      ctx.globalAlpha = alpha; ctx.beginPath(); ctx.arc(x, y, r, 0, Math.PI * 2); ctx.fillStyle = color; ctx.fill();
      ctx.lineWidth = 2; ctx.strokeStyle = "rgba(238, 241, 248, 0.55)"; ctx.stroke(); ctx.globalAlpha = 1; // light ring: dark party colours stay visible
    };
    const tri = (x, y, r) => {
      ctx.beginPath(); ctx.moveTo(x, y - r); ctx.lineTo(x + r * 0.9, y + r * 0.6); ctx.lineTo(x - r * 0.9, y + r * 0.6); ctx.closePath();
      ctx.fillStyle = IMG.gold; ctx.fill(); ctx.lineWidth = 2; ctx.strokeStyle = IMG.bg; ctx.stroke();
    };

    ctx.fillStyle = IMG.bg; ctx.fillRect(0, 0, W, H);
    // Oversized, faint logo watermark (bottom left, partly cropped)
    ctx.save(); ctx.globalAlpha = 0.045; ctx.strokeStyle = IMG.ink; ctx.lineCap = "round"; ctx.lineWidth = 110;
    ctx.beginPath(); ctx.arc(150, 1640, 760, Math.PI, 2 * Math.PI); ctx.stroke();
    ctx.beginPath(); ctx.arc(150, 1640, 400, Math.PI, 2 * Math.PI); ctx.stroke();
    ctx.fillStyle = IMG.gold; ctx.globalAlpha = 0.06; ctx.beginPath(); ctx.arc(150, 1640, 90, 0, 2 * Math.PI); ctx.fill();
    ctx.restore();
    // A parliament of gold seats in the top-right corner, partly cropped
    ctx.save(); ctx.fillStyle = IMG.gold;
    const hx = W - 70, hy = 300;
    for (let r = 150, row = 0; r <= 390; r += 34, row++) {
      const n = Math.round((Math.PI * r) / 30);
      for (let k = 0; k <= n; k++) {
        const a = Math.PI + (k / n) * Math.PI, x = hx + r * Math.cos(a), y = hy + r * Math.sin(a);
        if (x > W + 12 || y < -12) continue;
        ctx.globalAlpha = 0.035 + 0.035 * (1 - row / 8);
        ctx.beginPath(); ctx.arc(x, y, 9, 0, 2 * Math.PI); ctx.fill();
      }
    }
    ctx.restore();

    // Header: wordmark and landscape
    ctx.lineWidth = 5; ctx.strokeStyle = IMG.ink; ctx.lineCap = "round";
    ctx.beginPath(); ctx.arc(M + 26, 104, 24, Math.PI, 0); ctx.stroke();
    ctx.beginPath(); ctx.arc(M + 26, 104, 12, Math.PI, 0); ctx.stroke();
    dot(M + 26, 104, 5, IMG.gold);
    ctx.letterSpacing = "4px";
    text("VOTIMETER", M + 66, 104, { size: 34, weight: 800 });
    ctx.letterSpacing = "0px";
    text(d.title, W - M, 104, { size: 30, weight: 600, color: IMG.ink2, align: "right", max: 460 });

    // Headline
    text(d.headline, M, 220, { size: 58, weight: 800, max: W - 2 * M });

    // Closest parties: national (and European)
    const panelTop = 260, panelH = 300;
    const panels = d.europe ? [{ title: d.title, top: d.national }, { title: d.europe.title, top: d.europe.top }] : [{ title: d.title, top: d.national }];
    const pw = (W - 2 * M - (panels.length - 1) * 30) / panels.length;
    panels.forEach((pan, i) => {
      const x = M + i * (pw + 30);
      rrect(x, panelTop, pw, panelH, 22, IMG.panel);
      text(pan.title, x + 28, panelTop + 50, { size: 22, weight: 600, color: IMG.muted, caps: true, max: pw - 56 });
      // Full party names, sized to the space: one line if it fits, otherwise two lines at a smaller size.
      const rows = [{ top: panelTop + 76, h: 84, size: 44, two: 34, min: 18, weight: 800, lines: 3 },
        { top: panelTop + 168, h: 58, size: 30, two: 24, min: 16, weight: 600 },
        { top: panelTop + 230, h: 58, size: 30, two: 24, min: 16, weight: 600 }];
      pan.top.forEach((p, j) => {
        const r = rows[j], mid = r.top + r.h / 2;
        dot(x + 40, mid, j === 0 ? 14 : 11, p.color);
        const pctW = text(p.pct, x + pw - 28, mid + r.size * 0.35, { size: r.size, weight: 600, align: "right" });
        const maxW = pw - 66 - 28 - pctW - 18;
        const fit = fitName(p.name || p.code, maxW, r, (sz) => font(sz, r.weight));
        const lh = fit.size * 1.12, y0 = mid - (fit.lines.length * lh) / 2 + fit.size * 0.86;
        fit.lines.forEach((ln, k) => text(ln, x + 66, y0 + k * lh, { size: fit.size, weight: r.weight }));
      });
    });

    // Two compasses: economic × social and political × international
    const cTop = 590, cH = 540;
    rrect(M, cTop, W - 2 * M, cH, 22, IMG.panel);
    text(t("compass_title"), M + 28, cTop + 50, { size: 22, weight: 600, color: IMG.muted, caps: true });
    const chart = (x0, ax, ay) => {
      const S = 350, y0 = cTop + 92, half = (W - 2 * M) / 2;
      const X = (v) => x0 + ((v + 1.1) / 2.2) * S, Y = (v) => y0 + ((1.1 - v) / 2.2) * S;
      ctx.strokeStyle = IMG.rule; ctx.lineWidth = 2; ctx.strokeRect(x0, y0, S, S);
      ctx.setLineDash([6, 8]); ctx.beginPath(); ctx.moveTo(X(0), y0); ctx.lineTo(X(0), y0 + S); ctx.moveTo(x0, Y(0)); ctx.lineTo(x0 + S, Y(0)); ctx.stroke(); ctx.setLineDash([]);
      const end = { size: 18, weight: 600, color: IMG.muted, caps: true, max: S / 2 - 8 };
      text(t(endKeys(ax)[0]), x0, y0 + S + 32, end);
      text(t(endKeys(ax)[1]), x0 + S, y0 + S + 32, { ...end, align: "right" });
      ctx.save(); ctx.translate(x0 - 18, y0); ctx.rotate(-Math.PI / 2);
      text(t(AXIS_ENDS[ay][1]), 0, 0, { ...end, align: "right" });
      text(t(AXIS_ENDS[ay][0]), -S, 0, end);
      ctx.restore();
      const px = (o) => X(shown(ax, o[ax])), py = (o) => Y(o[ay]);
      const placed = [];
      const overlap = (b) => placed.reduce((sum, o) => {
        const dx = Math.min(b.x + b.w, o.x + o.w) - Math.max(b.x, o.x), dy = Math.min(b.y + b.h, o.y + o.h) - Math.max(b.y, o.y);
        return sum + (dx > 0 && dy > 0 ? dx * dy : 0);
      }, 0);
      const ok = (o) => o[ax] !== null && o[ax] !== undefined && o[ay] !== null && o[ay] !== undefined;
      const parties = d.compass.parties.filter(ok);
      const youOk = ok(d.compass.you);
      parties.forEach((p) => placed.push({ x: px(p) - 8, y: py(p) - 8, w: 16, h: 16 }));
      if (youOk) placed.push({ x: px(d.compass.you) - 13, y: py(d.compass.you) - 13, w: 26, h: 26 });
      parties.filter((p) => !p.top).forEach((p) => dot(px(p), py(p), 6, p.color, 0.7));
      parties.filter((p) => p.top).forEach((p) => dot(px(p), py(p), 11, p.color));
      const label = (str, x, y, size, weight, color, optional) => {
        font(size, weight);
        const w = ctx.measureText(str).width + 4, h = size;
        // right, left, above, below, the diagonals, then a second ring further out
        const boxes = [[x + 13, y - h / 2], [x - 13 - w, y - h / 2], [x - w / 2, y - 15 - h], [x - w / 2, y + 13],
          [x + 10, y - 10 - h], [x + 10, y + 10], [x - 10 - w, y - 10 - h], [x - 10 - w, y + 10],
          [x + 34, y - h / 2], [x - 34 - w, y - h / 2], [x - w / 2, y - 36 - h], [x - w / 2, y + 34],
          [x + 28, y + 24], [x + 28, y - 24 - h]]
          .map(([bx, by]) => ({ x: bx, y: by, w, h }))
          .filter((b) => b.x >= x0 - 4 && b.x + b.w <= x0 + S + (half - S) / 2 && b.y >= cTop + 62 && b.y + b.h <= y0 + S + 6);
        let box = boxes.find((b) => overlap(b) === 0);
        if (!box && !optional) box = boxes.reduce((best, b) => (overlap(b) < overlap(best) ? b : best), boxes[0]);
        if (!box) return;
        placed.push(box);
        text(str, box.x, box.y + h * 0.82, { size, weight, color });
      };
      if (youOk) { tri(px(d.compass.you), py(d.compass.you), 15); label(d.me, px(d.compass.you), py(d.compass.you), 22, 800, IMG.gold); }
      parties.filter((p) => p.top).forEach((p) => label(p.code, px(p), py(p), 21, 800, IMG.ink));
      parties.filter((p) => !p.top).forEach((p) => label(p.code, px(p), py(p), 15, 600, IMG.muted, true));
    };
    chart(M + 74, "economic", "social");
    chart(M + (W - 2 * M) / 2 + 74, "liberal", "international");

    // Detailed profile: one line per axis, the user and the three closest parties
    const pTop = 1160;
    rrect(M, pTop, W - 2 * M, H - pTop - 90, 22, IMG.panel);
    text(d.profileTitle, M + 28, pTop + 50, { size: 22, weight: 600, color: IMG.muted, caps: true, max: 360 });
    // legend
    let lx = W - M - 28;
    [...d.national].reverse().forEach((p) => {
      const w = text(p.code, lx, pTop + 50, { size: 20, weight: 600, color: IMG.ink2, align: "right", max: 140 });
      dot(lx - w - 14, pTop + 43, 8, p.color); lx -= w + 40;
    });
    const yw = text(d.me, lx, pTop + 50, { size: 20, weight: 800, color: IMG.gold, align: "right" });
    tri(lx - yw - 14, pTop + 44, 10);

    const L0 = M + 250, L1 = W - M - 250;
    const LX = (v) => L0 + ((v + 1) / 2) * (L1 - L0);
    // Spread the lines over the panel: 12 sub-axes after the full test, 4 axes after the short one.
    const nLines = d.groups.reduce((n, g) => n + g.lines.length, 0);
    const headH = 32, avail = (H - 90) - (pTop + 84) - (d.note ? 90 : 40);
    const lineH = Math.max(36, Math.min(110, (avail - d.groups.length * headH) / nLines));
    let y = pTop + 84;
    d.groups.forEach((g) => {
      text(g.title, M + 28, y + 6, { size: 20, weight: 800, color: IMG.gold, caps: true, max: W - 2 * M - 56 });
      y += headH;
      g.lines.forEach((ln) => {
        text(ln.left, L0 - 18, y + 7, { size: 19, color: IMG.ink2, align: "right", max: L0 - M - 46 });
        text(ln.right, L1 + 18, y + 7, { size: 19, color: IMG.ink2, max: W - M - L1 - 46 });
        ctx.strokeStyle = IMG.rule; ctx.lineWidth = 3; ctx.beginPath(); ctx.moveTo(L0, y); ctx.lineTo(L1, y); ctx.stroke();
        ctx.fillStyle = IMG.rule; ctx.fillRect(LX(0) - 1, y - 7, 2, 14);
        // overlapping markers stack vertically, keeping their exact horizontal position
        const marks = ln.marks.filter((m) => m.v !== null).map((m) => ({ x: LX(m.v), color: m.color, you: false }));
        if (ln.you !== null) marks.push({ x: LX(ln.you), you: true });
        const lanes = [0, -12, 12, -24];
        const used = [];
        marks.sort((a, b) => a.x - b.x).forEach((m) => {
          const lane = lanes.find((o) => !used.some((u) => u.lane === o && Math.abs(u.x - m.x) < 20)) ?? 0;
          used.push({ lane, x: m.x }); m.y = y + lane;
        });
        marks.filter((m) => !m.you).forEach((m) => dot(m.x, m.y, 9, m.color));
        marks.filter((m) => m.you).forEach((m) => tri(m.x, m.y, 12));
        y += lineH;
      });
    });
    if (d.note) text(d.note, W / 2, y + 10, { size: 22, color: IMG.muted, align: "center", max: W - 2 * M - 56 });

    // Footer
    text(d.url, M, H - 40, { size: 24, weight: 600, color: IMG.ink2, max: 560 });
    text(d.cta, W - M, H - 40, { size: 24, weight: 600, color: IMG.gold, align: "right", max: 400 });
  }

  // Horizontal axis: drawn like its bar (mirrored axes put the progressive/liberal/internationalist end on the left).
  // Vertical axis: that same end at the top, as the social axis always was.
  function drawCompass(container, you, parties, axes = { x: "economic", y: "social" }) {
    const ax = axes.x, ay = axes.y;
    const hx = (v) => shown(ax, v), vy = (v) => v;
    const W = 460, P = 34, S = W - 2 * P;
    const X = (v) => P + ((v + 1.1) / 2.2) * S;
    const Y = (v) => P + ((1.1 - v) / 2.2) * S;
    const root = svg("svg", { viewBox: `0 0 ${W} ${W}`, role: "img", "aria-label": t("compass_title") });
    svg("rect", { x: P, y: P, width: S, height: S, rx: 8, class: "compass-frame" }, root);
    svg("line", { x1: X(0), x2: X(0), y1: P, y2: P + S, class: "compass-grid" }, root);
    svg("line", { x1: P, x2: P + S, y1: Y(0), y2: Y(0), class: "compass-grid" }, root);
    const label = (txt, x, y, anchor, rotate) => {
      const el = svg("text", { x, y, "text-anchor": anchor, class: "compass-axis-label" }, root);
      if (rotate) el.setAttribute("transform", `rotate(-90 ${x} ${y})`);
      el.textContent = txt;
    };
    label(t(endKeys(ax)[0]), P + 2, P + S + 22, "start");
    label(t(endKeys(ax)[1]), P + S - 2, P + S + 22, "end");
    label(t(AXIS_ENDS[ay][1]), P - 14, P + 4, "end", true);
    label(t(AXIS_ENDS[ay][0]), P - 14, P + S - 4, "start", true);

    // The SVG is attached before labels are placed so each label's real width can be measured.
    container.appendChild(root);
    const placed = [];
    const overlap = (b) => placed.reduce((sum, o) => {
      const dx = Math.min(b.x + b.w, o.x + o.w) - Math.max(b.x, o.x);
      const dy = Math.min(b.y + b.h, o.y + o.h) - Math.max(b.y, o.y);
      return sum + (dx > 0 && dy > 0 ? dx * dy : 0);
    }, 0);
    const addLabel = (txt, x, y, cls) => {
      const el = svg("text", { x: 0, y: 0, class: cls }, root);
      el.textContent = txt;
      let measured = 0;
      try { measured = el.getComputedTextLength(); } catch (e) { /* not rendered */ }
      const w = (measured || txt.length * 8) + 4, h = 14;
      // Right, left, above, below, the four diagonals, then a second lane above and below.
      const candidates = [
        [x + 9, y - h / 2], [x - 9 - w, y - h / 2], [x - w / 2, y - 10 - h], [x - w / 2, y + 10],
        [x + 6, y - 8 - h], [x + 6, y + 8], [x - 6 - w, y - 8 - h], [x - 6 - w, y + 8],
        [x - w / 2, y - 12 - 2 * h], [x - w / 2, y + 12 + h],
      ].map(([bx, by]) => ({ x: bx, y: by, w, h }))
        .filter((b) => b.x >= P - 4 && b.x + b.w <= W && b.y >= 0 && b.y + b.h <= W); // clear of the vertical axis labels
      // First candidate that touches nothing; otherwise the one with the least overlap.
      let box = candidates.find((b) => overlap(b) === 0);
      if (!box) box = candidates.reduce((best, b) => (overlap(b) < overlap(best) ? b : best), candidates[0] || { x: x + 9, y: y - h / 2, w, h });
      placed.push(box);
      el.setAttribute("x", box.x);
      el.setAttribute("y", box.y + 11);
    };
    const px = (o) => X(hx(o[ax])), py = (o) => Y(vy(o[ay]));
    for (const p of parties) placed.push({ x: px(p) - 6, y: py(p) - 6, w: 12, h: 12 });
    const hasYou = you[ax] !== null && you[ax] !== undefined && you[ay] !== null && you[ay] !== undefined;
    if (hasYou) placed.push({ x: px(you) - 9, y: py(you) - 9, w: 18, h: 18 });

    for (const p of parties) {
      const c = svg("circle", { cx: px(p), cy: py(p), r: 6, class: "party-dot" }, root);
      c.style.fill = p.color;
      svg("title", {}, c).textContent = `${p.code}: ${signed(shown(ax, p[ax]))}, ${signed(shown(ay, p[ay]))}`;
    }
    if (hasYou) {
      const yx = px(you), yy = py(you);
      svg("path", { d: `M${yx} ${yy - 10} L${yx + 9} ${yy + 6} L${yx - 9} ${yy + 6} Z`, class: "you-mark" }, root);
      addLabel(t("you"), yx + 3, yy, "you-label");
    }
    for (const p of parties) addLabel(p.code, px(p), py(p), "dot-label");
  }

  function drawStrip(container, axis, you, parties, label) {
    const W = 420, P = 14, mid = 58;
    const X = (v) => P + ((v + 1) / 2) * (W - 2 * P);
    // Label lanes above and below the line; each party takes the first lane where its label fits.
    const lanes = [mid - 12, mid + 24, mid - 28, mid + 40, mid - 44, mid + 56];
    const laneEnd = lanes.map(() => -Infinity);
    const val = (v) => shown(axis, v);
    const labels = [...parties].sort((a, b) => val(a[axis]) - val(b[axis])).map((p) => {
      const x = X(val(p[axis])), w = p.code.length * 7.8 + 10;
      let lane = lanes.findIndex((_, i) => x - w / 2 > laneEnd[i]);
      if (lane < 0) lane = 0;
      laneEnd[lane] = x + w / 2;
      return { p, x, y: lanes[lane] };
    });
    const top = Math.min(...labels.map((l) => l.y)) - 14;
    const bottom = Math.max(mid + 16, ...labels.map((l) => l.y + 6));
    const root = svg("svg", { viewBox: `0 ${top} ${W} ${bottom - top}`, role: "img", "aria-label": label });
    svg("line", { x1: P, x2: W - P, y1: mid, y2: mid, class: "strip-line" }, root);
    for (const { p, x, y } of labels) {
      if (Math.abs(y - mid) > 20) svg("line", { x1: x, x2: x, y1: mid, y2: y < mid ? y + 3 : y - 11, class: "strip-line", "stroke-width": 1 }, root);
      const c = svg("circle", { cx: x, cy: mid, r: 6, class: "party-dot" }, root);
      c.style.fill = p.color;
      svg("title", {}, c).textContent = `${p.code}: ${signed(val(p[axis]))}`;
      const tx = svg("text", { x, y, "text-anchor": "middle", class: "dot-label" }, root);
      tx.textContent = p.code;
    }
    if (you[axis] !== null && you[axis] !== undefined) {
      const x = X(val(you[axis]));
      svg("line", { x1: x, x2: x, y1: top + 4, y2: bottom - 4, class: "you-rule" }, root);
      svg("path", { d: `M${x} ${mid - 9} L${x + 9} ${mid + 7} L${x - 9} ${mid + 7} Z`, class: "you-mark" }, root);
    }
    container.appendChild(root);
  }

  function copyResult() {
    const status = document.getElementById("share-status");
    const text = document.getElementById("share-text").textContent;
    const fallback = () => {
      const range = document.createRange();
      range.selectNodeContents(document.getElementById("share-text"));
      const sel = window.getSelection();
      sel.removeAllRanges();
      sel.addRange(range);
      status.textContent = t("web_copy_failed");
    };
    try {
      navigator.clipboard.writeText(text).then(() => (status.textContent = t("web_copied")), fallback);
    } catch (e) {
      fallback();
    }
  }

  function restart() {
    state.mode = "intro";
    state.answers = {};
    state.sequence = [];
    state.idx = 0;
    resumable = false;
    render();
    focusView();
  }

  // ------------------------------------------------------------------ events
  document.addEventListener("click", (e) => {
    const el = e.target.closest("button, a[data-action]");
    if (!el) return;
    if (el.dataset.landscape) { state.landscape = el.dataset.landscape; return render(); }
    if (el.dataset.answer !== undefined) return answer(Number(el.dataset.answer));
    const action = el.dataset.action;
    if (!action) return;
    if (el.tagName === "A") e.preventDefault();
    ({
      home: () => { state.mode = "intro"; resumable = Object.keys(state.answers).length > 0; render(); },
      "start-short": () => startTest("short"),
      "start-full": () => startTest("full"),
      resume: () => { resumable = false; state.mode = state.mode === "intro" ? state._last || "quiz" : state.mode; render(); focusView(); },
      skip: () => answer(null),
      back,
      "see-results": () => { state.mode = "results"; render(); focusView(); },
      continue: continueFull,
      "change-parliament": () => {
        // Point at the Parliament menu: scroll up, focus it, highlight it briefly, open it where the browser allows.
        const sel = document.getElementById("landscape-select");
        window.scrollTo({ top: 0, behavior: "smooth" });
        sel.focus({ preventScroll: true });
        const field = sel.closest(".switch-field");
        field.classList.remove("is-pointed"); void field.offsetWidth; field.classList.add("is-pointed");
        setTimeout(() => field.classList.remove("is-pointed"), 2400);
        try { if (sel.showPicker) sel.showPicker(); } catch (e) { /* not allowed here: focus and highlight are enough */ }
      },
      "answer-more": () => {
        const i = state.sequence.findIndex((id) => state.answers[id] === undefined);
        state.idx = i < 0 ? 0 : i;
        state.mode = "quiz";
        render();
        focusView();
      },
      "toggle-sub": () => {
        const open = el.getAttribute("aria-expanded") !== "true";
        el.setAttribute("aria-expanded", String(open));
        el.querySelector(".chev").textContent = open ? "▾" : "▸";
        document.getElementById(el.getAttribute("aria-controls")).hidden = !open;
      },
      copy: copyResult,
      restart,
    }[action] || (() => {}))();
  });

  document.addEventListener("change", (e) => {
    if (e.target.id === "landscape-select") { state.landscape = e.target.value; render(); }
    if (e.target.id === "lang-select") { state.lang = e.target.value; render(); }
  });

  document.addEventListener("keydown", (e) => {
    if (state.mode !== "quiz" || e.metaKey || e.ctrlKey || e.altKey) return;
    if (e.target.closest && e.target.closest("input, textarea, select")) return;
    if (/^[1-5]$/.test(e.key)) { e.preventDefault(); answer(VALUES[Number(e.key) - 1]); }
    else if (e.key === "s" || e.key === "S") { e.preventDefault(); answer(null); }
    else if (e.key === "ArrowLeft" || e.key === "Backspace") { e.preventDefault(); back(); }
  });

  // -------------------------------------------------------------------- boot
  function boot(data) {
    DATA = data;
    DATA.questions.forEach((q, i) => (qIndex[q.id] = i));
    const langs = Object.keys(DATA.languages);
    const lands = DATA.landscapes.map((l) => l.id);
    const saved = restore();
    const url = readUrl();
    const pick = (value, options, fallback) => (options.includes(value) ? value : fallback);
    state.lang = pick(url.lang, langs, pick(saved && saved.lang, langs, DATA.defaults.lang));
    state.landscape = pick(url.landscape, lands, pick(saved && saved.landscape, lands, DATA.defaults.landscape));
    if (saved && saved.answers && Array.isArray(saved.sequence)) {
      const known = new Set(allIds());
      state.answers = Object.fromEntries(Object.entries(saved.answers).filter(([id, v]) => known.has(id) && VALUES.includes(v)));
      state.sequence = saved.sequence.filter((id) => known.has(id));
      state.idx = Math.min(Number(saved.idx) || 0, state.sequence.length);
      state.kind = saved.kind === "short" ? "short" : "full";
      state._last = ["quiz", "midpoint", "results"].includes(saved.mode) ? saved.mode : saved._last;
      resumable = Object.keys(state.answers).length > 0 && !!state._last;
    }
    state.mode = "intro";
    render();
  }

  fetch(`data.json?v=${encodeURIComponent(BUILD)}`)
    .then((r) => {
      if (!r.ok) throw new Error(`data.json: HTTP ${r.status}`);
      return r.json();
    })
    .then(boot)
    .catch((err) => {
      view.innerHTML = `<p class="loading">Could not load the quiz data (${esc(err.message)}). If you opened index.html directly from disk, serve the folder instead: <code>python -m http.server -d web</code>.</p>`;
    });
})();
