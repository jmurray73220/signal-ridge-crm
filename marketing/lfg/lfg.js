// LFG: race training tool, hidden behind "lfg" on the marketing site.
// Anyone can view any race. Each race has its own 6-digit PIN, set when the
// race is created; editing a race asks for that PIN. API: /api/training
// (crm/server/src/routes/training.ts). Plan builder lives in builder.js.

(function () {
  'use strict';

  var API = '/api/training';
  var FEELS = ['Rough', 'Heavy', 'OK', 'Good', 'Flying'];
  var DOW = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
  var DOW_LONG = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
  var MON = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
  var DISTANCES = [[26.2, 'Marathon'], [13.1, 'Half marathon'], [6.2, '10K'], [3.1, '5K']];

  var state = {
    view: null,     // 'list' | 'race'
    races: [],
    race: null,     // current race (with days)
    days: [],
    byDate: {},
    today: todayStr(),
    viewWeek: 0,
    sheet: null,    // { type: 'day'|'race'|'new'|'builder', date? }
  };

  // ─── Utilities ──────────────────────────────────────────────────────

  function $(sel, root) { return (root || document).querySelector(sel); }
  function $all(sel, root) { return Array.prototype.slice.call((root || document).querySelectorAll(sel)); }

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function todayStr() {
    // ?today=YYYY-MM-DD lets you preview any point in a cycle.
    var q = new URLSearchParams(location.search).get('today');
    if (q && /^\d{4}-\d{2}-\d{2}$/.test(q)) return q;
    return ymd(new Date());
  }

  function pad2(n) { return (n < 10 ? '0' : '') + n; }
  function ymd(d) { return d.getFullYear() + '-' + pad2(d.getMonth() + 1) + '-' + pad2(d.getDate()); }
  function parse(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function diffDays(a, b) { return Math.round((parse(b) - parse(a)) / 86400000); }
  function addDays(s, n) { var d = parse(s); d.setDate(d.getDate() + n); return ymd(d); }
  function mondayOf(s) { var d = parse(s); d.setDate(d.getDate() - ((d.getDay() + 6) % 7)); return ymd(d); }

  function fmtMiles(n) { return n == null ? '' : (Math.round(n * 10) / 10).toString(); }
  function fmtShort(s) { var d = parse(s); return MON[d.getMonth()] + ' ' + d.getDate(); }
  function fmtLong(s) { var d = parse(s); return DOW[d.getDay()] + ', ' + MON[d.getMonth()] + ' ' + d.getDate() + ', ' + d.getFullYear(); }

  function fmtDuration(sec) {
    if (!sec) return '';
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + pad2(m) : m) + ':' + pad2(s);
  }

  function fmtPace(sec, miles) {
    if (!sec || !miles) return '';
    var p = Math.round(sec / miles);
    return Math.floor(p / 60) + ':' + pad2(p % 60) + '/mi';
  }

  function distanceLabel(mi) {
    for (var i = 0; i < DISTANCES.length; i++) if (Math.abs(DISTANCES[i][0] - mi) < 0.05) return DISTANCES[i][1];
    return fmtMiles(mi) + ' mi';
  }

  function initials(name) {
    var w = String(name || '').replace(/[^A-Za-z0-9 ]/g, ' ').split(/\s+/).filter(Boolean);
    return ((w[0] || '?').charAt(0) + (w[1] ? w[1].charAt(0) : '')).toUpperCase();
  }

  /** Keep ?today= when moving between pages (preview mode). */
  function href(raceId) {
    var p = new URLSearchParams();
    if (raceId) p.set('race', raceId);
    var t = new URLSearchParams(location.search).get('today');
    if (t) p.set('today', t);
    var q = p.toString();
    return '/lfg/' + (q ? '?' + q : '');
  }

  function logoUrl(race) {
    return API + '/races/' + encodeURIComponent(race.id) + '/logo?v=' + encodeURIComponent(race.logo.updatedAt || '');
  }

  // ─── Plan model ─────────────────────────────────────────────────────

  function race() { return state.race; }
  function startDate() { return state.days.length ? state.days[0].date : state.today; }
  function numWeeks() { return Math.ceil(state.days.length / 7); }

  function weekOf(date) {
    var w = Math.floor(diffDays(startDate(), date) / 7);
    return Math.max(0, Math.min(numWeeks() - 1, w));
  }

  function weekDays(w) { return state.days.slice(w * 7, w * 7 + 7); }

  function isRest(d) { return d.plannedMiles == null && !d.workout && !d.notes && !d.coachNotes; }
  function isLogged(d) { return d.actualMiles != null; }
  function isRace(d) { return d.date === race().raceDate; }

  /** True once there's anything planned besides the race itself. */
  function hasPlan() {
    return state.days.some(function (d) { return !isRace(d) && !isRest(d); });
  }

  function status(d) {
    if (isLogged(d)) return 'done';
    if (d.date === state.today) return isRest(d) ? 'rest' : 'today';
    if (isRest(d)) return 'rest';
    if (d.date < state.today) return 'missed';
    return 'upcoming';
  }

  function sum(list, key) {
    return list.reduce(function (a, d) { return a + (d[key] || 0); }, 0);
  }

  function dayTitle(d) {
    if (isRace(d)) return race().name;
    if (d.plannedMiles != null) return fmtMiles(d.plannedMiles) + ' mi';
    if (isRest(d)) return 'Rest';
    return 'Workout';
  }

  function daySub(d) {
    if (isRace(d)) return fmtMiles(race().distance) + ' mi · race day';
    var bits = [];
    if (d.workout) bits.push(d.workout);
    if (d.notes) bits.push(d.notes);
    if (!bits.length && d.coachNotes) bits.push(d.coachNotes);
    if (d.plannedMiles == null && !isRest(d)) bits.unshift('miles TBD');
    return bits.join(' · ');
  }

  function nextRunAfter(date) {
    for (var i = 0; i < state.days.length; i++) {
      var d = state.days[i];
      if (d.date > date && !isRest(d)) return d;
    }
    return null;
  }

  // ─── API ────────────────────────────────────────────────────────────

  function api(path, opts) {
    opts = opts || {};
    return fetch(API + path, {
      method: opts.method || 'GET',
      credentials: 'same-origin',
      headers: opts.body ? { 'Content-Type': 'application/json' } : undefined,
      body: opts.body ? JSON.stringify(opts.body) : undefined,
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (data) {
        if (!r.ok) { var e = new Error(data.error || 'Request failed'); e.status = r.status; e.data = data; throw e; }
        return data;
      });
    });
  }

  function raceApi(path, opts) { return api('/races/' + encodeURIComponent(race().id) + (path || ''), opts); }

  function setRace(r, keepWeek) {
    state.race = r;
    state.days = r.days || [];
    state.byDate = {};
    state.days.forEach(function (d) { state.byDate[d.date] = d; });
    if (!keepWeek) state.viewWeek = weekOf(state.today);
    state.viewWeek = Math.max(0, Math.min(numWeeks() - 1, state.viewWeek));
  }

  /** Optimistic day patch; rolls back and re-prompts for the PIN on 401. */
  function savePatch(date, patch) {
    var d = state.byDate[date];
    var before = Object.assign({}, d);
    Object.assign(d, patch);
    if ('actualMiles' in patch) d.loggedAt = patch.actualMiles == null ? null : (d.loggedAt || new Date().toISOString());
    renderRace();
    return raceApi('/days/' + date, { method: 'PATCH', body: patch }).then(function (res) {
      Object.assign(d, res.day);
      renderRace();
      return before;
    }).catch(function (err) {
      Object.assign(d, before);
      renderRace();
      if (err.status === 401) {
        race().canEdit = false;
        renderLock();
        withEdit(function () { savePatch(date, patch); });
      } else {
        toast('Couldn’t save: ' + err.message);
      }
      throw err;
    });
  }

  /** Any race-level write: on 401 re-prompt, otherwise toast. */
  function raceWrite(path, opts) {
    return raceApi(path, opts).catch(function (err) {
      if (err.status === 401) { race().canEdit = false; renderLock(); toast('Locked. Enter the PIN to save.'); }
      else toast(err.message);
      throw err;
    });
  }

  // ─── Routing ────────────────────────────────────────────────────────

  function currentRaceId() { return new URLSearchParams(location.search).get('race'); }

  function go(raceId) {
    history.pushState(null, '', href(raceId));
    route();
  }

  var loadSeq = 0;

  function route() {
    closeSheet(true);
    closePad();
    stopLogoPoll();
    var id = currentRaceId();
    var seq = ++loadSeq;
    showLoading(true);
    var p = id
      ? api('/races/' + encodeURIComponent(id)).then(function (res) {
          if (seq !== loadSeq) return;
          setRace(res.race);
          showView('race');
          renderRace();
          maybePollLogo();
        })
      : api('/races').then(function (res) {
          if (seq !== loadSeq) return;
          state.races = res.races;
          state.race = null;
          showView('list');
          renderList();
        });
    p.then(function () { showLoading(false); }).catch(function (err) {
      if (seq !== loadSeq) return;
      if (err.status === 404) { toast('That race doesn’t exist anymore.'); history.replaceState(null, '', href(null)); return route(); }
      $('[data-loading]').innerHTML = '<p style="color:var(--text-2);text-align:center;padding:24px">Couldn’t load. <a href="" style="color:var(--gold-hi)">Retry</a></p>';
      $('[data-loading]').style.pointerEvents = 'auto';
    });
  }

  function showLoading(on) {
    $('[data-loading]').classList.toggle('gone', !on);
    if (!on) $('[data-app]').classList.add('ready');
  }

  function showView(v) {
    state.view = v;
    $('[data-view-list]').hidden = v !== 'list';
    $('[data-view-race]').hidden = v !== 'race';
    $('[data-lock]').hidden = v !== 'race';
    $('[data-top-sub]').textContent = v === 'race' ? 'All races' : 'Race training';
    document.title = v === 'race' ? 'LFG · ' + race().name : 'LFG · Race training';
    window.scrollTo(0, 0);
  }

  // ─── Race list ──────────────────────────────────────────────────────

  /** White logos (detected server-side) sit on a dark tile instead of white. */
  function inkCls(r) { return r.logo && r.logo.ink === 'light' ? ' ink-light' : ''; }

  function logoMark(r, cls) {
    if (r.logo && r.logo.status === 'found') {
      return '<span class="' + cls + ' has-img' + inkCls(r) + '"><img src="' + esc(logoUrl(r)) + '" alt="" loading="lazy" data-logo-img data-initials="' + esc(initials(r.name)) + '"></span>';
    }
    return '<span class="' + cls + '"><b>' + esc(initials(r.name)) + '</b></span>';
  }

  function raceCard(r) {
    var left = diffDays(state.today, r.raceDate);
    var when = left > 1 ? left + ' days' : left === 1 ? 'Tomorrow' : left === 0 ? 'Today' : 'Done';
    var pct = r.totals.planned ? Math.min(100, (r.totals.run / r.totals.planned) * 100) : 0;
    return '<li><a class="race-card' + (left < 0 ? ' past' : '') + '" href="' + esc(href(r.id)) + '" data-go="' + esc(r.id) + '">' +
      logoMark(r, 'rc-logo') +
      '<span class="rc-body"><span class="rc-name">' + esc(r.name) + (r.runner ? '<span class="rc-runner"> · ' + esc(r.runner) + '</span>' : '') + '</span>' +
        '<span class="rc-meta">' + esc(distanceLabel(r.distance)) + ' · ' + esc(fmtLong(r.raceDate)) + (r.location ? ' · ' + esc(r.location) : '') + '</span>' +
        '<span class="rc-bar"><i style="width:' + pct + '%"></i></span>' +
        '<span class="rc-meta">' + fmtMiles(r.totals.run) + ' of ' + fmtMiles(r.totals.planned) + ' mi run</span>' +
      '</span>' +
      '<span class="rc-when">' + esc(when) + '</span></a></li>';
  }

  function renderList() {
    var upcoming = state.races.filter(function (r) { return r.raceDate >= state.today; });
    var past = state.races.filter(function (r) { return r.raceDate < state.today; }).reverse();
    $('[data-race-list]').innerHTML = upcoming.length ? upcoming.map(raceCard).join('')
      : '<li class="empty-note">No upcoming races yet. Start one.</li>';
    $('[data-race-past]').innerHTML = past.length
      ? '<h2 class="past-title">Finished</h2><ul class="race-list">' + past.map(raceCard).join('') + '</ul>' : '';
  }

  // ─── Race page ──────────────────────────────────────────────────────

  function renderRace() {
    if (state.view !== 'race') return;
    renderBanner();
    renderHero();
    renderToday();
    renderWeek();
    renderChart();
    renderStats();
    renderLock();
    if (state.sheet && state.sheet.type === 'day' && !race().canEdit) renderSheet();
  }

  var ICON_PENCIL = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/><path d="M13.5 6.5l4 4"/></svg>';

  function renderBanner() {
    var r = race();
    var logo;
    if (r.logo.status === 'searching') {
      logo = '<span class="banner-logo searching" aria-label="Finding the race logo"><i></i></span>';
    } else if (r.logo.status === 'found') {
      logo = '<span class="banner-logo has-img' + inkCls(r) + '"><img src="' + esc(logoUrl(r)) + '" alt="' + esc(r.name) + ' logo" data-logo-img data-initials="' + esc(initials(r.name)) + '"></span>';
    } else {
      logo = '<span class="banner-logo"><b>' + esc(initials(r.name)) + '</b></span>';
    }
    $('[data-banner]').innerHTML = logo +
      '<div class="banner-text">' +
        '<div class="eyebrow">' + (r.runner ? '<span class="runner">' + esc(r.runner) + '</span> · ' : '') + esc(distanceLabel(r.distance)) + (r.location ? ' · ' + esc(r.location) : '') + '</div>' +
        '<h1>' + esc(r.name) + '</h1>' +
        '<p>' + esc(fmtLong(r.raceDate)) + (r.goalSec ? ' · goal <b>' + esc(goalText(r)) + '</b>' : '') + (r.logo.status === 'searching' ? ' · <span class="finding">finding the logo…</span>' : '') + '</p>' +
      '</div>' +
      '<button class="banner-edit" type="button" data-edit-race aria-label="Edit race details">' + ICON_PENCIL + '<span>Edit</span></button>';
  }

  var SUG_NOTE = 'Suggested by the plan builder. Swap it for anything you like.';

  function sugTag(d) { return d.suggested ? ' <span class="sug">Suggested</span>' : ''; }

  function goalText(r) {
    return r.goalSec && window.LFGWorkouts ? window.LFGWorkouts.fmtTime(r.goalSec) : '';
  }

  /** Garmin-style step list: warm-up, reps (repeats collapsed), cool-down. */
  function stepsHtml(steps) {
    var W = window.LFGWorkouts;
    if (!steps || !steps.length || !W) return '';
    function line(st) {
      var name = { wu: 'Warm up', run: 'Run', rec: 'Recover', cd: 'Cool down' }[st.k];
      var mi = Math.round(st.mi * 100) / 100;
      var pace = st.p ? W.fmtPace(st.p) + '/mi' + (st.r ? ' <span>(' + W.fmtPace(st.p - st.r) + '–' + W.fmtPace(st.p + st.r) + ')</span>' : '') : '';
      // Yasso reps read as an 800 time: "3:20 per 800".
      if (st.p && st.lbl === 'Yasso pace' && st.mi === 0.5) pace = W.fmtPace(st.p / 2) + ' per 800 <span>(' + W.fmtPace(st.p) + '/mi)</span>';
      var est = st.p ? '<em>' + W.fmtTime(st.p * st.mi) + '</em>' : '';
      var what = st.lbl && (st.k === 'run' || !st.p) && st.lbl !== 'Easy' && st.lbl !== 'Jog' ? esc(st.lbl) : '';
      return '<div class="st st-' + st.k + '"><b>' + name + '</b><span class="st-mi">' + mi + ' mi</span>' +
        (pace ? '<span class="st-pace">' + pace + '</span>' : '') + est +
        (what && (!st.p || st.k === 'run') ? '<small>' + what + '</small>' : '') + '</div>';
    }
    return '<div class="steps">' + W.groups(steps).map(function (g) {
      if (g.other) return line(g.other);
      if (g.n === 1) return line(g.run) + (g.rec ? line(g.rec) : '');
      return '<div class="st-rep"><span class="st-x">' + g.n + '×</span><div>' + line(g.run) + (g.rec ? line(g.rec) : '') + '</div></div>';
    }).join('') + '</div>';
  }


  function renderHero() {
    var r = race();
    var left = diffDays(state.today, r.raceDate);
    var w = weekOf(state.today);
    var plannedTotal = sum(state.days, 'plannedMiles');
    var doneTotal = sum(state.days, 'actualMiles');
    var plannedToDate = sum(state.days.filter(function (d) { return d.date <= state.today; }), 'plannedMiles');
    var place = r.location || 'race day';
    var head;
    if (left > 1) head = '<span class="hero-num">' + left + '</span><span class="hero-unit">days<span>to ' + esc(place) + '</span></span>';
    else if (left === 1) head = '<span class="hero-num">1</span><span class="hero-unit">day<span>Tomorrow. LFG.</span></span>';
    else if (left === 0) head = '<span class="hero-num">' + esc(fmtMiles(r.distance)) + '</span><span class="hero-unit">Race day<span>Go get it.</span></span>';
    else head = '<span class="hero-num">✓</span><span class="hero-unit">Done<span>' + esc(fmtMiles(doneTotal)) + ' miles of work behind it.</span></span>';

    var pctPlan = plannedTotal ? Math.min(100, (plannedToDate / plannedTotal) * 100) : 0;
    var pctDone = plannedTotal ? Math.min(100, (doneTotal / plannedTotal) * 100) : 0;
    var before = state.today < startDate();

    $('[data-hero]').innerHTML =
      '<div class="hero-count">' + head + '</div>' +
      '<div class="hero-meta">' +
        '<span>' + (before ? 'Training starts <b>' + fmtShort(startDate()) + '</b>' : left >= 0 ? 'Week <b>' + (w + 1) + '</b> of ' + numWeeks() : numWeeks() + ' weeks') + '</span>' +
      '</div>' +
      '<div class="cycle">' +
        '<div class="cycle-bar" role="img" aria-label="' + fmtMiles(doneTotal) + ' of ' + fmtMiles(plannedTotal) + ' planned miles run">' +
          '<i class="planned" style="width:' + pctPlan + '%"></i>' +
          '<i class="done" style="width:' + pctDone + '%"></i>' +
        '</div>' +
        '<div class="cycle-legend"><span><b>' + fmtMiles(doneTotal) + '</b> mi run</span><span>' + fmtMiles(plannedTotal) + ' mi in the plan</span></div>' +
      '</div>';
  }

  var ICON_CHECK = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg>';
  var ICON_RING = '<svg viewBox="0 0 24 24" aria-hidden="true"><circle cx="12" cy="12" r="8.5"/></svg>';
  var ICON_PLUS = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 5v14M5 12h14"/></svg>';
  var ICON_EDIT = '<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16z"/></svg>';

  function renderToday() {
    var el = $('[data-today]');
    if (!hasPlan() && state.today <= race().raceDate) {
      el.classList.add('empty-plan');
      el.innerHTML = '<div class="eyebrow">No plan yet</div>' +
        '<div class="today-main"><span class="today-title">Let’s build your plan</span></div>' +
        '<div class="today-notes"><p class="note">Give the builder your current and peak weekly miles and it lays out every week to race day. Or tap any day below to fill it in yourself.</p></div>' +
        '<div class="actions"><button class="btn mark" type="button" data-open-builder>Open the plan builder</button></div>';
      return;
    }
    el.classList.remove('empty-plan');
    var d = state.byDate[state.today];
    if (!d) {
      var first = state.days[0];
      var before = first && state.today < first.date;
      var nxt = before ? nextRunAfter(addDays(first.date, -1)) : null;
      el.innerHTML = before
        ? '<div class="eyebrow">Day one</div><div class="today-main"><span class="today-title">Training starts ' + esc(fmtShort(first.date)) + '</span></div>' +
          (nxt ? '<div class="today-notes"><p class="note">First up: ' + esc(dayTitle(nxt)) + '.</p></div>' : '')
        : '<div class="eyebrow">After the race</div><div class="today-main"><span class="today-title">The build is in the books.</span></div>';
      return;
    }

    var dt = parse(d.date);
    var html = '<div class="eyebrow">Today · ' + esc(DOW_LONG[dt.getDay()] + ', ' + fmtShort(d.date)) + '</div>';

    if (isRest(d) && !isLogged(d)) {
      var next = nextRunAfter(d.date);
      html += '<div class="today-main"><span class="today-title">Rest day</span></div>' +
        '<div class="today-notes"><p class="note">Recover. Absorb the work.' +
        (next ? ' Next up: <b>' + esc(dayTitle(next)) + '</b> on ' + esc(DOW[parse(next.date).getDay()]) + '.' : '') + '</p></div>' +
        '<div class="actions"><button class="btn ghost small" type="button" data-act="log">' + ICON_PLUS + 'Ran anyway</button></div>';
      el.innerHTML = html;
      return;
    }

    if (isRace(d)) {
      html += '<div class="today-main"><span class="today-title">' + esc(race().name) + '</span><span class="chip">' + esc(fmtMiles(race().distance)) + ' mi</span></div>';
    } else if (d.plannedMiles != null) {
      html += '<div class="today-main"><span class="today-miles">' + fmtMiles(d.plannedMiles) + '<small>mi</small></span>' +
        (d.workout ? '<span class="chip">' + esc(d.workout) + '</span>' : '') + sugTag(d) + '</div>';
    } else {
      html += '<div class="today-main"><span class="today-title">Workout</span>' +
        (d.workout ? '<span class="chip">' + esc(d.workout) + '</span>' : '<span class="chip muted">miles TBD</span>') + '</div>';
    }

    var notes = '';
    if (d.notes) notes += '<p class="note">' + esc(d.notes) + '</p>';
    if (d.coachNotes) notes += '<p class="coach">' + esc(d.coachNotes) + '</p>';
    if (d.suggested && !isLogged(d)) notes += '<p class="sug-note">' + SUG_NOTE + '</p>';
    if (d.steps && d.steps.length && !isLogged(d)) notes += '<details class="steps-wrap"><summary>Workout steps</summary>' + stepsHtml(d.steps) + '</details>';
    if (notes) html += '<div class="today-notes">' + notes + '</div>';

    if (isLogged(d)) {
      // Only a logged run gets the filled gold check.
      html += '<div class="logged done-badge"><span class="badge">' + ICON_CHECK + '</span><span><b>' + fmtMiles(d.actualMiles) + ' mi</b> done</span>' +
        (d.durationSec ? '<span><b>' + fmtDuration(d.durationSec) + '</b></span><span><b>' + fmtPace(d.durationSec, d.actualMiles) + '</b></span>' : '') +
        (d.feel ? '<span>Felt <b>' + FEELS[d.feel - 1] + '</b></span>' : '') + '</div>' +
        '<div class="actions"><button class="btn ghost small" type="button" data-act="log">' + ICON_EDIT + 'Edit log</button></div>';
    } else if (d.plannedMiles != null) {
      html += '<div class="actions">' +
        '<button class="btn mark" type="button" data-act="done">' + ICON_RING + 'Mark done · ' + fmtMiles(d.plannedMiles) + ' mi</button>' +
        '<button class="btn ghost" type="button" data-act="log">Log different</button></div>';
    } else {
      html += '<div class="actions"><button class="btn mark" type="button" data-act="log">' + ICON_PLUS + 'Log a run</button></div>';
    }
    el.innerHTML = html;
  }

  function renderWeek() {
    var w = state.viewWeek;
    var list = weekDays(w);
    if (!list.length) return;
    var cur = weekOf(state.today);
    var inCycle = state.today >= startDate() && state.today <= state.days[state.days.length - 1].date;
    var title = w === cur && inCycle ? 'This week' : 'Week ' + (w + 1);
    var toRace = diffDays(list[0].date, race().raceDate);
    var ctx = list.some(isRace) ? 'Race week' : w === cur && inCycle ? 'Week ' + (w + 1) + ' of ' + numWeeks() : (toRace > 0 ? Math.ceil(toRace / 7) + ' wks out' : '');
    $('[data-week-title]').textContent = title;
    $('[data-week-range]').textContent = fmtShort(list[0].date) + ' – ' + fmtShort(list[list.length - 1].date) + (ctx ? ' · ' + ctx : '');
    $('[data-week-prev]').disabled = w <= 0;
    $('[data-week-next]').disabled = w >= numWeeks() - 1;

    var planned = sum(list, 'plannedMiles');
    var done = sum(list, 'actualMiles');
    var runs = list.filter(isLogged).length;
    var long = list.reduce(function (m, d) { return isRace(d) ? m : Math.max(m, d.plannedMiles || 0); }, 0);
    var pct = planned ? Math.min(1, done / planned) : (done ? 1 : 0);
    var C = 2 * Math.PI * 22;
    $('[data-week-sum]').innerHTML =
      '<svg class="ring" viewBox="0 0 52 52" aria-hidden="true"><circle class="track" cx="26" cy="26" r="22"/>' +
      '<circle class="fill" cx="26" cy="26" r="22" stroke-dasharray="' + C + '" stroke-dashoffset="' + (C * (1 - pct)) + '"/></svg>' +
      '<div class="week-sum-text"><div class="week-sum-big">' + fmtMiles(done) + ' <span>/ ' + fmtMiles(planned) + ' mi</span></div>' +
      '<div class="week-sum-sub">' + runs + (runs === 1 ? ' run' : ' runs') + ' logged' + (long ? ' · long run ' + fmtMiles(long) + ' mi' : '') + '</div></div>';

    $('[data-days]').innerHTML = list.map(function (d) {
      var st = status(d);
      var dt = parse(d.date);
      var right = '';
      if (st === 'done') right = fmtMiles(d.actualMiles) + ' mi<span class="dot">' + ICON_CHECK + '</span>';
      else if (st === 'missed') right = 'not logged<span class="dot"></span>';
      else if (st === 'rest') right = '<span class="dot">–</span>';
      else right = '<span class="dot"></span>';
      var cls = ['day', 'st-' + st];
      if (d.date === state.today) cls.push('is-today');
      if (isRace(d)) cls.push('is-race');
      if (isRest(d)) cls.push('is-rest');
      return '<li><button type="button" class="' + cls.join(' ') + '" data-open="' + d.date + '">' +
        '<span class="day-date"><span class="day-dow">' + DOW[dt.getDay()] + '</span><span class="day-num">' + dt.getDate() + '</span></span>' +
        '<span class="day-body"><span class="day-title">' + esc(dayTitle(d)) + (isLogged(d) ? '' : sugTag(d)) + '</span>' +
        (daySub(d) && !isRest(d) ? '<span class="day-sub">' + esc(daySub(d)) + '</span>' : '') +
        (isLogged(d) && d.logNotes ? '<span class="day-sub">“' + esc(d.logNotes) + '”</span>' : '') + '</span>' +
        '<span class="day-status">' + right + '</span></button></li>';
    }).join('');
  }

  function renderChart() {
    var n = numWeeks();
    var weeks = [];
    for (var i = 0; i < n; i++) {
      var list = weekDays(i);
      weeks.push({ planned: sum(list, 'plannedMiles'), done: sum(list, 'actualMiles'), race: list.some(isRace) });
    }
    var max = Math.max.apply(null, weeks.map(function (w) { return Math.max(w.planned, w.done); }).concat([10]));
    var step = max > 60 ? 20 : 10;
    var top = Math.ceil(max / step) * step;
    var W = 600, H = 200, padL = 26, padB = 22, padT = 14;
    var plotW = W - padL, plotH = H - padB - padT;
    var slot = plotW / n, bw = Math.max(6, slot * 0.62);
    var y = function (v) { return padT + plotH - (v / top) * plotH; };
    var cur = weekOf(state.today);
    var started = state.today >= startDate();

    var grid = '';
    for (var g = 0; g <= top; g += step) {
      grid += '<line x1="' + padL + '" x2="' + W + '" y1="' + y(g) + '" y2="' + y(g) + '"/>' +
        '<text x="0" y="' + (y(g) + 3) + '">' + g + '</text>';
    }
    var bars = weeks.map(function (w, i) {
      var x = padL + i * slot + (slot - bw) / 2;
      var cls = 'wk' + (i === state.viewWeek ? ' sel' : '') + (started && i === cur ? ' cur' : '');
      var ph = Math.max(2, (w.planned / top) * plotH);
      var ah = (Math.min(w.done, top) / top) * plotH;
      var label = w.race ? '<text class="race-lbl" x="' + (x + bw / 2) + '" y="' + (H - 6) + '">RACE</text>'
        : '<text class="lbl" x="' + (x + bw / 2) + '" y="' + (H - 6) + '">' + (i + 1) + '</text>';
      return '<g class="' + cls + '" data-week="' + i + '" role="button" tabindex="0" aria-label="Week ' + (i + 1) + ': ' + fmtMiles(w.done) + ' of ' + fmtMiles(w.planned) + ' miles">' +
        '<rect class="hit" x="' + (padL + i * slot) + '" y="0" width="' + slot + '" height="' + H + '"/>' +
        '<rect class="plan" x="' + x + '" y="' + (padT + plotH - ph) + '" width="' + bw + '" height="' + ph + '" rx="3"/>' +
        (ah > 0 ? '<rect class="act" x="' + x + '" y="' + (padT + plotH - ah) + '" width="' + bw + '" height="' + ah + '" rx="3"/>' : '') +
        '<text class="val" x="' + (x + bw / 2) + '" y="' + (padT + plotH - ph - 4) + '">' + fmtMiles(w.planned) + '</text>' +
        label + '</g>';
    }).join('');
    $('[data-chart]').innerHTML =
      '<svg viewBox="0 0 ' + W + ' ' + H + '" role="group" aria-label="Weekly mileage chart"><g class="grid">' + grid + '</g>' + bars + '</svg>' +
      '<div class="chart-key"><span><i style="background:var(--bg-4)"></i>Planned</span><span><i style="background:var(--gold)"></i>Run</span></div>';
  }

  function renderStats() {
    var logged = state.days.filter(isLogged);
    var done = sum(logged, 'actualMiles');
    var plannedToDate = sum(state.days.filter(function (d) { return d.date < state.today || (d.date === state.today && isLogged(d)); }), 'plannedMiles');
    var longest = logged.reduce(function (m, d) { return Math.max(m, d.actualMiles); }, 0);
    var onPlan = plannedToDate ? Math.round((done / plannedToDate) * 100) : null;
    $('[data-stats]').innerHTML =
      stat(fmtMiles(done), 'miles run') +
      stat(String(logged.length), logged.length === 1 ? 'run logged' : 'runs logged') +
      stat(longest ? fmtMiles(longest) : '–', 'longest run') +
      stat(onPlan == null ? '–' : onPlan + '%', 'of plan to date');
  }

  function stat(v, l) { return '<div class="stat"><b>' + esc(v) + '</b><span>' + esc(l) + '</span></div>'; }

  var SHACKLE_CLOSED = 'M8 11V8a4 4 0 0 1 8 0v3';
  var SHACKLE_OPEN = 'M8 11V8a4 4 0 0 1 7.6-1.8';

  function renderLock() {
    if (!race()) return;
    var on = !!race().canEdit;
    var btn = $('[data-lock]');
    btn.classList.toggle('unlocked', on);
    $('[data-shackle]', btn).setAttribute('d', on ? SHACKLE_OPEN : SHACKLE_CLOSED);
    $('[data-lock-label]', btn).textContent = on ? 'Editing' : 'View only';
    btn.setAttribute('aria-label', on ? 'Lock editing on this device' : 'Unlock editing');
  }

  // ─── Logo polling ───────────────────────────────────────────────────

  var pollTimer = null, polls = 0;

  function stopLogoPoll() { clearTimeout(pollTimer); pollTimer = null; }

  function maybePollLogo() {
    stopLogoPoll();
    if (!race() || race().logo.status !== 'searching') return;
    polls = 0;
    var id = race().id;
    (function tick() {
      pollTimer = setTimeout(function () {
        api('/races/' + encodeURIComponent(id)).then(function (res) {
          if (!race() || race().id !== id) return;
          race().logo = res.race.logo;
          if (res.race.logo.status !== 'searching') {
            renderBanner();
            if (state.sheet && state.sheet.type === 'race') renderLogoSection();
          } else if (++polls < 40) tick();
        }).catch(function () { if (++polls < 40) tick(); });
      }, 4000);
    })();
  }

  // ─── Sheet (shared shell) ───────────────────────────────────────────

  var lastFocus = null;

  function openSheet(sheet) {
    state.sheet = sheet;
    lastFocus = document.activeElement;
    renderSheet();
    $('[data-sheet-scrim]').hidden = false;
    $('[data-sheet]').hidden = false;
    document.body.style.overflow = 'hidden';
    $('[data-sheet]').scrollTop = 0;
    setTimeout(function () { var f = $('[data-sheet] [data-autofocus]') || $('[data-sheet] .x'); if (f) f.focus(); }, 30);
  }

  function closeSheet(silent) {
    if (!state.sheet && silent) return;
    state.sheet = null;
    $('[data-sheet-scrim]').hidden = true;
    $('[data-sheet]').hidden = true;
    $('[data-sheet]').classList.remove('wide');
    document.body.style.overflow = '';
    if (!silent && lastFocus && lastFocus.focus) lastFocus.focus();
  }

  function sheetHead(title, sub) {
    return '<div class="sheet-head"><div><h2 id="sheet-title">' + esc(title) + '</h2>' + (sub ? '<p>' + esc(sub) + '</p>' : '') + '</div>' +
      '<button class="x" type="button" data-close aria-label="Close"><svg viewBox="0 0 24 24"><path d="M6 6l12 12M18 6L6 18"/></svg></button></div>';
  }

  function renderSheet() {
    var s = state.sheet;
    if (!s) return;
    $('[data-sheet]').classList.toggle('wide', s.type === 'builder');
    if (s.type === 'day') renderDaySheet();
    else if (s.type === 'race') renderRaceSheet();
    else if (s.type === 'new') renderNewRaceSheet();
    else if (s.type === 'builder') renderBuilderSheet();
  }

  // ─── Day sheet ──────────────────────────────────────────────────────

  function renderDaySheet() {
    var d = state.byDate[state.sheet.date];
    var dt = parse(d.date);
    var w = weekOf(d.date);
    var head = sheetHead(DOW_LONG[dt.getDay()] + ', ' + fmtShort(d.date), 'Week ' + (w + 1) + (isRace(d) ? ' · Race day' : ''));
    var body = race().canEdit ? dayForm(d) : dayReadOnly(d);
    $('[data-sheet-body]').innerHTML = head + body;
    if (race().canEdit) wireDayForm(d);
  }

  function dayReadOnly(d) {
    var html = '<div class="sect"><div class="sect-title">Plan</div><div class="ro-plan">';
    if (isRest(d)) html += '<div class="big">Rest</div>';
    else html += '<div class="big">' + (d.plannedMiles != null ? fmtMiles(d.plannedMiles) + '<small> mi</small>' : 'Workout') + '</div>' +
      (d.workout ? '<div><span class="chip">' + esc(d.workout) + '</span>' + sugTag(d) + '</div>' : '') +
      (d.suggested ? '<p class="sug-note">' + SUG_NOTE + '</p>' : '') +
      (d.notes ? '<p class="note">' + esc(d.notes) + '</p>' : '') +
      stepsHtml(d.steps) +
      (d.coachNotes ? '<p class="coach">' + esc(d.coachNotes) + '</p>' : '');
    html += '</div></div>';
    if (isLogged(d)) {
      html += '<div class="sect"><div class="sect-title">Run</div><div class="logged" style="margin-top:0">' +
        '<span><b>' + fmtMiles(d.actualMiles) + ' mi</b></span>' +
        (d.durationSec ? '<span><b>' + fmtDuration(d.durationSec) + '</b></span><span><b>' + fmtPace(d.durationSec, d.actualMiles) + '</b></span>' : '') +
        (d.feel ? '<span>Felt <b>' + FEELS[d.feel - 1] + '</b></span>' : '') + '</div>' +
        (d.logNotes ? '<p class="note" style="margin-top:10px">' + esc(d.logNotes) + '</p>' : '') + '</div>';
    }
    html += '<div class="locked-note"><span>Viewing only.</span><button class="btn ghost small" type="button" data-unlock-edit data-autofocus>Unlock to edit</button></div>';
    return html;
  }

  function dayForm(d) {
    var dur = d.durationSec || 0;
    var h = Math.floor(dur / 3600), m = Math.floor((dur % 3600) / 60), s = dur % 60;
    var miles = d.actualMiles != null ? d.actualMiles : (d.plannedMiles != null ? d.plannedMiles : null);
    var feelBtns = FEELS.map(function (f, i) {
      return '<button type="button" data-feel="' + (i + 1) + '" aria-pressed="' + (d.feel === i + 1) + '">' + (i + 1) + '<span>' + f + '</span></button>';
    }).join('');
    var planFirst = !isLogged(d) && isRest(d) && d.date > state.today;
    return '<form data-form novalidate>' +
      '<div class="sect"><div class="sect-title">' + (isLogged(d) ? 'Your run' : 'Log a run') + '</div>' +
        '<div class="field"><span class="lbl">Miles</span><div class="stepper">' +
          '<button type="button" data-step="-0.5" aria-label="Minus half a mile">−</button>' +
          '<input class="inp" name="actualMiles" inputmode="decimal" value="' + esc(isLogged(d) || d.date <= state.today ? fmtMiles(miles) : '') + '" placeholder="–" aria-label="Miles run"' + (planFirst ? '' : ' data-autofocus') + ' />' +
          '<button type="button" data-step="0.5" aria-label="Plus half a mile">+</button></div></div>' +
        '<div class="field"><span class="lbl">Time <span class="hint">optional</span></span><div class="time">' +
          '<label><input class="inp" name="h" inputmode="numeric" value="' + (dur ? h : '') + '" aria-label="Hours" /><span>h</span></label>' +
          '<label><input class="inp" name="m" inputmode="numeric" value="' + (dur ? m : '') + '" aria-label="Minutes" /><span>m</span></label>' +
          '<label><input class="inp" name="s" inputmode="numeric" value="' + (dur ? s : '') + '" aria-label="Seconds" /><span>s</span></label>' +
        '</div><div class="pace" data-pace></div></div>' +
        '<div class="field"><span class="lbl">How’d it feel? <span class="hint">optional</span></span><div class="feel">' + feelBtns + '</div></div>' +
        '<div class="field"><label for="logNotes">Notes <span class="hint">optional</span></label>' +
          '<textarea class="inp" id="logNotes" name="logNotes" placeholder="Splits, weather, legs…">' + esc(d.logNotes || '') + '</textarea></div>' +
      '</div>' +
      '<div class="sect"><div class="sect-title">Plan<button type="button" data-toggle-plan>' + (planFirst ? 'Done editing' : 'Edit plan') + '</button></div>' +
        '<div data-plan-ro class="ro-plan"' + (planFirst ? ' hidden' : '') + '>' + planSummary(d) + '</div>' +
        '<div data-plan-edit' + (planFirst ? '' : ' hidden') + '>' +
          '<div class="row2"><div class="field"><label for="pm">Planned mi</label><input class="inp" id="pm" name="plannedMiles" inputmode="decimal" value="' + esc(fmtMiles(d.plannedMiles)) + '" placeholder="Rest"' + (planFirst ? ' data-autofocus' : '') + ' /></div>' +
          '<div class="field"><label for="wo">Workout</label><input class="inp" id="wo" name="workout" value="' + esc(d.workout || '') + '" placeholder="e.g. 6 x 400" /></div></div>' +
          '<div class="field"><label for="nt">Notes</label><input class="inp" id="nt" name="notes" value="' + esc(d.notes || '') + '" placeholder="e.g. 2 wu 2 cd" /></div>' +
          '<div class="field"><label for="cn">Coach notes</label><textarea class="inp" id="cn" name="coachNotes">' + esc(d.coachNotes || '') + '</textarea></div>' +
          (d.steps && d.steps.length ? '<div class="field steps-edit"><span class="lbl">Workout steps <span class="hint">from the plan builder</span></span>' + stepsHtml(d.steps) +
            '<button class="btn ghost small" type="button" data-drop-steps aria-pressed="false">Remove steps</button></div>' : '') +
        '</div></div>' +
      '<div class="sheet-actions">' +
        (isLogged(d) ? '<button class="btn danger small" type="button" data-clear>Clear log</button>' : '') +
        '<button class="btn solid" type="submit">Save</button>' +
      '</div></form>';
  }

  function planSummary(d) {
    if (isRest(d)) return '<p class="note">Rest day</p>';
    return '<p class="note"><b style="color:var(--text)">' + esc(dayTitle(d)) + '</b>' + (daySub(d) ? ' · ' + esc(daySub(d)) : '') + sugTag(d) + '</p>' +
      (d.suggested ? '<p class="sug-note">' + SUG_NOTE + ' Tap “Edit plan” to change it.</p>' : '') +
      stepsHtml(d.steps) +
      (d.coachNotes ? '<p class="coach">' + esc(d.coachNotes) + '</p>' : '');
  }

  function num(v) {
    v = String(v || '').trim().replace(',', '.');
    if (v === '') return null;
    var n = Number(v);
    return isFinite(n) ? n : NaN;
  }

  function wireDayForm(d) {
    var form = $('[data-form]');
    var feel = d.feel || null;
    var planOpen = !$('[data-plan-edit]', form).hidden;

    function readDuration() {
      var h = num(form.h.value) || 0, m = num(form.m.value) || 0, s = num(form.s.value) || 0;
      if ([h, m, s].some(function (x) { return isNaN(x); })) return NaN;
      return Math.round(h * 3600 + m * 60 + s);
    }
    function updatePace() {
      var mi = num(form.actualMiles.value), sec = readDuration();
      $('[data-pace]').innerHTML = mi && sec && !isNaN(sec) ? 'Pace <b>' + fmtPace(sec, mi) + '</b>' : '';
    }
    updatePace();
    ['actualMiles', 'h', 'm', 's'].forEach(function (n) { form[n].addEventListener('input', updatePace); });

    $all('[data-step]', form).forEach(function (b) {
      b.addEventListener('click', function () {
        var cur = num(form.actualMiles.value) || 0;
        form.actualMiles.value = fmtMiles(Math.max(0, Math.round((cur + Number(b.getAttribute('data-step'))) * 2) / 2));
        updatePace();
      });
    });

    $all('[data-feel]', form).forEach(function (b) {
      b.addEventListener('click', function () {
        var v = Number(b.getAttribute('data-feel'));
        feel = feel === v ? null : v;
        $all('[data-feel]', form).forEach(function (x) { x.setAttribute('aria-pressed', String(Number(x.getAttribute('data-feel')) === feel)); });
      });
    });

    var dropBtn = $('[data-drop-steps]', form);
    if (dropBtn) dropBtn.addEventListener('click', function () {
      var on = dropBtn.getAttribute('aria-pressed') !== 'true';
      dropBtn.setAttribute('aria-pressed', String(on));
      dropBtn.textContent = on ? 'Steps will be removed · undo' : 'Remove steps';
      var list = dropBtn.previousElementSibling;
      if (list) list.style.opacity = on ? '0.35' : '';
    });
    $('[data-toggle-plan]', form).addEventListener('click', function (e) {
      planOpen = !planOpen;
      $('[data-plan-edit]', form).hidden = !planOpen;
      $('[data-plan-ro]', form).hidden = planOpen;
      e.target.textContent = planOpen ? 'Done editing' : 'Edit plan';
      if (planOpen) form.plannedMiles.focus();
    });

    var clear = $('[data-clear]', form);
    if (clear) clear.addEventListener('click', function () {
      var before = Object.assign({}, d);
      savePatch(d.date, { actualMiles: null, durationSec: null, feel: null, logNotes: null }).then(function () {
        closeSheet();
        toast('Log cleared', function () {
          savePatch(d.date, { actualMiles: before.actualMiles, durationSec: before.durationSec, feel: before.feel, logNotes: before.logNotes });
        });
      }).catch(function () {});
    });

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var miles = num(form.actualMiles.value);
      var sec = readDuration();
      if (isNaN(miles) || (miles != null && (miles < 0 || miles > 200))) return fieldErr(form.actualMiles, 'Enter miles like 5 or 6.2');
      if (isNaN(sec)) return fieldErr(form.h, 'Time should be numbers');
      var patch = {};
      // Only send what changed, so a stale form can't overwrite anything.
      if (miles !== d.actualMiles) patch.actualMiles = miles;
      var dur = miles != null && sec ? sec : null;
      if (dur !== d.durationSec) patch.durationSec = dur;
      var f = miles != null ? feel : null;
      if (f !== d.feel) patch.feel = f;
      var ln = form.logNotes.value.trim() || null;
      if (ln !== d.logNotes) patch.logNotes = ln;
      var pm = num(form.plannedMiles.value);
      if (isNaN(pm)) return fieldErr(form.plannedMiles, 'Planned miles should be a number');
      if (pm !== d.plannedMiles) patch.plannedMiles = pm;
      [['workout', form.workout], ['notes', form.notes], ['coachNotes', form.coachNotes]].forEach(function (p) {
        var v = p[1].value.trim() || null;
        if (v !== d[p[0]]) patch[p[0]] = v;
      });
      var drop = $('[data-drop-steps]', form);
      if (drop && drop.getAttribute('aria-pressed') === 'true') patch.steps = null;
      if (!Object.keys(patch).length) return closeSheet();
      var wasLogged = isLogged(d);
      var btn = $('button[type=submit]', form);
      btn.disabled = true;
      savePatch(d.date, patch).then(function () {
        closeSheet();
        if (!wasLogged && miles != null) { celebrate(); toast(fmtMiles(miles) + ' mi logged. LFG.'); }
        else toast('Saved');
      }).catch(function () { btn.disabled = false; });
    });
  }

  function fieldErr(input, msg) {
    input.focus();
    input.classList.add('bad');
    toast(msg);
    setTimeout(function () { input.classList.remove('bad'); }, 2000);
  }

  // ─── Quick log ──────────────────────────────────────────────────────

  function quickDone(date) {
    var d = state.byDate[date];
    if (!d || d.plannedMiles == null) return withEdit(function () { openSheet({ type: 'day', date: date }); });
    withEdit(function () {
      savePatch(date, { actualMiles: d.plannedMiles }).then(function () {
        celebrate();
        toast(fmtMiles(d.plannedMiles) + ' mi logged. LFG.', function () {
          savePatch(date, { actualMiles: null, durationSec: null, feel: null });
        });
      }).catch(function () {});
    });
  }

  // ─── Race details sheet ─────────────────────────────────────────────

  function distanceFields(value) {
    var preset = DISTANCES.filter(function (x) { return Math.abs(x[0] - value) < 0.05; })[0];
    return '<div class="field"><span class="lbl">Distance</span><div class="seg" role="group" aria-label="Distance">' +
      DISTANCES.map(function (x) {
        return '<button type="button" data-dist="' + x[0] + '" aria-pressed="' + (!!preset && preset[0] === x[0]) + '">' + x[1].replace(' marathon', '') + '</button>';
      }).join('') +
      '<button type="button" data-dist="other" aria-pressed="' + (!preset) + '">Other</button></div>' +
      '<div class="dist-other" data-dist-other' + (preset ? ' hidden' : '') + '><input class="inp" name="distance" inputmode="decimal" value="' + esc(fmtMiles(value)) + '" aria-label="Distance in miles" /><span>miles</span></div></div>';
  }

  function wireDistance(form, onChange) {
    $all('[data-dist]', form).forEach(function (b) {
      b.addEventListener('click', function () {
        var v = b.getAttribute('data-dist');
        $all('[data-dist]', form).forEach(function (x) { x.setAttribute('aria-pressed', String(x === b)); });
        $('[data-dist-other]', form).hidden = v !== 'other';
        if (v !== 'other') form.distance.value = v;
        else { form.distance.focus(); form.distance.select(); }
        if (onChange) onChange();
      });
    });
    form.distance.addEventListener('input', function () { if (onChange) onChange(); });
  }

  function raceFields(r) {
    return '<div class="field"><label for="rn">Race name</label><input class="inp" id="rn" name="name" value="' + esc(r.name || '') + '" placeholder="e.g. Chicago Marathon" maxlength="120" data-autofocus /></div>' +
      '<div class="row2 even"><div class="field"><label for="rr">Runner</label><input class="inp" id="rr" name="runner" value="' + esc(r.runner || '') + '" placeholder="e.g. Jon" maxlength="60" autocomplete="given-name" /></div>' +
      '<div class="field"><label for="rg">Goal time <span class="hint">optional</span></label><input class="inp" id="rg" name="goal" value="' + esc(r.goalSec && window.LFGWorkouts ? window.LFGWorkouts.fmtHMS(r.goalSec) : '') + '" placeholder="00:00:00" inputmode="numeric" pattern="[0-9]*" autocomplete="off" data-hms /></div></div>' +
      '<div class="field"><label for="rl">Where <span class="hint">optional</span></label><input class="inp" id="rl" name="location" value="' + esc(r.location || '') + '" placeholder="e.g. Chicago" maxlength="120" /></div>' +
      '<div class="row2 even"><div class="field"><label for="rd">Race day</label><input class="inp" id="rd" type="date" name="raceDate" value="' + esc(r.raceDate || '') + '" /></div>' +
      '<div class="field"><label for="rs">Training starts</label><input class="inp" id="rs" type="date" name="startDate" value="' + esc(r.startDate || '') + '" /></div></div>' +
      distanceFields(r.distance || 26.2);
  }

  function readRaceFields(form) {
    var dist = num(form.distance.value);
    return {
      name: form.name.value.trim(),
      runner: form.runner.value.trim() || null,
      goalSec: window.LFGWorkouts ? window.LFGWorkouts.parseGoal(form.goal.value, dist || 26.2) : null,
      location: form.location.value.trim() || null,
      raceDate: form.raceDate.value,
      startDate: form.startDate.value,
      distance: dist,
    };
  }

  function checkRaceFields(f, form) {
    if (!f.name) return fieldErr(form.name, 'Give the race a name'), false;
    if (!f.runner && !form.hasAttribute('data-race-form')) return fieldErr(form.runner, 'Who’s running it?'), false;
    if (f.goalSec !== null && !(f.goalSec >= 300)) return fieldErr(form.goal, 'Goal time looks like 03:05:00 (hours:minutes:seconds)'), false;
    if (!f.raceDate) return fieldErr(form.raceDate, 'Pick the race date'), false;
    if (!f.startDate) return fieldErr(form.startDate, 'Pick when training starts'), false;
    if (f.startDate > f.raceDate) return fieldErr(form.startDate, 'Training has to start before race day'), false;
    if (!f.distance || isNaN(f.distance) || f.distance <= 0) return fieldErr(form.distance, 'Enter the race distance in miles'), false;
    return true;
  }

  function renderRaceSheet() {
    var r = race();
    $('[data-sheet-body]').innerHTML = sheetHead('Race details', 'Only people with this race’s PIN can change it.') +
      '<form data-race-form novalidate><div class="sect">' + raceFields(r) +
        '<div class="sheet-actions"><button class="btn solid" type="submit">Save details</button></div>' +
      '</div></form>' +
      '<div class="sect"><div class="sect-title">Logo</div><div data-logo-sect></div></div>' +
      '<div class="sect"><div class="sect-title">Plan</div>' +
        '<p class="note">Lay out every week from your current and peak mileage. Logged runs are never changed.</p>' +
        '<div class="sheet-actions"><button class="btn ghost" type="button" data-open-builder>Open the plan builder</button></div></div>' +
      '<div class="sect"><div class="sect-title">PIN</div><div data-pin-sect>' +
        '<button class="btn ghost small" type="button" data-change-pin>Change PIN</button></div></div>' +
      '<div class="sect danger-zone"><div class="sect-title">Delete</div>' +
        '<p class="note">Removes the race, its plan and every logged run. This can’t be undone.</p>' +
        '<div class="sheet-actions"><button class="btn danger-solid small" type="button" data-delete-race>Delete race</button></div></div>';

    var form = $('[data-race-form]');
    wireDistance(form);
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var f = readRaceFields(form);
      if (!checkRaceFields(f, form)) return;
      var btn = $('button[type=submit]', form);
      btn.disabled = true;
      raceWrite('', { method: 'PATCH', body: f }).then(function (res) {
        setRace(res.race, true);
        renderRace();
        renderLogoSection();
        maybePollLogo();
        toast('Race saved');
        btn.disabled = false;
      }).catch(function () { btn.disabled = false; });
    });

    renderLogoSection();

    $('[data-change-pin]').addEventListener('click', function () {
      $('[data-pin-sect]').innerHTML = '<form data-pin-form novalidate>' +
        '<div class="row3 pins">' +
          pinField('cur', 'Current PIN') + pinField('next', 'New PIN') + pinField('again', 'New PIN again') +
        '</div><div class="sheet-actions"><button class="btn ghost small" type="button" data-pin-cancel>Cancel</button><button class="btn solid small" type="submit">Change PIN</button></div></form>';
      var pf = $('[data-pin-form]');
      pf.cur.focus();
      $('[data-pin-cancel]').addEventListener('click', renderRaceSheet);
      pf.addEventListener('submit', function (e) {
        e.preventDefault();
        if (!/^\d{6}$/.test(pf.next.value)) return fieldErr(pf.next, 'PINs are 6 digits');
        if (pf.next.value !== pf.again.value) return fieldErr(pf.again, 'The new PINs don’t match');
        raceWrite('/pin', { method: 'POST', body: { current: pf.cur.value, next: pf.next.value } }).then(function () {
          toast('PIN changed. Other devices are locked out.');
          renderRaceSheet();
        }).catch(function () {});
      });
    });

    var armed = false;
    $('[data-delete-race]').addEventListener('click', function (e) {
      if (!armed) { armed = true; e.target.textContent = 'Tap again to delete ' + r.name; return; }
      e.target.disabled = true;
      raceWrite('', { method: 'DELETE' }).then(function () {
        toast(r.name + ' deleted');
        go(null);
      }).catch(function () { e.target.disabled = false; });
    });
  }

  function pinField(name, label) {
    return '<div class="field"><label for="pf-' + name + '">' + label + '</label><input class="inp pin-inp" id="pf-' + name + '" name="' + name + '" type="password" inputmode="numeric" pattern="[0-9]*" maxlength="6" autocomplete="off" /></div>';
  }

  function renderLogoSection() {
    var box = $('[data-logo-sect]');
    if (!box) return;
    var r = race();
    var st = r.logo.status;
    var msg = {
      searching: 'Looking for the official logo on the web…',
      found: 'Found automatically on the web.',
      failed: 'Couldn’t find a logo for this race.',
      removed: 'Logo turned off for this race.',
      none: 'No logo yet.',
    }[st];
    box.innerHTML = '<div class="logo-row">' +
      (st === 'found' ? '<span class="banner-logo small has-img' + inkCls(r) + '"><img src="' + esc(logoUrl(r)) + '" alt=""></span>'
        : '<span class="banner-logo small' + (st === 'searching' ? ' searching' : '') + '">' + (st === 'searching' ? '<i></i>' : '<b>' + esc(initials(r.name)) + '</b>') + '</span>') +
      '<div><p class="note">' + esc(msg) + (st === 'found' && r.logo.pageUrl ? ' <a href="' + esc(r.logo.pageUrl) + '" target="_blank" rel="noopener noreferrer">Source</a>' : '') + '</p>' +
      '<div class="logo-actions">' +
        (st !== 'searching' ? '<button class="btn ghost small" type="button" data-logo-search>' + (st === 'found' ? 'Find a different one' : 'Find the logo') + '</button>' : '') +
        (st === 'found' ? '<button class="btn danger small" type="button" data-logo-remove>Remove</button>' : '') +
      '</div></div></div>';
    var s = $('[data-logo-search]', box);
    if (s) s.addEventListener('click', function () {
      s.disabled = true;
      raceWrite('/logo/search', { method: 'POST' }).then(function (res) {
        race().logo = res.race.logo;
        renderBanner(); renderLogoSection(); maybePollLogo();
      }).catch(function () { s.disabled = false; });
    });
    var rm = $('[data-logo-remove]', box);
    if (rm) rm.addEventListener('click', function () {
      raceWrite('/logo', { method: 'DELETE' }).then(function (res) {
        race().logo = res.race.logo;
        renderBanner(); renderLogoSection();
      }).catch(function () {});
    });
  }

  // ─── New race sheet ─────────────────────────────────────────────────

  function defaultStart(raceDate, distance) {
    var weeks = distance >= 26 ? 18 : distance >= 13 ? 12 : 8;
    var start = mondayOf(addDays(raceDate, -7 * (weeks - 1)));
    var thisMonday = mondayOf(state.today);
    return start < thisMonday ? thisMonday : start;
  }

  function renderNewRaceSheet() {
    $('[data-sheet-body]').innerHTML = sheetHead('New race', 'Anyone can view it. Only your PIN can change it.') +
      '<form data-new-form novalidate>' +
        '<div class="sect">' + raceFields({ distance: 26.2 }) + '</div>' +
        '<div class="sect"><div class="sect-title">Set this race’s PIN</div>' +
          '<p class="note">6 digits. You’ll need it to edit this race or log runs. There’s no reset in the app, so pick one you’ll remember.</p>' +
          '<div class="row2 even pins">' + pinField('pin', 'PIN') + pinField('pin2', 'PIN again') + '</div></div>' +
        '<div class="sect"><div class="sect-title">Plan</div><div class="choice" role="radiogroup">' +
          '<label><input type="radio" name="start" value="builder" checked><span><b>Use the plan builder</b><small>Enter your current and peak miles, get every week laid out</small></span></label>' +
          '<label><input type="radio" name="start" value="blank"><span><b>Start blank</b><small>Fill in each day yourself</small></span></label>' +
        '</div></div>' +
        '<div class="sheet-actions sticky"><button class="btn ghost" type="button" data-close>Cancel</button><button class="btn solid" type="submit">Create race</button></div>' +
      '</form>';
    var form = $('[data-new-form]');
    var startTouched = false;
    function suggestStart() {
      if (startTouched || !form.raceDate.value) return;
      form.startDate.value = defaultStart(form.raceDate.value, num(form.distance.value) || 26.2);
    }
    form.startDate.addEventListener('input', function () { startTouched = true; });
    form.raceDate.addEventListener('input', suggestStart);
    form.raceDate.addEventListener('change', suggestStart);
    wireDistance(form, suggestStart);

    form.addEventListener('submit', function (e) {
      e.preventDefault();
      var f = readRaceFields(form);
      if (!checkRaceFields(f, form)) return;
      if (f.raceDate < state.today) return fieldErr(form.raceDate, 'Race day is in the past');
      if (!/^\d{6}$/.test(form.pin.value)) return fieldErr(form.pin, 'The PIN has to be 6 digits');
      if (form.pin.value !== form.pin2.value) return fieldErr(form.pin2, 'The PINs don’t match');
      f.pin = form.pin.value;
      var useBuilder = form.start.value === 'builder';
      var btn = $('button[type=submit]', form);
      btn.disabled = true;
      btn.textContent = 'Creating…';
      api('/races', { method: 'POST', body: f }).then(function (res) {
        history.pushState(null, '', href(res.race.id));
        closeSheet(true);
        setRace(res.race);
        showView('race');
        renderRace();
        maybePollLogo();
        toast('Race created. You’re unlocked on this device.');
        if (useBuilder) openSheet({ type: 'builder' });
      }).catch(function (err) {
        toast(err.message);
        btn.disabled = false;
        btn.textContent = 'Create race';
      });
    });
  }

  // ─── Builder sheet ──────────────────────────────────────────────────

  function renderBuilderSheet() {
    var r = race();
    $('[data-sheet-body]').innerHTML = sheetHead('Plan builder', r.name + ' · ' + fmtLong(r.raceDate)) + '<div data-builder-mount></div>';
    window.LFGBuilder.mount($('[data-builder-mount]'), {
      race: r, days: state.days, byDate: state.byDate, today: state.today, hasPlan: hasPlan(),
    }, function (days, count, extra) {
      return raceWrite('/plan', { method: 'PUT', body: { days: days, goalSec: extra ? extra.goalSec : undefined } }).then(function (res) {
        setRace(res.race);
        closeSheet();
        renderRace();
        toast('Plan set: ' + res.applied + ' days' + (res.skipped ? ', ' + res.skipped + ' logged runs kept' : '') + '. LFG.');
      });
    });
  }

  function openBuilder() {
    withEdit(function () { openSheet({ type: 'builder' }); });
  }

  // ─── PIN pad ────────────────────────────────────────────────────────

  var padThen = null;

  /** Run fn now if this race is unlocked, otherwise after the PIN is entered. */
  function withEdit(fn) {
    if (race().canEdit) return fn();
    if (!race().hasPin) return toast('This race doesn’t have a PIN yet, so it can’t be edited.');
    padThen = fn;
    openPad();
  }

  function padInputs() { return $all('[data-pad-form] input'); }

  function openPad() {
    var hint = $('[data-pad-hint]');
    hint.textContent = 'The 6-digit PIN for ' + race().name + '.';
    hint.classList.remove('err');
    padInputs().forEach(function (i) { i.value = ''; i.disabled = false; });
    $('[data-pad-scrim]').hidden = false;
    $('[data-pad]').hidden = false;
    setTimeout(function () { padInputs()[0].focus(); }, 30);
  }

  function closePad() {
    $('[data-pad-scrim]').hidden = true;
    $('[data-pad]').hidden = true;
    padThen = null;
  }

  function padValue() { return padInputs().map(function (i) { return i.value; }).join(''); }

  function fillPad(digits, from) {
    var inputs = padInputs();
    for (var k = 0; k < digits.length && from + k < inputs.length; k++) inputs[from + k].value = digits[k];
    inputs[Math.min(inputs.length - 1, from + digits.length)].focus();
    if (padValue().length === 6) submitPad();
  }

  function submitPad() {
    var form = $('[data-pad-form]');
    var hint = $('[data-pad-hint]');
    form.classList.add('busy');
    padInputs().forEach(function (i) { i.disabled = true; });
    raceApi('/unlock', { method: 'POST', body: { pin: padValue() } }).then(function () {
      race().canEdit = true;
      var then = padThen;
      closePad();
      renderLock();
      if (state.sheet && state.sheet.type === 'day') renderSheet();
      toast('Unlocked on this device');
      if (then) then();
    }).catch(function (err) {
      hint.textContent = err.status === 429 ? 'Too many tries. Wait a bit.' : err.status === 409 ? err.message : 'Wrong PIN. Try again.';
      hint.classList.add('err');
      form.classList.remove('shake'); void form.offsetWidth; form.classList.add('shake');
      padInputs().forEach(function (i) { i.value = ''; i.disabled = err.status === 429; });
      if (err.status !== 429) padInputs()[0].focus();
    }).then(function () { form.classList.remove('busy'); });
  }

  function wirePad() {
    padInputs().forEach(function (input, idx) {
      input.addEventListener('input', function () {
        var digits = input.value.replace(/\D/g, '');
        input.value = '';
        if (digits) fillPad(digits.split(''), idx);
      });
      input.addEventListener('keydown', function (e) {
        if (e.key === 'Backspace' && !input.value && idx > 0) {
          var prev = padInputs()[idx - 1];
          prev.value = '';
          prev.focus();
          e.preventDefault();
        } else if (e.key === 'ArrowLeft' && idx > 0) padInputs()[idx - 1].focus();
        else if (e.key === 'ArrowRight' && idx < 5) padInputs()[idx + 1].focus();
      });
      input.addEventListener('paste', function (e) {
        var t = (e.clipboardData || window.clipboardData).getData('text').replace(/\D/g, '');
        if (t) { e.preventDefault(); fillPad(t.split(''), 0); }
      });
    });
    $('[data-pad-form]').addEventListener('submit', function (e) { e.preventDefault(); if (padValue().length === 6) submitPad(); });
    $('[data-pad-cancel]').addEventListener('click', closePad);
    $('[data-pad-scrim]').addEventListener('click', closePad);
  }

  // ─── Toast + confetti ───────────────────────────────────────────────

  var toastTimer = null;

  function toast(msg, undo) {
    var el = $('[data-toast]');
    clearTimeout(toastTimer);
    el.innerHTML = '<span>' + esc(msg) + '</span>' + (undo ? '<button type="button">Undo</button>' : '');
    el.hidden = false;
    if (undo) $('button', el).addEventListener('click', function () { el.hidden = true; undo(); });
    toastTimer = setTimeout(function () { el.hidden = true; }, undo ? 6000 : 3000);
  }

  function celebrate() {
    if (window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches) return;
    var box = document.createElement('div');
    box.className = 'burst';
    var colors = ['#e0b760', '#c9a84c', '#f3d48a', '#e8eaed'];
    for (var i = 0; i < 36; i++) {
      var p = document.createElement('i');
      var a = Math.random() * Math.PI * 2, r = 120 + Math.random() * 220;
      p.style.left = '50%';
      p.style.top = '40%';
      p.style.background = colors[i % colors.length];
      p.style.setProperty('--dx', Math.cos(a) * r + 'px');
      p.style.setProperty('--dy', Math.sin(a) * r + 160 + 'px');
      p.style.setProperty('--r', (Math.random() * 720 - 360) + 'deg');
      p.style.animationDelay = Math.random() * 0.08 + 's';
      box.appendChild(p);
    }
    document.body.appendChild(box);
    setTimeout(function () { box.remove(); }, 1500);
  }

  // ─── Events ─────────────────────────────────────────────────────────

  function wire() {
    document.addEventListener('click', function (e) {
      var t = e.target.closest('[data-act], [data-open], [data-week], [data-close], [data-unlock-edit], [data-go], [data-home], [data-new-race], [data-edit-race], [data-open-builder]');
      if (!t) return;
      if (t.hasAttribute('data-go')) {
        if (e.metaKey || e.ctrlKey || e.shiftKey) return;
        e.preventDefault();
        go(t.getAttribute('data-go'));
      } else if (t.hasAttribute('data-home')) {
        e.preventDefault();
        go(null);
      } else if (t.hasAttribute('data-new-race')) {
        openSheet({ type: 'new' });
      } else if (t.hasAttribute('data-edit-race')) {
        withEdit(function () { openSheet({ type: 'race' }); });
      } else if (t.hasAttribute('data-open-builder')) {
        openBuilder();
      } else if (t.hasAttribute('data-act')) {
        if (t.getAttribute('data-act') === 'done') quickDone(state.today);
        else withEdit(function () { openSheet({ type: 'day', date: state.today }); });
      } else if (t.hasAttribute('data-open')) {
        openSheet({ type: 'day', date: t.getAttribute('data-open') });
      } else if (t.hasAttribute('data-week')) {
        state.viewWeek = Number(t.getAttribute('data-week'));
        renderWeek();
        renderChart();
      } else if (t.hasAttribute('data-close')) {
        closeSheet();
      } else if (t.hasAttribute('data-unlock-edit')) {
        withEdit(function () { renderSheet(); });
      }
    });

    // A logo that fails to load falls back to the race's initials.
    document.addEventListener('error', function (e) {
      var img = e.target;
      if (img && img.hasAttribute && img.hasAttribute('data-logo-img')) {
        var box = img.parentNode;
        box.classList.remove('has-img');
        box.innerHTML = '<b>' + esc(img.getAttribute('data-initials')) + '</b>';
      }
    }, true);

    document.addEventListener('keydown', function (e) {
      if (e.key === 'Escape') {
        if (!$('[data-pad]').hidden) closePad();
        else if (!$('[data-sheet]').hidden) closeSheet();
      }
      var wk = e.target.closest && e.target.closest('[data-week]');
      if (wk && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); wk.dispatchEvent(new MouseEvent('click', { bubbles: true })); }
    });

    $('[data-sheet-scrim]').addEventListener('click', function () { closeSheet(); });
    $('[data-week-prev]').addEventListener('click', function () { if (state.viewWeek > 0) { state.viewWeek--; renderWeek(); renderChart(); } });
    $('[data-week-next]').addEventListener('click', function () { if (state.viewWeek < numWeeks() - 1) { state.viewWeek++; renderWeek(); renderChart(); } });

    $('[data-lock]').addEventListener('click', function () {
      if (!race()) return;
      if (!race().canEdit) return withEdit(function () {});
      raceApi('/lock', { method: 'POST' }).then(function () {
        race().canEdit = false;
        renderLock();
        if (state.sheet) { if (state.sheet.type === 'day') renderSheet(); else closeSheet(); }
        toast('Locked on this device');
      });
    });

    // Swipe the week list left/right to change weeks.
    var sx = null, sy = null;
    var list = $('[data-days]');
    list.addEventListener('touchstart', function (e) { sx = e.touches[0].clientX; sy = e.touches[0].clientY; }, { passive: true });
    list.addEventListener('touchend', function (e) {
      if (sx == null) return;
      var dx = e.changedTouches[0].clientX - sx, dy = e.changedTouches[0].clientY - sy;
      sx = null;
      if (Math.abs(dx) < 60 || Math.abs(dy) > Math.abs(dx)) return;
      var btn = dx < 0 ? $('[data-week-next]') : $('[data-week-prev]');
      if (!btn.disabled) btn.click();
    });

    // Day rolled over while the tab sat open (e.g. phone left on overnight).
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'visible' && todayStr() !== state.today) {
        state.today = todayStr();
        if (state.view === 'race') { state.viewWeek = weekOf(state.today); renderRace(); }
        else if (state.view === 'list') renderList();
      }
    });

    window.addEventListener('popstate', route);
    wirePad();
  }

  wire();
  route();
})();
