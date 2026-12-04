# Deploying GLITCH Lounge on Cloudflare Workers

The app is a TanStack Start site. `npm run build` already produces a Cloudflare
Worker (`.output/server/wrangler.json` + `.wrangler/deploy/config.json`), so no
hand-written Wrangler config is needed.

## Deploy from GitHub (Workers Builds)

1. Cloudflare dashboard → **Workers & Pages → Create → Import a repository** →
   pick `eyadtaha369-spec/glitchloungesystem`, branch `main`.
2. Worker name: `glitchloungesystem` (must match `name` in `vite.config.ts`).
3. Build command: `npm ci && npm run build`
4. Deploy command: `npx wrangler deploy`
5. Add the variables below (**Settings → Variables and Secrets**) and deploy.

## Environment variables to add

| Name | Type | Required | What it is |
|---|---|---|---|
| `APPS_SCRIPT_URL` | Variable | Yes | Google Apps Script web-app URL (`https://script.google.com/macros/s/…/exec`) |
| `APPS_SCRIPT_SECRET` | **Secret** | Yes | Shared secret that matches the one inside `Code.gs` |
| `SESSION_SECRET` | **Secret** | Yes | Random string, 32+ characters (`openssl rand -hex 32`). Signs the login cookie. Changing it signs everyone out |
| `OWNER_PASSWORD_HASH` | **Secret** | Yes, for Owner Report | `scrypt:<salt>:<hash>` — create with `node scripts/make-owner-hash.mjs "password"` |
| `GLITCH_LOCAL_SECRET` | Secret | No | Only for the "Migrate to Cloud" tool, which must be run from the café PC anyway |

Use the same values you had in Vercel (Vercel → Project → Settings → Environment
Variables). Keep `SESSION_SECRET` identical if you want cashiers to stay signed in.
The build needs no variables.

## Notes

- Values are read from the Worker's bindings and from `process.env` (the
  `nodejs_compat` flag) — see `src/backend/env.ts`.
- Nothing is cached: the Apps Script calls use `cache: "no-store"` and every
  page / server-function response from the Worker carries `Cache-Control:
  no-store`. (`force-dynamic` is a Next.js setting and does not apply here.)
- The Owner Report unlock uses scrypt (~40 ms of CPU). Cloudflare's **free**
  plan allows 10 ms CPU per request, so use the Workers Paid plan or that one
  action may fail.
- After the first deploy, in Cloudflare add your custom domain (if any) and update
  Chrome shortcuts: Setup → Printer now shows the address you are on.
- Local preview: put the variables in `.output/server/.dev.vars`, then
  `npx wrangler dev -c .output/server/wrangler.json`.
