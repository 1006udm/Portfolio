# Marginalia profiles API

`worker.js` is the Cloudflare Worker behind Marginalia's optional profiles. They're anonymous: a unique username and a password, nothing else (no email, name or IP address is stored), so a library can be opened in any browser. It runs on Cloudflare's free plan with a D1 database called `marginalia` (tables: `users`, `sessions`, `libraries`).

- Passwords are stretched in the browser (PBKDF2, 150,000 rounds) and again on the server with a random salt (PBKDF2, 10,000 rounds). The plain password never leaves the browser.
- Sessions are random tokens; only their SHA-256 hash is stored. They last 90 days.
- Eight wrong passwords in a row lock a profile for 15 minutes.
- Only requests from `https://1006udm.github.io` are accepted.

Setup: create a Worker in the Cloudflare dashboard, paste `worker.js`, add a D1 binding named `DB` pointing at the `marginalia` database, deploy, then put the Worker's URL in `MG_API_DEFAULT` in `marginalia/index.html`. Live at https://marginalia-api.diyamaharjan06.workers.dev
