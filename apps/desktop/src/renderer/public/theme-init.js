// Sets data-theme before first paint so tokens.css uses its dark values when the computer is in dark mode.
// External on purpose: the window's CSP is script-src 'self' (no inline scripts).
(() => {
  var root = document.documentElement;
  var mq = window.matchMedia ? window.matchMedia('(prefers-color-scheme: dark)') : null;
  function apply() {
    root.dataset.theme = mq && mq.matches ? 'dark' : 'light';
  }
  apply();
  if (mq && mq.addEventListener) mq.addEventListener('change', apply);
})();
