// Back-to-launcher for app pages. Include at the END of <body>:
//   <script src="../lib/home.js"></script>
// Escape (Meta's documented BACK key) or Backspace returns to the launcher at the repo
// root, unless the page already used that key itself (e.g. Traffic's map -> list).
(() => {
  const home = new URL('../', document.currentScript.src).href;
  addEventListener('keydown', e => {
    if (e.defaultPrevented || (e.key !== 'Escape' && e.key !== 'Backspace')) return;
    if (e.target.closest?.('input,textarea,[contenteditable]')) return;
    e.preventDefault();
    // Came from the launcher: step back so history doesn't pile up. Otherwise go there.
    if (document.referrer && new URL(document.referrer).href === home && history.length > 1) history.back();
    else location.href = home;
  });
})();
