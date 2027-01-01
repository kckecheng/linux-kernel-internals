// Mermaid browser runtime: initialization and execution only, no CDN references.
// The bundle is copied next to the HTML at build time and loaded via a relative script tag.

/**
 * Mermaid initialization script injected into the page.
 * - startOnLoad is false; mermaid.run() is called explicitly on load.
 * - On success, sets data-mermaid-done="1" on <body>.
 * - On failure, sets data-mermaid-error and the message on <body>.
 * @type {string}
 */
export const MERMAID_RUNTIME = `<script>
(function () {
  function reportError(error) {
    var body = document.body;
    if (!body) return;
    var message = error && error.message ? error.message : String(error);
    body.setAttribute('data-mermaid-error', message);
  }

  if (typeof mermaid === 'undefined') {
    // This script runs in <head> before document.body exists; defer writing the
    // error attribute to DOMContentLoaded so printing does not wait until timeout.
    window.addEventListener('DOMContentLoaded', function () {
      reportError(new Error('Mermaid browser bundle did not load'));
    });
    return;
  }

  mermaid.initialize({ startOnLoad: false, theme: 'default' });

  window.addEventListener('load', function () {
    mermaid.run().then(function () {
      document.body.setAttribute('data-mermaid-done', '1');
    }).catch(reportError);
  });
})();
</script>`;
