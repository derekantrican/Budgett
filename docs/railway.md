# Deploying Budgett on Railway

The **Deploy on Railway** button in the README creates your own copy of Budgett on [Railway](https://railway.com): a container built from this repo's `Dockerfile`, a persistent volume for the SQLite database, and a public HTTPS URL. You pay for that service on your own Railway account.

## After you click Deploy

1. **Fill in the variables Railway asks for.**
   - `LOGIN_PASSWORD`: the password you'll use to sign in. Pick a strong one: your instance is on the public internet.
   - `PLAID_CLIENT_ID`, `PLAID_SECRET_SANDBOX`, `PLAID_SECRET_PRODUCTION`, `PLAID_ENV`: only if you use Plaid. Leave them blank if you only use SimpleFIN.
2. **Wait for the first deploy to finish**, then open the service's public URL and sign in.
3. **Replace the plaintext password.** `LOGIN_PASSWORD` is only there so the first deploy works. Until you replace it, Budgett logs an error on every start (in the Railway deploy logs and on Admin → Logs). Generate a hash from a clone of this repo with `cd server && npm run hash-password`, set it as `LOGIN_PASSWORD_HASH` on the **Variables** tab, and delete `LOGIN_PASSWORD`. When both are set, the hash wins.
4. **Custom domain?** Plaid webhooks and links in notifications use `BASE_URL`, which the template sets to the service's public Railway domain. If you add a custom domain later, update `BASE_URL` (or the Base URL in Settings, which takes priority) to match.

Login is **on** in this template, because a Railway service is reachable from the whole internet. Don't turn `REQUIRE_LOGIN` off.

## Saving on usage with sleep

Budgett does almost nothing while you're not using it, so once it's deployed you can turn on sleep: in the Budgett service, go to **Settings → Deploy → Serverless** and toggle **Enable Serverless**. Railway then puts it to sleep 5 to 10 minutes after it stops sending traffic, and you stop paying for its memory while it sleeps. Your data stays on the volume, and opening the app wakes it (the first page load is slower, and may show an error once while it starts; refresh).

While Budgett is asleep its own timers don't run, so it can't poll SimpleFIN by itself. The template includes a small **SimpleFIN wake-up** cron service for that. Every 12 hours it calls `POST /api/connectors/simplefin/wake`, which wakes Budgett and syncs any SimpleFIN connection not synced in the last hour. The sync starts after a random delay of up to 2 minutes, so every Budgett on Railway doesn't hit SimpleFIN at the same moment. Each wake-up keeps Budgett awake for 5 to 10 minutes, so most of the savings remain.

- **Plaid only?** Delete the wake-up service. Plaid's webhooks wake Budgett on their own.
- **Not using sleep?** You can delete it too, since Budgett's own scheduler runs while it's awake. If you keep it, it's harmless.
- The wake-up endpoint needs no login, so the cron service needs no secrets. The most anyone can do with it is make a SimpleFIN sync happen early, at most once an hour.

## Updating

Railway deploys from the template's source repo. To get new versions, use **Check for updates** on the service (or redeploy). The database lives on the volume and survives redeploys; schema migrations run automatically on start, and a backup is written to `database/backups/` first.