// Applies the preloaded Google Fonts stylesheets after parsing, without inline onload handlers
// (the Content-Security-Policy has no 'unsafe-inline' for scripts). <noscript> links cover no-JS.
for (const link of document.querySelectorAll('link[data-font-swap]')) link.rel = 'stylesheet';
