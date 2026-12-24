// Signal Ridge Strategies — marketing site JS

(function () {
  'use strict';

  // ─── Year in footer ────────────────────────────────────────────────
  document.querySelectorAll('[data-year]').forEach(function (el) {
    el.textContent = String(new Date().getFullYear());
  });

  // ─── Mobile nav toggle ────────────────────────────────────────────
  var toggle = document.querySelector('[data-nav-toggle]');
  var menu = document.querySelector('[data-nav-menu]');
  if (toggle && menu) {
    toggle.addEventListener('click', function () {
      var open = menu.classList.toggle('open');
      toggle.setAttribute('aria-expanded', open ? 'true' : 'false');
    });

    // Close menu when a link is clicked (mobile)
    menu.querySelectorAll('a').forEach(function (a) {
      a.addEventListener('click', function () {
        menu.classList.remove('open');
        toggle.setAttribute('aria-expanded', 'false');
      });
    });
  }

  // ─── Smooth scroll for on-page anchors ────────────────────────────
  document.querySelectorAll('a[data-scroll]').forEach(function (link) {
    link.addEventListener('click', function (e) {
      var href = link.getAttribute('href') || '';
      if (href.indexOf('#') !== 0) return;
      var target = document.querySelector(href);
      if (!target) return;
      e.preventDefault();
      target.scrollIntoView({ behavior: 'smooth', block: 'start' });
      history.replaceState(null, '', href);
    });
  });

  // Contact form: submission handled directly by Formspree via the
  // form's action attribute — no JS interception needed.

  // ─── Easter egg ───────────────────────────────────────────────────
  // Opens the race-training tool at /lfg/. On a keyboard: type "LFG"
  // anywhere outside a form field. On a phone: tap the site name in the
  // header 5 times quickly.
  var typed = '';
  document.addEventListener('keydown', function (e) {
    var t = e.target;
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    if (!e.key || e.key.length !== 1) return;
    typed = (typed + e.key.toLowerCase()).slice(-3);
    if (typed !== 'lfg') return;
    typed = '';
    openLfg();
  });

  var brand = document.querySelector('.brand');
  if (brand) {
    var taps = 0, tapTimer = null;
    brand.style.touchAction = 'manipulation'; // no double-tap zoom eating taps
    brand.addEventListener('click', function (e) {
      if (e.metaKey || e.ctrlKey || e.shiftKey || e.button !== 0) return; // new-tab clicks behave normally
      e.preventDefault();
      clearTimeout(tapTimer);
      if (++taps >= 5) { taps = 0; return openLfg(); }
      var href = brand.getAttribute('href') || '/';
      tapTimer = setTimeout(function () {
        // A plain tap still does what the link always did, just after a beat.
        taps = 0;
        if (location.pathname === href) window.scrollTo({ top: 0, behavior: 'smooth' });
        else window.location.href = href;
      }, 450);
    });
  }

  function openLfg() {
    var o = document.createElement('div');
    o.setAttribute('aria-hidden', 'true');
    o.textContent = 'LFG';
    o.style.cssText = 'position:fixed;inset:0;z-index:9999;display:grid;place-items:center;' +
      'background:#0a1628;color:#e0b760;font:italic 900 clamp(80px,24vw,220px)/1 Inter,sans-serif;' +
      'letter-spacing:-0.05em;opacity:0;transform:scale(1.4);transition:opacity .35s ease,transform .5s cubic-bezier(.2,.8,.2,1)';
    document.body.appendChild(o);
    requestAnimationFrame(function () { o.style.opacity = '1'; o.style.transform = 'scale(1)'; });
    setTimeout(function () { window.location.href = '/lfg/'; }, 700);
  }
})();
