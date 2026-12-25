// LFG workout library: training paces from a goal time, and structured
// workouts (warm-up, reps, recoveries, cool-down) sized to the runner.
//
// Workouts are modeled on a real coached build: mixed mile intervals
// (¼-½-1-½-1-½), Yasso 800s, mile repeats, hill repeats, 400/800/1600
// ladders, halves + a marathon-pace mile, progression runs, alternators,
// marathon-pace blocks and long runs with a fast finish.
//
// Sizing rules (so a 25 mi/week runner and a 70 mi/week runner get the same
// workout at different doses):
//   - fast rep volume (5K/10K effort) stays near 8% of the week
//   - threshold volume near 10% of the week
//   - race-pace volume near 20% of the week
//   - a workout never runs more than about a mile over the day's budget
// Paces come from the goal time using Jack Daniels' VDOT formulas. With no
// goal time, steps carry effort words ("5K effort") instead of paces.

(function () {
  'use strict';

  var M_PER_MI = 1609.344;

  function clamp(n, a, b) { return Math.max(a, Math.min(b, n)); }
  function r05(n) { return Math.round(n * 2) / 2; }
  function r2(n) { return Math.round(n * 100) / 100; }
  function r1(n) { return Math.round(n * 10) / 10; }
  function r5s(sec) { return Math.round(sec / 5) * 5; }

  // ─── Paces ──────────────────────────────────────────────────────────

  function vo2(v) { return -4.6 + 0.182258 * v + 0.000104 * v * v; } // v in m/min
  function pctMax(t) { return 0.8 + 0.1894393 * Math.exp(-0.012778 * t) + 0.2989558 * Math.exp(-0.1932605 * t); }
  function vdotFor(mi, sec) { var t = sec / 60; return vo2(mi * M_PER_MI / t) / pctMax(t); }
  function velFor(vo) { var a = 0.000104, b = 0.182258, c = -4.6 - vo; return (-b + Math.sqrt(b * b - 4 * a * c)) / (2 * a); }
  function paceAt(V, frac) { return M_PER_MI / velFor(V * frac) * 60; } // sec per mile
  function raceSec(V, mi) {
    var lo = mi * 150, hi = mi * 1500; // seconds
    for (var i = 0; i < 60; i++) { var mid = (lo + hi) / 2; if (vdotFor(mi, mid) > V) lo = mid; else hi = mid; }
    return (lo + hi) / 2;
  }

  /** Training paces (sec/mile) for a goal time over a race distance, or null. */
  function paces(goalSec, distance) {
    if (!(goalSec > 0) || !(distance > 0)) return null;
    var V = vdotFor(distance, goalSec);
    if (!(V >= 20 && V <= 90)) return null;
    var p = {
      vdot: Math.round(V * 10) / 10,
      race: goalSec / distance,
      E: paceAt(V, 0.67), // middle of the easy range; easy is by feel
      M: distance >= 26 ? goalSec / distance : raceSec(V, 26.2) / 26.2,
      H: distance >= 13 && distance < 14 ? goalSec / distance : raceSec(V, 13.1) / 13.1,
      T: paceAt(V, 0.88),
      I: paceAt(V, 0.975),
    };
    p.R = p.I - 20;
    // Yasso 800s: a 3:05 marathon goal means 800s in 3:05 (so per mile, double it).
    p.Y = distance >= 26 ? (goalSec / 60) * 2 : p.I;
    Object.keys(p).forEach(function (k) { if (k !== 'vdot') p[k] = Math.round(p[k]); });
    return p;
  }

  function fmtPace(sec) {
    sec = Math.round(sec);
    var m = Math.floor(sec / 60), s = sec % 60;
    return m + ':' + (s < 10 ? '0' : '') + s;
  }

  function fmtTime(sec) {
    sec = Math.round(sec);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return (h ? h + ':' + (m < 10 ? '0' : '') : '') + m + ':' + (s < 10 ? '0' : '') + s;
  }

  /** "3:05", "3:05:00", "1:32:10", "45:00" → seconds (h:mm for 2 parts if ≥ 2 marathon-ish). */
  function parseGoal(str, distance) {
    var s = String(str || '').trim();
    if (!s) return null;
    if (!/^\d{1,2}(:\d{1,2}){1,2}$/.test(s)) return NaN;
    var parts = s.split(':').map(Number);
    if (parts.length === 3) return parts[1] > 59 || parts[2] > 59 ? NaN : parts[0] * 3600 + parts[1] * 60 + parts[2];
    // Two parts: h:mm for half and up ("3:05"), mm:ss for shorter races ("22:30").
    return distance >= 13 ? parts[0] * 3600 + parts[1] * 60 : parts[0] * 60 + parts[1];
  }

  /** Seconds → "hh:mm:ss" (always three parts, for the goal-time box). */
  function fmtHMS(sec) {
    if (!(sec > 0)) return '';
    sec = Math.round(sec);
    var h = Math.floor(sec / 3600), m = Math.floor((sec % 3600) / 60), s = sec % 60;
    return pad2(h) + ':' + pad2(m) + ':' + pad2(s);
  }
  function pad2(n) { return (n < 10 ? '0' : '') + n; }

  // Goal-time boxes (input[data-hms]) fill like a stopwatch: digits enter from
  // the right and the colons stay put, so the number keypad is all you need.
  // Typing 3 0 5 0 0 gives 03:05:00; backspace drops the last digit.
  function hmsFromDigits(d) {
    d = d.replace(/[^0-9]/g, '').replace(/^0+/, '').slice(-6);
    if (!d) return '';
    d = ('000000' + d).slice(-6);
    return d.slice(0, 2) + ':' + d.slice(2, 4) + ':' + d.slice(4);
  }
  function setHMS(el, v) {
    el.value = v;
    try { el.setSelectionRange(v.length, v.length); } catch (e) { /* not focusable yet */ }
  }
  document.addEventListener('keydown', function (e) {
    var el = e.target;
    if (!el.matches || !el.matches('input[data-hms]') || e.key !== 'Backspace') return;
    e.preventDefault();
    setHMS(el, hmsFromDigits(el.value.replace(/[^0-9]/g, '').slice(0, -1)));
    el.dispatchEvent(new Event('input', { bubbles: true }));
  }, true);
  document.addEventListener('input', function (e) {
    var el = e.target;
    if (!el.matches || !el.matches('input[data-hms]')) return;
    var v = hmsFromDigits(el.value);
    if (v !== el.value) setHMS(el, v);
  }, true); // capture: mask before the form's own input listeners read it
  document.addEventListener('focusin', function (e) {
    var el = e.target;
    if (el.matches && el.matches('input[data-hms]')) setTimeout(function () { setHMS(el, el.value); }, 0);
  });

  // ─── Steps ──────────────────────────────────────────────────────────
  // A step: { k: 'wu'|'run'|'rec'|'cd', mi, p (sec/mi or null), r (± sec), lbl }

  var EFFORT = { E: 'Easy', M: 'Marathon effort', H: 'Half-marathon effort', T: 'Comfortably hard (threshold)', I: '5K effort', R: 'Fast, relaxed (mile effort)', Y: 'Hard, even effort' };

  function zone(ctx, z, lbl, range) {
    var p = ctx.pace ? ctx.pace[z] : null;
    return { p: p || null, r: p ? (range == null ? 5 : range) : 0, lbl: lbl || EFFORT[z] };
  }

  function step(k, mi, z) {
    return { k: k, mi: r2(mi), p: z ? z.p : null, r: z ? z.r : 0, lbl: z ? z.lbl : null };
  }

  function total(steps) { return steps.reduce(function (a, s) { return a + s.mi; }, 0); }

  /**
   * Wrap a main set in a warm-up and cool-down. Extra budget lengthens them
   * (up to 3 miles each), and the cool-down is padded so the day lands on a
   * whole half mile, the way a watch workout rounds its last recovery.
   */
  function frame(core, budget, minWu) {
    var wu = minWu || 1, cd = 1;
    var spare = budget - total(core) - wu - cd;
    if (spare > 0) {
      var addWu = Math.min(3 - wu, r05(spare * 0.55));
      wu += Math.max(0, addWu);
      cd += Math.max(0, Math.min(2, r05(budget - total(core) - wu - cd)));
    }
    var steps = [step('wu', wu, { p: null, r: 0, lbl: 'Easy' })].concat(core);
    var sum = total(steps) + cd;
    cd += Math.ceil(sum * 2 - 1e-9) / 2 - sum;
    steps.push(step('cd', cd, { p: null, r: 0, lbl: 'Easy' }));
    return steps;
  }

  /** Reps with recoveries between (none after the last; the cool-down follows). */
  function reps(list, ctx, recFor) {
    var out = [];
    list.forEach(function (rep, i) {
      out.push(step('run', rep.mi, rep.z));
      if (i < list.length - 1) out.push(step('rec', recFor(rep.mi), { p: null, r: 0, lbl: 'Jog' }));
    });
    return out;
  }

  function repeat(n, mi, z) { var a = []; for (var i = 0; i < n; i++) a.push({ mi: mi, z: z }); return a; }

  function fits(coreMi, budget) { return coreMi + 2 <= budget + 1; }

  function distLabel(mi) {
    var m = { 0.25: '400m', 0.5: '800m', 1: '1 mi', 0.2: 'hill' }[mi];
    return m || (mi + ' mi');
  }

  // ─── Library ────────────────────────────────────────────────────────
  // Each build(budget, ctx) returns { title, steps }.
  // ctx: { pace, week (miles), kind, progress 0–1, rp ('M'|'H'), rpName }

  var LIB = {
    // Coach's "9 Mile Intervals": ¼-½-1-½-1-½ at 5K-10K effort, half-distance jogs.
    mixed: function (budget, ctx) {
      var seq = [0.25, 0.5, 1, 0.5, 1, 0.5, 1, 0.5];
      var cap = clamp(ctx.week * 0.08, 2.25, 6);
      var n = 4, work = 2.25;
      while (n < seq.length && work + seq[n] <= cap && fits(work * 1.5 + seq[n] * 1.5, budget)) { work += seq[n]; n++; }
      var list = seq.slice(0, n).map(function (mi) { return { mi: mi, z: mi < 1 ? zone(ctx, 'I', null, 5) : zone(ctx, 'I', null, 5) }; });
      // Short reps a touch quicker than the miles, like the coach's 6:00 vs 6:05.
      list.forEach(function (x) { if (x.mi < 1 && x.z.p) x.z = { p: x.z.p - 5, r: 5, lbl: x.z.lbl }; });
      var core = reps(list, ctx, function (mi) { return mi / 2; });
      return { title: 'Mixed intervals', sub: seq.slice(0, n).map(function (m) { return m === 0.25 ? '¼' : m === 0.5 ? '½' : '1'; }).join('-') + ' mi', steps: frame(core, budget, budget >= 8 ? 2 : 1) };
    },

    // Yasso 800s: 800m in the marathon goal's h:mm as m:ss, equal-time jog.
    yasso: function (budget, ctx) {
      var marathon = ctx.kind === 'marathon';
      var cap = clamp(ctx.week * 0.1, 2, 5);
      var n = clamp(Math.round(4 + ctx.progress * 6), 4, Math.max(4, Math.floor(cap / 0.5)));
      while (n > 4 && !fits(n * 0.75, budget)) n--;
      var z = marathon ? zone(ctx, 'Y', ctx.pace ? 'Yasso pace' : EFFORT.Y, 3) : zone(ctx, 'I', null, 5);
      var core = reps(repeat(n, 0.5, z), ctx, function () { return 0.25; });
      var sub = n + '×800m' + (z.p ? ' @ ' + fmtPace(z.p / 2) : '');
      return { title: marathon ? 'Yasso 800s' : '800 repeats', sub: sub, steps: frame(core, budget, budget >= 8 ? 2 : 1) };
    },

    // Coach's "6x mile repeats": threshold miles, short jogs.
    mileRepeats: function (budget, ctx) {
      var cap = clamp(ctx.week * 0.1, 3, 6);
      var n = clamp(Math.floor(3 + ctx.progress * 3), 3, Math.floor(cap));
      while (n > 3 && !fits(n * 1.25, budget)) n--;
      var core = reps(repeat(n, 1, zone(ctx, 'T', null, 5)), ctx, function () { return 0.25; });
      return { title: 'Mile repeats', sub: n + '×1 mi', steps: frame(core, budget, budget >= 9 ? 2 : 1) };
    },

    // Coach's "Hills 8x": ~90 sec up a steady hill, jog back down.
    hills: function (budget, ctx) {
      var n = clamp(Math.round(6 + ctx.progress * 4), 6, Math.max(6, Math.floor(ctx.week / 4)));
      while (n > 4 && !fits(n * 0.4, budget)) n--;
      var up = { p: null, r: 0, lbl: 'Uphill ~90 sec, strong (5K effort)' };
      var core = [];
      for (var i = 0; i < n; i++) {
        core.push(step('run', 0.2, up));
        core.push(step('rec', 0.2, { p: null, r: 0, lbl: 'Jog back down' }));
      }
      return { title: 'Hill repeats', sub: n + '× hill, ~90 sec up at 5K effort', steps: frame(core, budget, budget >= 8 ? 2 : 1) };
    },

    // Coach's "400/800/1M Repeats" ladder.
    ladder: function (budget, ctx) {
      var full = [[0.25, 'R'], [0.5, 'I'], [1, 'T'], [0.5, 'I'], [0.25, 'R']];
      var cap = clamp(ctx.week * 0.1, 1.75, 7);
      var list = full.slice(0, 3);
      if (cap >= 2.5 && fits(4, budget)) list = full;
      if (cap >= 5.5 && fits(7.5, budget)) list = full.concat(full.slice(1, 3)); // and back up: 800, 1600
      var core = reps(list.map(function (x) { return { mi: x[0], z: zone(ctx, x[1], null, 5) }; }), ctx, function () { return 0.25; });
      return { title: 'Ladder', sub: list.map(function (x) { return x[0] === 1 ? '1600' : x[0] === 0.5 ? '800' : '400'; }).join('/'), steps: frame(core, budget, budget >= 8 ? 2 : 1) };
    },

    // Coach's "6 mile workout": halves at threshold, then a mile at race pace.
    halves: function (budget, ctx) {
      var cap = clamp(ctx.week * 0.1, 1.5, 4);
      var n = clamp(Math.floor(cap / 0.5), 3, 8);
      while (n > 3 && !fits(n * 0.75 + 1.25, budget)) n--;
      var core = reps(repeat(n, 0.5, zone(ctx, 'T', null, 5)), ctx, function () { return 0.25; });
      core.push(step('rec', 0.25, { p: null, r: 0, lbl: 'Jog' }));
      core.push(step('run', 1, zone(ctx, ctx.rp, null, 5)));
      return { title: 'Halves + ' + ctx.rpShort + ' mile', sub: n + '×½ mi + 1 mi', steps: frame(core, budget, 1) };
    },

    // Coach's "8 mile progression: 8:15-8:15-8:00-7:45-7:30-7:15-7:00-8:15-8:30".
    progression: function (budget, ctx) {
      var N = Math.max(4, Math.round(budget));
      var tail = N >= 8 ? 2 : 1, head = N >= 6 ? 2 : 1;
      var k = N - head - tail;
      var steps = [step('wu', head, { p: null, r: 0, lbl: 'Easy' })];
      var p = ctx.pace;
      for (var i = 0; i < k; i++) {
        var z;
        if (p) {
          var from = p.E - 15, to = p[ctx.rp] - 5;
          var sec = k === 1 ? to : r5s(from + (to - from) * (i / (k - 1)));
          z = { p: sec, r: 5, lbl: i === k - 1 ? 'Fastest mile' : 'A bit faster each mile' };
        } else {
          z = { p: null, r: 0, lbl: i === 0 ? 'Steady' : i === k - 1 ? 'Faster than ' + ctx.rpName + ' effort' : 'A bit faster each mile' };
        }
        steps.push(step('run', 1, z));
      }
      steps.push(step('cd', tail, { p: null, r: 0, lbl: 'Easy' }));
      return { title: N + ' mi progression', sub: p ? k + ' miles getting faster' : k + ' miles from steady to just faster than ' + ctx.rpName + ' effort', steps: steps };
    },

    // Coach's "6/8 mile alternator 8:15-8:15-7:15-8:00-7:15-8:00-7:15-8:15".
    alternator: function (budget, ctx) {
      var N = Math.max(5, Math.round(budget));
      var wu = N >= 7 ? 2 : 1;
      var m = N - wu - 1;
      if (m % 2 === 0) m--; // start and finish on a fast mile
      var on = Math.ceil(m / 2);
      var cap = Math.max(2, Math.floor(ctx.week * 0.2));
      while (on > cap && m > 3) { m -= 2; on = Math.ceil(m / 2); }
      var steps = [step('wu', wu, { p: null, r: 0, lbl: 'Easy' })];
      var p = ctx.pace;
      for (var i = 0; i < m; i++) {
        if (i % 2 === 0) steps.push(step('run', 1, zone(ctx, ctx.rp, null, 5)));
        else steps.push(step('run', 1, p ? { p: p[ctx.rp] + 45, r: 5, lbl: 'Float: steady, not easy' } : { p: null, r: 0, lbl: 'Float: steady, not easy' }));
      }
      steps.push(step('cd', N - wu - m, { p: null, r: 0, lbl: 'Easy' }));
      return { title: N + ' mi alternator', sub: p ? on + ' fast, ' + (m - on) + ' float' : on + ' at ' + ctx.rpName + ' effort, ' + (m - on) + ' float', steps: steps };
    },

    // Coach's "2 x 5 miles @ MP w 6 min easy" / "3-4-3".
    blocks: function (budget, ctx) {
      var cap = clamp(ctx.week * 0.2, 4, 10);
      var x = clamp(Math.floor(cap / 2), 2, 5);
      while (x > 2 && !fits(x * 2 + 1, budget)) x--;
      var core = [step('run', x, zone(ctx, ctx.rp, null, 5)), step('rec', 1, { p: null, r: 0, lbl: 'Easy' }), step('run', x, zone(ctx, ctx.rp, null, 5))];
      return { title: '2×' + x + ' mi @ ' + ctx.rpShort, sub: '1 mi easy between', steps: frame(core, budget, 2) };
    },

    // Taper: short and sharp.
    sharpen: function (budget, ctx) {
      var n = ctx.week >= 35 ? 3 : 2;
      var core = reps(repeat(n, 1, zone(ctx, ctx.rp, null, 5)), ctx, function () { return 0.25; });
      return { title: 'Taper workout', sub: n + '×1 mi @ ' + ctx.rpShort, steps: frame(core, Math.min(budget, n + 4), 1) };
    },

    strides: function (budget) {
      return { title: 'Easy + strides', sub: '6×20 sec strides at the end', steps: null };
    },
  };

  /** Long run, optionally finishing at race pace. */
  function longRun(miles, finish, ctx) {
    if (!finish) return { title: 'Long run', sub: null, steps: null };
    var steps = [step('run', miles - finish, { p: null, r: 0, lbl: 'Easy' }), step('run', finish, zone(ctx, ctx.rp, null, 5))];
    var p = ctx.pace ? ctx.pace[ctx.rp] : null;
    return { title: 'Long run', sub: 'last ' + finish + ' @ ' + ctx.rpShort + (p ? ' (' + fmtPace(p) + '/mi)' : ''), steps: steps };
  }

  var ROTATION = {
    speed: {
      base: ['hills', 'halves'],
      build: ['mixed', 'yasso', 'hills', 'mileRepeats', 'ladder', 'halves'],
      peak: ['mileRepeats', 'yasso', 'mixed', 'halves'],
    },
    tempo: {
      base: ['progression'],
      build: ['alternator', 'progression'],
      peak: ['blocks', 'alternator', 'progression'],
    },
  };

  function contextFor(kind, pace, week, progress) {
    var rp = kind === 'marathon' ? 'M' : 'H';
    return {
      pace: pace, week: week, kind: kind, progress: clamp(progress, 0, 1), rp: rp,
      rpShort: rp === 'M' ? 'MP' : 'HMP',
      rpName: rp === 'M' ? 'marathon' : 'half-marathon',
    };
  }

  /**
   * One-line summary: warm-up · main set (with its pace range) · cool-down.
   * sub is the workout's own short description ("8×800m @ 3:05", "¼-½-1-½ mi").
   */
  function summarize(steps, sub) {
    if (!steps) return sub || null;
    var first = steps[0], last = steps[steps.length - 1];
    var bits = [];
    if (first.k === 'wu') bits.push(r1(first.mi) + ' mi warm-up');
    var main = sub || '';
    var fast = steps.filter(function (x) { return x.k === 'run' && x.p; }).map(function (x) { return x.p; });
    var falling = fast.length >= 3 && fast.every(function (x, i) { return i === 0 || x <= fast[i - 1]; }) && fast[0] > fast[fast.length - 1];
    if (main.indexOf('@') < 0 && falling) {
      main += ', ' + fmtPace(fast[0]) + ' → ' + fmtPace(fast[fast.length - 1]) + '/mi';
    } else if (main.indexOf('@') < 0 && fast.length) {
      var lo = Math.min.apply(null, fast), hi = Math.max.apply(null, fast);
      main += ' @ ' + fmtPace(lo) + (hi - lo >= 10 ? '–' + fmtPace(hi) : '') + '/mi';
    } else if (main.indexOf('@') < 0 && main.indexOf('effort') < 0) {
      var effort = steps.filter(function (x) { return x.k === 'run' && x.lbl && x.lbl !== 'Easy'; })[0];
      if (effort) main += ', ' + effort.lbl.charAt(0).toLowerCase() + effort.lbl.slice(1);
    }
    if (main) bits.push(main);
    if (last.k === 'cd') bits.push(r1(last.mi) + ' mi cool-down');
    return bits.join(' · ');
  }

  /** Collapse repeated run+recover pairs: [{ n, run, rec }]. */
  function groups(steps) {
    var out = [];
    for (var i = 0; i < steps.length; i++) {
      var s = steps[i];
      if (s.k === 'run') {
        var rec = steps[i + 1] && steps[i + 1].k === 'rec' ? steps[i + 1] : null;
        var last = out[out.length - 1];
        if (last && last.run && same(last.run, s) && (!rec || !last.rec || same(last.rec, rec))) {
          last.n++;
          if (rec && !last.rec) last.rec = rec;
        } else out.push({ n: 1, run: s, rec: rec });
        if (rec) i++;
      } else out.push({ n: 1, run: null, rec: null, other: s });
    }
    return out;
  }

  function same(a, b) { return a.k === b.k && a.mi === b.mi && a.p === b.p && a.lbl === b.lbl; }

  window.LFGWorkouts = {
    paces: paces,
    parseGoal: parseGoal,
    fmtPace: fmtPace,
    fmtTime: fmtTime,
    fmtHMS: fmtHMS,
    lib: LIB,
    longRun: longRun,
    rotation: ROTATION,
    contextFor: contextFor,
    summarize: summarize,
    groups: groups,
    total: total,
  };
})();
