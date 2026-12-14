# Leaf

A PDF reader and editor for Windows, modeled on Apple Preview. It runs as an installable web app: no admin rights needed, and files never leave your computer.

**Use it:** open https://ccaudill-kc.github.io/leaf/ in Chrome or Edge → ⋮ → Cast, save, and share → Install page as app.

**Source:** `dev/` (pdf.js + pdf-lib, bundled with esbuild). To rebuild: `cd dev && npm install && node build.mjs`, then copy `dev/dist/*` to the repo root.
