# Hosting SAYings yourself

You will end up with a Worker on your own Cloudflare account, a D1 database only you can read, an
R2 bucket holding nightly backups, and sign-in by passkey for the people you invite. Running
cost is $0 on the free tiers for a household of two, or $5/month on Workers Paid if you plan to
import years of history in one go (see [Importing a lot of history](#importing-a-lot-of-history)).

Nothing here reports back to anyone. There is no account to create with us, because there is no us.

---

## 1. Deploy

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/yelbaiev/sayings)

The button clones this repository into your own GitHub or GitLab account, creates the D1 database
and R2 bucket, writes their ids into your copy's `wrangler.jsonc`, applies the database migrations,
and deploys. It also wires up Workers Builds, so from then on every push to your production branch
deploys automatically.

<details>
<summary>Or set it up by hand</summary>

```sh
git clone https://github.com/yelbaiev/sayings && cd sayings
npm install
npx wrangler login

npx wrangler d1 create sayings          # copy the database_id into wrangler.jsonc
npx wrangler r2 bucket create sayings-files
npm run deploy                          # checks, builds, migrates, deploys
```

When `wrangler r2 bucket create` offers to add a binding called `sayings_files`, decline —
`wrangler.jsonc` already binds the bucket as `FILES`, which is what the code uses.
</details>

**Open the URL now.** You will get a "Claim this installation" screen, not the app. That is
correct: nobody owns it yet.

## 2. Claim it

Open your Worker's URL. A fresh deployment shows one screen: **"Claim this installation"**. Enter
your name and create a passkey — FaceID, TouchID, or your device unlock. That makes you the owner.
There is no password and no email anywhere in this flow.

**Do this right after deploying.** Until claimed, anyone who knows the URL could claim it — the
window is the minutes between the deploy finishing and you opening the page, and what it exposes is
an empty database, but there is no reason to leave the door open. A deployment with members refuses
claiming permanently, and that includes members who have since been removed.

Invite your household from **Settings → Invite a person**: it creates a one-time link valid 48
hours. Send it over whatever messenger you already use; the person opens it, picks a name, creates
their own passkey. Links die on first use.

**Lost all devices?** Any remaining member can invite you back. If *every* passkey is gone, reset
the credentials and re-claim:

```sh
npx wrangler d1 execute DB --remote --command \
  "DELETE FROM credentials; DELETE FROM auth_sessions; DELETE FROM auth_challenges; DELETE FROM push_subscriptions; DELETE FROM invites; DELETE FROM members"
```

In that order: the first five tables point at `members`, and the database refuses to remove a member
that anything still points at. Your transactions are untouched — members and logins are separate
from the ledger. Re-claim, and attribution initials for old entries will show the previous member
colours until re-created.

**Lost one phone?** On any device still signed in as that person: Settings → If something's wrong →
**Sign out on all devices**. Every device then asks for its passkey again, and the lost one cannot
answer.

### Optional hardening: Cloudflare Access

Passkeys are the front door; you can additionally put Cloudflare Access in front of the whole
Worker (Zero Trust → Access → add the application, `Emails` selector, set the AUD/team values in
`wrangler.jsonc` vars). The Worker accepts either a passkey session or an Access JWT. Worth it if
you want the app invisible to the internet entirely; unnecessary otherwise.

## 3. Check it

```sh
# Public on purpose: 200, with booleans and migration numbers and nothing else.
curl -i https://<your-worker>.workers.dev/api/health

# Must be a refusal (401 or 403), not a 200. Nothing with data in it answers without a sign-in.
curl -i https://<your-worker>.workers.dev/api/me
```

Then open the app in a private window: it should ask for your passkey (or, with Access in front,
for Access first), and after signing in the app loads. Add it to your phone's home screen — on iOS this matters more than it looks, because Safari
evicts IndexedDB for sites that are not installed. Nothing is lost if it happens (the server is
authoritative) but you would pay for a full re-sync.

### Preview URLs are a second door

If you use preview URLs or non-production branches, note they run the same Worker code against the
**same production D1 and R2 bindings**, and they get their **own** Access application with its own
AUD tag. Two consequences:

- That policy is part of your security boundary, not a dev convenience. Restrict it.
- The Worker validates the production AUD only, so requests arriving through a preview URL fail JWT
  verification even after a successful sign-in. Fine for a dev surface; if you want previews to
  work end to end they need their own deployment and AUD.

## 4. Rates and the first backup

The nightly cron (00:30 UTC) refreshes FX rates, re-prices anything saved offline without a rate,
snapshots the household to R2, and checks for a new release. To avoid waiting a day:

```sh
# All three need a signed-in session, so send your session cookie: copy the value of
# __Host-sayings_session from the browser's developer tools after signing in.
COOKIE='__Host-sayings_session=<value>'

# Backfill exchange rates for a range of dates. Both dates are required.
curl -X POST -H "Cookie: $COOKIE" -H "Content-Type: application/json" \
  -d '{"from":"2021-01-01","to":"2026-11-29"}' \
  https://<your-worker>.workers.dev/api/fx/backfill

# Force the first backup and confirm it landed.
curl -X POST -H "Cookie: $COOKIE" https://<your-worker>.workers.dev/api/backups/run
curl -H "Cookie: $COOKIE" https://<your-worker>.workers.dev/api/backups/latest
```

Settings shows the last successful backup date. Given why this project exists, that is arguably the
most important string in the app.

---

## Keeping your configuration out of a public fork

If you forked this repository, your fork is probably public too — and a filled-in `wrangler.jsonc`
holds your database id, your Worker's hostname and, if you use Access, your team domain and audience
tag. None of those are credentials, but together they tell anyone exactly where to point a
convincing sign-in page.

Keep them in **`wrangler.local.jsonc`** instead: a copy of `wrangler.jsonc` with your real values,
in the same folder. It is gitignored, and every script here (`npm run deploy`, `db:backup`,
`db:migrate`, `db:restore`) uses it when it exists and falls back to `wrangler.jsonc` when it does
not. The tracked `wrangler.jsonc` stays the blank template. (The Deploy to Cloudflare button writes
ids into `wrangler.jsonc` in your copy; if that copy is public, move them.)

`npm install` points git at `scripts/hooks`, whose pre-push hook refuses to push those values — in
the files being pushed and in any commit on the way to them, because a value added in one commit and
removed in the next stays readable by commit hash. To switch it on without installing:

```sh
git config core.hooksPath scripts/hooks
```

## Updating

Your deployment is yours, and no version is supported or unsupported — nothing is switched off
behind you, ever. Update when a release looks worth having.

Settings tells you when a newer release exists. It checks GitHub once a night from your own Worker;
set `UPDATE_CHECK: "off"` in `wrangler.jsonc` if you would rather it did not.

```sh
git pull upstream main    # or merge the upstream release in GitHub's UI
npm install
npm run deploy
```

Or, if you deployed with the button: merge upstream into your production branch and Workers Builds
does the rest.

### Why this is safe from any version to any version

`npm run deploy` runs these in this order, and the order is the whole point:

```
verify + build + check the bundle   →   npm run db:backup   →   npm run db:migrate   →   deploy
```

0. **Everything that can fail on your machine, first.** Lint, typecheck, the tests, the build and a
   check that the bundle really is this version all run before the database is touched. A build
   error used to arrive after the migration, leaving the new schema under the old code.
1. **A snapshot next.** `db:backup` exports the entire database to a timestamped `.sql` file and
   uploads it to R2 before anything is altered. You do not have to remember to do this.
2. **Then migrations, in sequence.** D1 records every applied migration in a `d1_migrations` table
   and applies only the missing ones, in order. Jumping from v1 straight to v5 therefore runs
   `0002, 0003, 0004, 0005` one after another — the same path a deployment that upgraded every time
   would have taken. Migrations here are forward-only and additive by rule
   (`docs/decisions/0004-forward-only-migrations.md`), and the test suite — run by the first step
   above — applies the whole sequence to an empty database every time.
3. **Then the code.** If you somehow deploy code without applying migrations, the Worker notices
   that the database is behind and returns a clear error naming the command to run, instead of
   failing on whichever query first touches a column that does not exist. It checks again on every
   request until the database has caught up, so running the command is enough — no redeploy.

The newest thirty dumps are kept, on disk and in R2; older ones are removed as new ones are written.
If you deployed with the button, check which command your Workers Builds configuration runs: a bare
`wrangler deploy` skips all of the above, and `npm run deploy` is the one to set.

### If an update goes wrong

```sh
npm run db:restore -- backups/pre-deploy-<timestamp>.sql
```

To check that a dump restores before you need it, rehearse into a throwaway local database. Nothing
real is touched:

```sh
npm run db:restore -- backups/pre-deploy-<timestamp>.sql --persist-to=/tmp/rehearsal
```

`db:backup` leaves the dump in `backups/` on the machine that ran the deploy, and also uploads it to
`r2://<your-bucket>/backups/pre-deploy/`. If the deploy ran somewhere else, only the R2 copy
survives — fetch it from the dashboard or with `wrangler r2 object get`.

Restore accepts either a `.sql` dump from `db:backup` or one of the nightly JSON snapshots. A dump
replaces every table it contains — it is dropped and rebuilt from the dump — and, like a JSON
restore, gives every row a fresh sync number so phones re-read it. A dump also carries the schema
it was taken with: check out the previous tag and deploy it, or, to stay on the current version,
run `npm run db:migrate` after restoring.

Both paths are covered by `tests/worker/backup.test.ts`: the JSON path by wiping a database,
restoring it and confirming the reports reproduce the original figures; the dump path by applying a
wrapped dump over tables that already exist. What no test can cover is `wrangler` itself applying
the file to your remote database — try a restore with `--local` once before you need it.

### What a nightly snapshot brings back

From 1.4.3 on, a nightly snapshot (`schema: 2`) is a whole installation: the ledger, the passkeys
(public keys only — they check a sign-in, they cannot perform one), the main currency and currency
list, every exchange rate with its base, and the app's own settings. Restored onto a fresh database
with the migrations applied, it signs in and syncs like the original.

What a restore does on purpose:

- **Signs everyone out.** Sessions and pending invites are short-lived and are cleared rather than
  revived. Sign in again with your passkey.
- **Gives every restored row a fresh sync number**, above anything the database or the snapshot
  had seen. Phones re-download the restored state on their next sync instead of keeping what they
  had cached.
- **Cannot know about entries made after the snapshot.** A phone may still hold some locally. Open
  Settings → If something’s wrong → Re-sync from scratch on each phone after a restore so they
  match the server.

Snapshots taken before 1.4.3 (`schema: 1`) still restore the ledger and print a warning: they have
no passkeys, main currency or currency list, so sign in through Cloudflare Access (or claim the
household again) and check the main currency in Settings.

## Reminders (optional)

Settings → Reminders puts a count of due recurring payments on the app icon, and sends a
notification to each phone that turns it on. The icon count works with no setup. Notifications need
a key pair this installation signs them with, stored as Worker secrets:

```sh
npm run push:keys -- --subject https://your-app.workers.dev
```

The subject is the contact a push service (Apple's, for an iPhone) can use for your installation;
your app's address is enough, or use a `mailto:`. The script stores `VAPID_SUBJECT`,
`VAPID_PUBLIC_KEY` and `VAPID_PRIVATE_KEY` with `wrangler secret put` and never displays the private
key. Running it again makes a new pair. Phones re-subscribe on their next start, so nothing breaks,
but a phone not opened in the meantime misses notifications until it is.

The morning reminder goes out at 08:00 **Kyiv time** (`Europe/Kyiv`, `REMINDER_HOUR` in
`worker/reminders.ts`), from an hourly cron (`7 * * * *`) that sends once the hour has passed. That
keeps it at 08:00 through clock changes. If your household lives elsewhere, change the time zone
there. Nobody is messaged on a day with nothing due.

On an iPhone, reminders only work in the app added to the Home Screen (iOS 16.4 or later). Each
person turns them on for their own phone and allows notifications once, then can check delivery
with **Send a test**.

## Importing a lot of history

D1's free tier allows 100,000 rows written per day, and each index counts as a written row. A
one-shot import of ~35,000 transactions across four indexes is roughly 175,000 writes — over the
cap. Either split the import across two days, or take Workers Paid ($5/month) for the day you do
it. For an app holding a household's finances, a daily hard cap is the wrong thing to be gambling
on; day-to-day use is nowhere near these numbers.

## Getting your data out

Settings → Your data → **Export everything** downloads one JSON bundle plus a CSV per table, generated
entirely on your device from the local mirror. It works offline, and it works even if the Worker is
gone. That is deliberate: the exit is not a feature you have to ask anyone to enable.
