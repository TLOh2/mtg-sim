# Pod brackets

Live at https://pod-brackets.pod-brackets.workers.dev

A Commander deck board for a playgroup, hosted on Cloudflare's free plan.
No accounts: anyone with the link can browse, and saving needs the pod password.

- `public/` – the page and the commander list (bundled into the Worker at deploy time)
- `src/worker.js` – API, database access and the deck sync
- `schema.sql` – database tables
- `wrangler.jsonc` – Cloudflare settings (sync runs every 10 minutes)

## First deploy

1. `npm install`
2. Sign in: `npx wrangler login` (or set `CLOUDFLARE_API_TOKEN`).
3. Create the database: `npx wrangler d1 create pod-brackets`
   and paste the printed `database_id` into `wrangler.jsonc`.
4. Create the tables: `npm run db:init`
5. Set the two passwords (you'll be prompted for each):
   - `npx wrangler secret put POD_KEY` – shared with friends, lets them save decks and log games
   - `npx wrangler secret put ADMIN_KEY` – just for you: also edits card lists and anyone's decks
6. `npm run deploy` – prints the site's address, like `https://pod-brackets.<you>.workers.dev`

## Later updates

`npm run deploy` again. The database and passwords are kept.

## Local testing

Put `POD_KEY=...` and `ADMIN_KEY=...` in `.dev.vars`, then
`npm run db:init:local` and `npm run dev`.

## Refreshing the commander list

`public/commanders.json.txt` is a snapshot of every legal commander from Scryfall
(`is:commander legal:commander`), as `[name, colorIdentity, partnerFlag]` rows.
Regenerate it when new sets add commanders, then redeploy.
