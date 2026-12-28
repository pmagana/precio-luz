# precio-luz

Progressive web app that shows Spain's hourly regulated electricity price (PVPC) and sends push
notifications with the cheapest windows of 1 to N consecutive hours:

- **Evening notice** (default 21:00): tomorrow's best windows. REE publishes tomorrow's prices
  around 20:15; if the notice time comes earlier, it is sent as soon as they are available.
- **Morning notice** (default 07:30): today's best windows among the hours still ahead.

In the app, today's windows start from the current hour on and may run into tomorrow once its
prices are out.

Windows that start before 08:00 come with the best daytime alternative of the same length.
Optionally (on by default), the longest cheap run is added when it lasts longer than N hours.

Everything runs on one Cloudflare Worker (free plan):

| Piece | Where |
| --- | --- |
| PWA (HTML/CSS/JS, service worker) | `public/`, served as static assets |
| API (`/api/prices`, `/api/subscription`, `/api/test`) | `src/index.ts` |
| Cron every 15 min that sends due notifications | `src/notify.ts` |
| Web Push (VAPID + aes128gcm on WebCrypto) | `src/webpush.ts` |
| Subscriptions, preferences and cached prices | Workers KV (`src/store.ts`) |

Prices come from the public REE API (`apidatos.ree.es`), no token needed.

## Development

```bash
npm install
npm run vapid > .dev.vars   # then add VAPID_SUBJECT=mailto:you@example.com
npm run dev                 # http://localhost:8787
npm test
npm run typecheck
```

Trigger the cron locally with `curl "http://localhost:8787/__scheduled?cron=*/15+*+*+*+*"`.

## Deploy

1. `npx wrangler login`
2. `npm run vapid` and copy `VAPID_PUBLIC_KEY` into `vars` in `wrangler.jsonc`. Set `VAPID_SUBJECT`
   to a `mailto:` address or the app URL.
3. `npm run deploy` (the KV namespace is created on the first deploy).
4. `npx wrangler secret put VAPID_PRIVATE_KEY` and paste the JSON printed by `npm run vapid`.
5. Open the `*.workers.dev` URL on the phone, install it (on iPhone: Share › Add to Home Screen,
   then open it from there) and tap "Activar avisos".

Keep the same VAPID keys once people have subscribed: changing them invalidates every subscription.

## Releasing a new version

```bash
npm version patch   # or minor / major: bumps package.json, the PWA version and the SW cache, then commits and tags
npm run deploy
command git push --follow-tags
```

The app shows its version next to "Recargar la app" and reloads itself when the user returns to
it and the deployed version differs.

## Landing page (GitHub Pages)

`site/` holds a static landing page with an "Abrir la app" button. `.github/workflows/pages.yml`
builds it with `scripts/build-site.sh` and publishes it on every push to `main` that touches it.

1. In the repository settings, set Pages > Source to "GitHub Actions".
2. Add the repository variable `APP_URL` (Settings > Secrets and variables > Actions > Variables)
   with the deployed app URL.

Preview locally with `APP_URL=http://localhost:8787 ./scripts/build-site.sh` and serve `_site/`.

## Platform notes

- iOS/iPadOS 16.4+ only delivers web push to apps added to the Home Screen.
- Notifications fire within 15 minutes of the configured time (cron granularity).
- Prices are PVPC 2.0TD in €/kWh without taxes.
