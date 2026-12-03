/* Match Control light/dark switch. Light by default; the choice is kept on this device.
   Loaded in <head> (the CSP allows no inline script) so the page never flashes the wrong theme. */
(function () {
  'use strict';
  var KEY = 'dinkabalen-qourtsadmin.theme', root = document.documentElement;
  function saved() { try { return localStorage.getItem(KEY) === 'dark' ? 'dark' : 'light'; } catch (e) { return 'light'; } }
  function apply(theme) {
    root.dataset.theme = theme;
    var meta = document.querySelector('meta[name="theme-color"]');
    if (meta) meta.content = theme === 'dark' ? '#04101f' : '#f2f5f9';
    var btn = document.getElementById('themeBtn');
    if (btn) btn.setAttribute('aria-checked', String(theme === 'dark'));
  }
  apply(saved());
  document.addEventListener('DOMContentLoaded', function () {
    var btn = document.getElementById('themeBtn');
    apply(root.dataset.theme);
    btn.addEventListener('click', function () {
      var next = root.dataset.theme === 'dark' ? 'light' : 'dark';
      try { localStorage.setItem(KEY, next); } catch (e) { /* private browsing: lasts until reload */ }
      apply(next);
    });
  });
})();
