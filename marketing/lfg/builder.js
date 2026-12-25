// LFG plan builder: turns a few inputs into a week-by-week plan.
// Pure planning logic (LFGBuilder.build) plus the builder form (LFGBuilder.mount).
// Runs entirely in the browser; lfg.js sends the result to PUT /races/:id/plan.

(function () {
  'use strict';

  var DOW = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun']; // index 0 = Monday
  var DOW_LONG = ['Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday', 'Sunday'];

  function r05(n) { return Math.round(n * 2) / 2; }
  function W() { return window.LFGWorkouts; }
  function r1(n) { return Math.round(n * 10) / 10; }
  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }

  function parse(s) { var p = s.split('-'); return new Date(+p[0], +p[1] - 1, +p[2]); }
  function diffDays(a, b) { return Math.round((parse(b) - parse(a)) / 86400000); }
  function monIdx(s) { return (parse(s).getDay() + 6) % 7; }

  function kindOf(distance) {
    if (distance >= 26) return 'marathon';
    if (distance >= 13) return 'half';
    if (distance >= 6) return '10k';
    return '5k';
  }

  var BY_KIND = {
    marathon: { start: 20, peak: 40, cap: 20, taper: 3 },
    half: { start: 15, peak: 30, cap: 12, taper: 2 },
    '10k': { start: 12, peak: 25, cap: 9, taper: 1 },
    '5k': { start: 10, peak: 20, cap: 7, taper: 1 },
  };

  /** Where the plan starts: this week if the build is under way, else week 1. */
  function firstWeek(ctx) {
    var n = Math.ceil(ctx.days.length / 7);
    if (ctx.today <= ctx.days[0].date) return 0;
    return clamp(Math.floor(diffDays(ctx.days[0].date, ctx.today) / 7), 0, n - 1);
  }

  function defaults(ctx) {
    var k = BY_KIND[kindOf(ctx.race.distance)];
    // Start from what you've actually been running lately, if anything.
    var recent = ctx.days.filter(function (d) {
      var ago = diffDays(d.date, ctx.today);
      return ago >= 1 && ago <= 7;
    }).reduce(function (a, d) { return a + (d.actualMiles || 0); }, 0);
    var o = {
      startMiles: recent > 0 ? r05(recent) : k.start,
      peakMiles: k.peak,
      increasePct: 10,
      goalSec: ctx.race.goalSec || null,
      runDays: [1, 2, 3, 5, 6], // Mon and Fri off
      longDay: 6,               // Sunday
      workoutDay: 2,            // Wednesday (-1 = none): speed work
      tempoDay: -1,             // second workout: progression, alternator, race-pace blocks
      longCap: k.cap,
      cutEvery: 4,              // 0 = no cutbacks
      cutPct: 20,
      taperWeeks: k.taper,      // includes race week
    };
    o.tempoDay = pickTempoDay(o);
    return o;
  }

  /**
   * A second workout day only for 5+ run days. Prefer a day with rest on both
   * sides of the other hard days; otherwise the day before the long run, as
   * in the coached Indy build (Wed speed, Sat tempo, Sun long).
   */
  function pickTempoDay(o) {
    var runs = o.runDays.slice().sort();
    if (runs.length < 5) return -1;
    var hard = [o.longDay, o.workoutDay].filter(function (d) { return d >= 0; });
    var free = runs.filter(function (d) { return hard.indexOf(d) < 0; });
    var apart = free.filter(function (d) {
      return hard.every(function (h) { var gap = Math.abs(d - h); return Math.min(gap, 7 - gap) > 1; });
    });
    if (apart.length) return apart[0];
    var before = (o.longDay + 6) % 7;
    return free.indexOf(before) >= 0 ? before : -1;
  }

  function taperFactors(count) {
    if (count <= 0) return [];
    if (count === 1) return [0.65];
    if (count === 2) return [0.75, 0.55];
    if (count === 3) return [0.8, 0.65, 0.5];
    var out = [];
    for (var i = 0; i < count; i++) out.push(0.85 - (0.35 * i) / (count - 1));
    return out;
  }

  /** Volumes for the build weeks only (before the taper). */
  function buildVolumes(o, buildWeeks, inc) {
    var vols = [], kinds = [], base = o.startMiles;
    for (var i = 0; i < buildWeeks; i++) {
      var cut = o.cutEvery > 0 && i > 0 && (i + 1) % o.cutEvery === 0 && i !== buildWeeks - 1;
      if (i === 0) { vols.push(base); kinds.push('build'); continue; }
      if (cut) { vols.push(base * (1 - o.cutPct / 100)); kinds.push('cut'); continue; }
      base = Math.min(Math.max(o.peakMiles, o.startMiles), base * (1 + inc));
      vols.push(base); kinds.push('build');
    }
    return { vols: vols, kinds: kinds };
  }

  /** Split one week's miles across its run days. */
  function shapeWeek(o, vol) {
    var runs = o.runDays.slice().sort();
    var miles = [null, null, null, null, null, null, null];
    var label = [null, null, null, null, null, null, null];
    var notes = [null, null, null, null, null, null, null];
    if (!runs.length || vol <= 0) return { miles: miles, label: label, notes: notes };
    var longDay = runs.indexOf(o.longDay) >= 0 ? o.longDay : runs[runs.length - 1];
    var others = runs.filter(function (d) { return d !== longDay; });
    // Long-run share of the week: bigger for longer races, and when there are few run days.
    var share = { marathon: 0.4, half: 0.35, '10k': 0.3, '5k': 0.3 }[o.kind] || 0.3;
    if (runs.length <= 3) share = Math.max(share, 0.4);
    var long = others.length ? Math.min(o.longCap, r05(vol * share)) : r05(vol);
    miles[longDay] = long;
    label[longDay] = 'Long run';
    if (others.length) {
      var each = Math.max(1, r05((vol - long) / others.length));
      others.forEach(function (d) { miles[d] = each; });
      // Put any rounding remainder on the first easy day (in half miles).
      var diff = r05(vol - long - each * others.length);
      var fix = others.filter(function (d) { return d !== o.workoutDay; })[0];
      if (fix == null) fix = others[0];
      miles[fix] = Math.max(1, r05(miles[fix] + diff));
      if (others.indexOf(o.workoutDay) >= 0) {
        label[o.workoutDay] = 'Workout';
        notes[o.workoutDay] = 'Tempo or intervals, warm-up and cool-down included';
      }
    }
    return { miles: miles, label: label, notes: notes, longDay: longDay };
  }

  // ─── Workouts ───────────────────────────────────────────────────────

  /** Which phase a build week is in: base (first ~30%), peak (last ~30%), or build. */
  function phaseOf(i, buildWeeks) {
    if (buildWeeks < 4) return 'build';
    var base = Math.max(1, Math.round(buildWeeks * 0.3));
    var peak = Math.max(2, Math.round(buildWeeks * 0.3));
    if (i < base) return 'base';
    if (i >= buildWeeks - peak) return 'peak';
    return 'build';
  }

  /**
   * Turn the week's "Workout" placeholders into real sessions, sized to this
   * week's miles and the runner's paces, then re-balance easy days so the
   * week still adds up.
   * info: { vol, kind: build|cut|taper, phase, progress, turn }
   */
  function applyWorkouts(o, shape, info) {
    var W = window.LFGWorkouts;
    shape.steps = [null, null, null, null, null, null, null];
    shape.short = [null, null, null, null, null, null, null];
    if (!W) return;
    var ctx = W.contextFor(o.kind, o.pace, info.vol, info.progress);
    var runs = o.runDays.filter(function (d) { return shape.miles[d] != null; });
    var hard = [];

    function put(d, res, short) {
      shape.label[d] = res.title;
      shape.steps[d] = res.steps || null;
      shape.notes[d] = W.summarize(res.steps, res.sub);
      shape.short[d] = short;
      if (res.steps) shape.miles[d] = r05(W.total(res.steps));
      hard.push(d);
    }

    var speedDay = runs.indexOf(o.workoutDay) >= 0 && o.workoutDay !== shape.longDay ? o.workoutDay : -1;
    var tempoDay = runs.indexOf(o.tempoDay) >= 0 && o.tempoDay !== shape.longDay && o.tempoDay !== speedDay ? o.tempoDay : -1;
    var R = W.rotation;

    if (speedDay >= 0) {
      var id;
      if (info.kind === 'taper') id = 'sharpen';
      else if (info.kind === 'cut') id = 'hills';
      else { var list = R.speed[info.phase]; id = list[info.turn % list.length]; }
      var lighter = info.kind === 'cut' ? W.contextFor(o.kind, o.pace, info.vol, info.progress * 0.4) : ctx;
      put(speedDay, W.lib[id](shape.miles[speedDay], lighter), 'Speed');
    }
    if (tempoDay >= 0) {
      if (info.kind === 'build') {
        var tl = R.tempo[info.phase];
        put(tempoDay, W.lib[tl[info.turn % tl.length]](shape.miles[tempoDay], ctx), 'Tempo');
      } else {
        put(tempoDay, W.lib.strides(shape.miles[tempoDay], ctx), 'Strides');
      }
    }

    // Long run: marathon and half builds finish some long runs at race pace.
    var L = shape.longDay;
    if (L != null && shape.miles[L] != null) {
      var finish = 0;
      if (info.kind === 'build' && info.phase !== 'base' && (o.kind === 'marathon' || o.kind === 'half') && info.turn % 2 === 1) {
        var long = shape.miles[L];
        finish = o.kind === 'marathon'
          ? clamp(Math.round(long * (0.15 + 0.25 * info.progress)), 2, 8)
          : clamp(Math.round(long * 0.25), 2, 4);
        if (long - finish < 4) finish = 0;
      }
      var lr = W.longRun(shape.miles[L], finish, ctx);
      shape.label[L] = lr.title;
      shape.steps[L] = lr.steps;
      shape.notes[L] = lr.sub;
      shape.short[L] = 'Long';
    }

    // Strides on one easy day a week (not in the taper).
    var easy = runs.filter(function (d) { return d !== L && hard.indexOf(d) < 0; });
    if (info.kind !== 'taper' && easy.length >= 2 && shape.short.indexOf('Strides') < 0) {
      var sd = easy[easy.length - 1];
      shape.label[sd] = 'Easy + strides';
      shape.notes[sd] = '6×20 sec strides at the end';
      shape.short[sd] = 'Strides';
      easy = easy.filter(function (d) { return d !== sd; }).concat([sd]);
    }

    // Re-balance: workouts set their own distance, easy days absorb the rest.
    var diff = r05(info.vol - shape.miles.reduce(function (a, m) { return a + (m || 0); }, 0));
    var minEasy = info.vol >= 25 ? 3 : 2;
    var guard = 0;
    while (Math.abs(diff) >= 0.5 && easy.length && guard++ < 200) {
      var moved = false;
      for (var k = 0; k < easy.length && Math.abs(diff) >= 0.5; k++) {
        var d = easy[k];
        if (diff > 0) { shape.miles[d] += 0.5; diff -= 0.5; moved = true; }
        else if (shape.miles[d] - 0.5 >= minEasy) { shape.miles[d] -= 0.5; diff += 0.5; moved = true; }
      }
      if (!moved) break;
    }
  }

  /** Race week: a few short runs, then the race. */
  function shapeRaceWeek(o, ctx, preVol) {
    var raceDow = monIdx(ctx.race.raceDate);
    var miles = [null, null, null, null, null, null, null];
    var label = [null, null, null, null, null, null, null];
    var notes = [null, null, null, null, null, null, null];
    var before = o.runDays.filter(function (d) { return d < raceDow; }).sort();
    if (before.length) {
      var each = clamp(r05(preVol / before.length), 2, 6);
      before.forEach(function (d) { miles[d] = each; });
      var last = before[before.length - 1];
      if (last === raceDow - 1) {
        miles[last] = Math.min(3, each);
        label[last] = 'Shakeout';
        notes[last] = 'Easy, with a few strides';
      }
    }
    miles[raceDow] = ctx.race.distance;
    label[raceDow] = ctx.race.name;
    return { miles: miles, label: label, notes: notes };
  }

  function simulatePeak(o, buildWeeks, inc) {
    var v = buildVolumes(o, buildWeeks, inc).vols;
    return v.length ? Math.max.apply(null, v) : o.startMiles;
  }

  /**
   * Build a plan.
   * ctx: { race: {name, distance, raceDate}, days: race.days, today }
   * Returns weeks (from the first planned week to race week), per-day output,
   * totals and warnings.
   */
  function build(ctx, o) {
    var errors = [], warnings = [];
    var totalWeeks = Math.ceil(ctx.days.length / 7);
    var first = firstWeek(ctx);
    var n = totalWeeks - first; // weeks we're planning, incl. race week
    var inc = (Number(o.increasePct) || 0) / 100;
    o.kind = kindOf(ctx.race.distance);

    if (!(o.startMiles > 0)) errors.push('Enter the miles you’re running per week now.');
    if (!(o.peakMiles > 0)) errors.push('Enter a peak weekly mileage.');
    if (!o.runDays.length) errors.push('Pick at least one run day.');
    if (inc < 0 || inc > 0.5) errors.push('Weekly increase should be between 0% and 50%.');
    if (o.goalSec !== null && o.goalSec !== undefined && !(o.goalSec > 0)) errors.push('Goal time should look like 3:05:00 (or 45:00 for shorter races).');
    o.pace = window.LFGWorkouts && o.goalSec > 0 ? window.LFGWorkouts.paces(o.goalSec, ctx.race.distance) : null;
    if (o.goalSec > 0 && !o.pace) errors.push('That goal time doesn’t look right for this distance.');
    if (errors.length) return { errors: errors, warnings: warnings, weeks: [] };

    var taper = clamp(o.taperWeeks, 1, n);
    var buildWeeks = n - taper;
    var bv = buildVolumes(o, buildWeeks, inc);
    var peakHit = bv.vols.length ? Math.max.apply(null, bv.vols) : o.startMiles;
    var peakRef = Math.max(peakHit, o.startMiles);

    var weeks = [];
    var turns = {}; // per-phase count of full build weeks, to rotate workouts
    for (var i = 0; i < n; i++) {
      var wIdx = first + i;
      var days = ctx.days.slice(wIdx * 7, wIdx * 7 + 7);
      var kind, vol, shape;
      if (i < buildWeeks) {
        kind = bv.kinds[i];
        vol = r05(bv.vols[i]);
        shape = shapeWeek(o, vol);
        var phase = phaseOf(i, buildWeeks);
        var turn = turns[phase] || 0;
        if (kind === 'build') turns[phase] = turn + 1;
        applyWorkouts(o, shape, { vol: vol, kind: kind, phase: phase, progress: buildWeeks > 1 ? i / (buildWeeks - 1) : 1, turn: turn });
      } else if (i < n - 1) {
        kind = 'taper';
        vol = r05(peakRef * taperFactors(taper - 1)[i - buildWeeks]);
        shape = shapeWeek(o, vol);
        applyWorkouts(o, shape, { vol: vol, kind: kind, phase: 'peak', progress: 1, turn: 0 });
      } else {
        kind = 'race';
        shape = shapeRaceWeek(o, ctx, peakRef * 0.25);
      }
      var sum = shape.miles.reduce(function (a, m) { return a + (m || 0); }, 0);
      weeks.push({
        index: wIdx,
        kind: kind,
        miles: r1(sum),
        long: kind === 'race' ? null : Math.max.apply(null, shape.miles.map(function (m) { return m || 0; })),
        days: days.map(function (d, k) {
          return { date: d.date, plannedMiles: shape.miles[k], workout: shape.label[k], notes: shape.notes[k], coachNotes: null, steps: shape.steps ? shape.steps[k] : null, short: shape.short ? shape.short[k] : null };
        }),
      });
    }

    // ─── Warnings ───
    var target = Math.max(o.peakMiles, o.startMiles);
    if (o.peakMiles <= o.startMiles) {
      warnings.push({ level: 'info', text: 'Your peak is at or below your starting miles, so the build holds steady instead of climbing.' });
    } else if (peakHit < target - 0.5) {
      var lo = inc, hi = 0.5;
      if (simulatePeak(o, buildWeeks, hi) < target - 0.5) {
        warnings.push({ level: 'warn', text: 'You’ll top out at ' + r1(peakHit) + ' mi/week, not ' + r1(target) + '. Even big weekly jumps can’t get there in ' + buildWeeks + ' build weeks. Start from more miles, start training earlier, or lower the peak.' });
      } else {
        for (var it = 0; it < 30; it++) { var mid = (lo + hi) / 2; if (simulatePeak(o, buildWeeks, mid) >= target - 0.5) hi = mid; else lo = mid; }
        warnings.push({ level: 'warn', text: 'At ' + Math.round(inc * 100) + '% a week you’ll top out at ' + r1(peakHit) + ' mi/week, not ' + r1(target) + '. To get there, increase about ' + Math.ceil(hi * 100) + '% a week, start from more miles, or start training earlier.' });
      }
    }
    if (inc > 0.15) warnings.push({ level: 'warn', text: 'Increases over 10–15% a week raise injury risk.' });
    if (buildWeeks < 4) warnings.push({ level: 'warn', text: 'Only ' + buildWeeks + ' build week' + (buildWeeks === 1 ? '' : 's') + ' before the taper. That’s a short build for this race.' });
    var lopsided = weeks.some(function (w) { return w.kind !== 'race' && w.miles > 0 && w.long > w.miles * 0.5 && o.runDays.length > 1; });
    if (lopsided) warnings.push({ level: 'info', text: 'Some long runs are more than half the week. Add a run day or lower the long-run cap.' });

    var buildOnly = weeks.filter(function (w) { return w.kind !== 'race'; });
    var peakWeek = buildOnly.reduce(function (best, w) { return !best || w.miles > best.miles ? w : best; }, null);
    return {
      errors: [],
      warnings: warnings,
      weeks: weeks,
      first: first,
      peak: peakWeek ? peakWeek.miles : 0,
      peakWeek: peakWeek,
      longest: buildOnly.reduce(function (m, w) { return Math.max(m, w.long || 0); }, 0),
      total: r1(weeks.reduce(function (a, w) { return a + w.miles; }, 0)),
    };
  }

  /** The days the builder will write: today onward, never a logged run. */
  function output(ctx, plan) {
    var out = {}, count = 0;
    plan.weeks.forEach(function (w) {
      w.days.forEach(function (d) {
        if (d.date < ctx.today) return;
        var cur = ctx.byDate[d.date];
        if (cur && cur.actualMiles != null) return;
        // Workouts the builder picked are suggestions: speed, tempo, strides, fast-finish long runs.
        var suggested = !!d.steps || (!!d.short && d.short !== 'Long');
        out[d.date] = { plannedMiles: d.plannedMiles, workout: d.workout, notes: d.notes, coachNotes: null, steps: d.steps || null, suggested: suggested };
        count++;
      });
    });
    return { days: out, count: count };
  }

  // ─── Form ───────────────────────────────────────────────────────────

  function esc(s) {
    return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
      return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
    });
  }

  function chartSvg(plan, totalWeeks) {
    var weeks = plan.weeks;
    if (!weeks.length) return '';
    var max = Math.max.apply(null, weeks.map(function (w) { return w.miles; }).concat([10]));
    var W = 600, H = 150, padB = 18, padT = 16, plotH = H - padB - padT;
    var slot = W / weeks.length, bw = Math.max(4, slot * 0.64);
    var bars = weeks.map(function (w, i) {
      var h = Math.max(2, (w.miles / max) * plotH);
      var x = i * slot + (slot - bw) / 2;
      var isPeak = plan.peakWeek && w === plan.peakWeek;
      return '<g class="b-' + w.kind + (isPeak ? ' b-peak' : '') + '">' +
        '<rect x="' + x + '" y="' + (padT + plotH - h) + '" width="' + bw + '" height="' + h + '" rx="2.5"/>' +
        (isPeak || weeks.length <= 12 ? '<text class="v" x="' + (x + bw / 2) + '" y="' + (padT + plotH - h - 4) + '">' + w.miles + '</text>' : '') +
        '<text class="l" x="' + (x + bw / 2) + '" y="' + (H - 4) + '">' + (w.kind === 'race' ? 'RACE' : (w.index + 1)) + '</text></g>';
    }).join('');
    return '<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="Planned weekly miles, ' + weeks.length + ' weeks">' + bars + '</svg>';
  }

  function peakWeekRow(plan) {
    var w = plan.peakWeek;
    if (!w) return '';
    return '<div class="b-week"><div class="b-week-title">Peak week · week ' + (w.index + 1) + '</div><div class="b-week-days">' +
      w.days.map(function (d, k) {
        return '<div class="' + (d.plannedMiles ? '' : 'off') + '"><span>' + DOW[k] + '</span><b>' + (d.plannedMiles || '–') + '</b>' +
          (d.workout ? '<small>' + esc(d.short || (d.workout === 'Long run' ? 'Long' : d.workout === 'Workout' ? 'Work' : d.workout)) + '</small>' : '<small>&nbsp;</small>') + '</div>';
      }).join('') + '</div></div>';
  }

  function numField(name, label, value, hint, step) {
    return '<div class="field"><label for="b-' + name + '">' + label + (hint ? ' <span class="hint">' + hint + '</span>' : '') + '</label>' +
      '<input class="inp" id="b-' + name + '" name="' + name + '" inputmode="decimal" value="' + esc(value) + '"' + (step ? ' data-step="' + step + '"' : '') + ' /></div>';
  }

  function selectField(name, label, options, value) {
    return '<div class="field"><label for="b-' + name + '">' + label + '</label><select class="inp" id="b-' + name + '" name="' + name + '">' +
      options.map(function (op) { return '<option value="' + op[0] + '"' + (String(op[0]) === String(value) ? ' selected' : '') + '>' + esc(op[1]) + '</option>'; }).join('') +
      '</select></div>';
  }

  /**
   * Render the builder into `el`.
   * ctx: { race, days, byDate, today, hasPlan }
   * onApply(daysMap, count) → Promise; resolves when saved.
   */
  function mount(el, ctx, onApply) {
    var o = defaults(ctx);
    var confirmArmed = false;

    function dayChips() {
      return '<div class="b-days" role="group" aria-label="Run days">' + DOW.map(function (d, i) {
        return '<button type="button" data-run-day="' + i + '" aria-pressed="' + (o.runDays.indexOf(i) >= 0) + '">' + d.charAt(0) + '<span>' + d + '</span></button>';
      }).join('') + '</div>';
    }

    function runDayOptions(includeNone) {
      var ops = includeNone ? [[-1, 'None']] : [];
      return ops.concat(o.runDays.slice().sort().map(function (d) { return [d, DOW_LONG[d]]; }));
    }

    el.innerHTML =
      '<form class="builder" data-builder novalidate>' +
        '<div class="row3">' +
          numField('startMiles', 'Miles/week now', o.startMiles) +
          numField('peakMiles', 'Peak miles/week', o.peakMiles) +
          numField('increasePct', 'Weekly increase', o.increasePct, '%') +
        '</div>' +
        '<div class="b-goal">' +
          '<div class="field"><label for="b-goal">Goal time <span class="hint">sets workout paces</span></label>' +
            '<input class="inp" id="b-goal" name="goal" value="' + esc(o.goalSec && W() ? W().fmtTime(o.goalSec) : '') + '" placeholder="' + (ctx.race.distance >= 13 ? 'e.g. 3:05:00' : 'e.g. 24:30') + '" inputmode="numeric" /></div>' +
          '<div class="b-paces" data-b-paces></div>' +
        '</div>' +
        '<div class="b-preview" data-b-preview></div>' +
        '<div class="sect"><div class="sect-title">Week shape</div>' +
          '<div class="field"><span class="lbl">Run days</span>' + dayChips() + '</div>' +
          '<div class="row3" data-b-shape></div>' +
        '</div>' +
        '<div class="sect"><div class="sect-title">Rhythm</div>' +
          '<div class="row3">' +
            selectField('cutEvery', 'Cutback week', [[0, 'None'], [3, 'Every 3rd'], [4, 'Every 4th'], [5, 'Every 5th']], o.cutEvery) +
            numField('cutPct', 'Cutback drop', o.cutPct, '%') +
            selectField('taperWeeks', 'Taper', [[1, 'Race week only'], [2, '2 weeks'], [3, '3 weeks'], [4, '4 weeks']], o.taperWeeks) +
          '</div>' +
        '</div>' +
        '<div class="sheet-actions sticky">' +
          '<button class="btn ghost" type="button" data-close>Cancel</button>' +
          '<button class="btn solid" type="submit" data-b-apply>Use this plan</button>' +
        '</div>' +
      '</form>';

    var form = el.querySelector('[data-builder]');

    function renderShape() {
      if (o.runDays.indexOf(o.longDay) < 0) o.longDay = o.runDays.length ? o.runDays.slice().sort()[o.runDays.length - 1] : 6;
      if (o.workoutDay !== -1 && (o.runDays.indexOf(o.workoutDay) < 0 || o.workoutDay === o.longDay)) o.workoutDay = -1;
      if (o.tempoDay !== -1 && (o.runDays.indexOf(o.tempoDay) < 0 || o.tempoDay === o.longDay || o.tempoDay === o.workoutDay)) o.tempoDay = -1;
      el.querySelector('[data-b-shape]').innerHTML =
        selectField('longDay', 'Long run day', runDayOptions(false), o.longDay) +
        numField('longCap', 'Long run cap', o.longCap, 'mi') +
        selectField('workoutDay', 'Speed workout', runDayOptions(true).filter(function (op) { return op[0] !== o.longDay; }), o.workoutDay) +
        selectField('tempoDay', 'Tempo workout', runDayOptions(true).filter(function (op) { return op[0] !== o.longDay && op[0] !== o.workoutDay; }), o.tempoDay);
    }

    function read() {
      function n(name) { var v = String(form[name].value).trim().replace(',', '.'); return v === '' ? NaN : Number(v); }
      o.startMiles = n('startMiles');
      o.peakMiles = n('peakMiles');
      o.increasePct = n('increasePct');
      o.longDay = Number(form.longDay.value);
      o.longCap = n('longCap') > 0 ? n('longCap') : 99;
      o.workoutDay = Number(form.workoutDay.value);
      o.tempoDay = Number(form.tempoDay.value);
      o.goalSec = W() ? W().parseGoal(form.goal.value, ctx.race.distance) : null;
      o.cutEvery = Number(form.cutEvery.value);
      o.cutPct = clamp(n('cutPct') || 0, 0, 60);
      o.taperWeeks = Number(form.taperWeeks.value);
    }

    var plan = null;

    function update() {
      read();
      plan = build(ctx, o);
      confirmArmed = false;
      var apply = form.querySelector('[data-b-apply]');
      apply.textContent = ctx.hasPlan ? 'Replace plan' : 'Use this plan';
      apply.disabled = plan.errors.length > 0;
      renderPaces();
      var box = el.querySelector('[data-b-preview]');
      if (plan.errors.length) {
        box.innerHTML = '<div class="b-msgs">' + plan.errors.map(function (e) { return '<p class="b-msg warn">' + esc(e) + '</p>'; }).join('') + '</div>';
        return;
      }
      var started = plan.first > 0;
      box.innerHTML =
        '<div class="b-chart">' + chartSvg(plan) + '</div>' +
        '<div class="b-key"><span><i class="k-build"></i>Build</span>' + (o.cutEvery ? '<span><i class="k-cut"></i>Cutback</span>' : '') + '<span><i class="k-taper"></i>Taper</span><span><i class="k-race"></i>Race week</span></div>' +
        '<div class="b-summary">' +
          '<div><b>' + plan.weeks.length + '</b><span>weeks' + (started ? ' left' : '') + '</span></div>' +
          '<div><b>' + plan.peak + '</b><span>peak mi/wk</span></div>' +
          '<div><b>' + plan.longest + '</b><span>longest run</span></div>' +
          '<div><b>' + Math.round(plan.total) + '</b><span>total mi</span></div>' +
        '</div>' +
        peakWeekRow(plan) +
        (plan.warnings.length ? '<div class="b-msgs">' + plan.warnings.map(function (w) { return '<p class="b-msg ' + w.level + '">' + esc(w.text) + '</p>'; }).join('') + '</div>' : '') +
        '<p class="b-fine">' + (started ? 'Starts with this week. Earlier weeks stay as they are. ' : '') + 'Logged runs are never changed.</p>';
    }

    function renderPaces() {
      var box = el.querySelector('[data-b-paces]');
      var p = o.pace;
      if (!p) {
        box.innerHTML = '<p class="b-fine">No goal? Workouts use effort (“5K effort”, “marathon effort”) instead of paces.</p>';
        return;
      }
      var f = W().fmtPace;
      var kind = kindOf(ctx.race.distance);
      var rows = [['Easy', f(p.E - 15) + '–' + f(p.E + 30)]];
      if (kind === 'marathon') rows.push(['Marathon', f(p.M)]);
      rows.push(['Half', f(p.H)], ['Threshold', f(p.T)], ['5K effort', f(p.I)]);
      if (kind === 'marathon') rows.push(['Yasso 800', f(p.Y / 2)]);
      box.innerHTML = rows.map(function (r) { return '<span><small>' + r[0] + '</small><b>' + r[1] + '</b></span>'; }).join('');
    }

    renderShape();
    update();

    form.addEventListener('input', function (e) { if (e.target.name) update(); });
    form.addEventListener('change', function (e) {
      if (e.target.name === 'longDay' || e.target.name === 'workoutDay') { read(); renderShape(); }
      update();
    });
    form.addEventListener('click', function (e) {
      var b = e.target.closest('[data-run-day]');
      if (!b) return;
      var d = Number(b.getAttribute('data-run-day'));
      var at = o.runDays.indexOf(d);
      if (at >= 0) o.runDays.splice(at, 1); else o.runDays.push(d);
      b.setAttribute('aria-pressed', String(at < 0));
      read();
      renderShape();
      update();
    });
    form.addEventListener('submit', function (e) {
      e.preventDefault();
      if (!plan || plan.errors.length) return;
      var apply = form.querySelector('[data-b-apply]');
      if (ctx.hasPlan && !confirmArmed) {
        confirmArmed = true;
        apply.textContent = 'Tap again to replace';
        return;
      }
      var out = output(ctx, plan);
      apply.disabled = true;
      apply.textContent = 'Saving…';
      onApply(out.days, out.count, { goalSec: o.goalSec > 0 ? Math.round(o.goalSec) : null }).catch(function () {
        apply.disabled = false;
        apply.textContent = ctx.hasPlan ? 'Replace plan' : 'Use this plan';
        confirmArmed = false;
      });
    });
  }

  window.LFGBuilder = { build: build, defaults: defaults, output: output, mount: mount };
})();
