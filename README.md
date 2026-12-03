# Dinkabalen 2026 · Player Portal

Published with GitHub Pages at `https://qourts.github.io/dinkabalen/`.

- `index.html` is the public portal: schedule, live courts, teams and standings. Results load live and refresh by themselves.
- `qourtsadmin/` is **Match Control**, where organizers sign in to score. Only accounts listed in the database can see or change anything.
- `config.js` holds the Supabase project URL and publishable key (both public by design). Never put a secret key here.

Do not edit `index.html` or `qourtsadmin/engine.js` by hand: both are built from the Admin source. Setup and rebuild steps are in the private admin repository (`README.md` and `supabase/SETUP.md`).
