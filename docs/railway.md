# Deploying Budgett on Railway

The **Deploy on Railway** button in the README creates your own copy of Budgett on [Railway](https://railway.com): a container built from this repo's `Dockerfile`, a persistent volume for the SQLite database, and a public HTTPS URL. You pay for that service on your own Railway account.

## After you click Deploy

1. **Fill in the variables Railway asks for.**
   - `LOGIN_PASSWORD`: the password you'll use to sign in. A random one is generated if you leave the default; you can read it later on the service's **Variables** tab.
   - `PLAID_CLIENT_ID`, `PLAID_SECRET_SANDBOX`, `PLAID_SECRET_PRODUCTION`, `PLAID_ENV`: only if you use Plaid. Leave them blank if you only use SimpleFIN.
2. **Wait for the first deploy to finish**, then open the service's public URL and sign in.
3. **Replace the plaintext password.** `LOGIN_PASSWORD` is only there so the first deploy works. Until you replace it, Budgett logs an error on every start (in the Railway deploy logs and on Admin → Logs). Generate a hash from a clone of this repo with `cd server && npm run hash-password`, set it as `LOGIN_PASSWORD_HASH` on the **Variables** tab, and delete `LOGIN_PASSWORD`. When both are set, the hash wins.
4. **Plaid only:** webhooks go to `WEBHOOK_URL`, which the template sets to the service's public Railway domain. If you add a custom domain later, update `WEBHOOK_URL` (or the base URL in Settings) to match.

Login is **on** in this template, because a Railway service is reachable from the whole internet. Don't turn `REQUIRE_LOGIN` off.

## Updating

Railway deploys from the template's source repo. To get new versions, use **Check for updates** on the service (or redeploy). The database lives on the volume and survives redeploys; schema migrations run automatically on start, and a backup is written to `database/backups/` first.