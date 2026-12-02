# TaskSpeck Strata server

This folder is the real app. It uses the same front end as the page at the root of the repository (the blue layout, Plus Jakarta Sans, the New request bar, and the notices and comments panel). The root `index.html` is left as it is, so GitHub Pages can keep serving that file on its own. This server serves its own copy, with accounts wired in.

## What is in place

People create an account, confirm their email, and sign in. The role is stored on the server. A building manager and an OC manager can switch with each other. A property manager stays a property manager. A contractor stays a contractor. The old Manager / Contractor switch is not shown once someone is signed in, because one account is one role.

Buildings and properties are stored on the server. A person only sees the buildings assigned to their own account, and never another organisation's. A postcode outside the served list goes on a waiting list instead of becoming a building. Common property and private property are kept apart. Jobs, quotes, test payments and QR reports are stored for that organisation only. Notices and comments are saved for that organisation only.

## How to run it

You need Node.js 22 or newer.

```
cd app
cp .env.example .env
npm install
npm start
```

Open http://127.0.0.1:8787

Until an email service is connected, confirmation and password-reset messages are written to `app/var/outbox.jsonl`. Open the link in that file, then sign in. Do not commit `.env` or the `var` folder.

To try the shareable sample on your own computer, set `DEMO_MODE=1` in `.env` and start again. The sample people, building and jobs load on their own. Confirmation links appear on the screen. Payments use Stripe test mode only; nothing is marked paid until Stripe confirms it. A banner says "Demo, test data only." Live payments and printable QR sheets stay off. Leave `DEMO_MODE` at `0` for a real setup.

```
npm test
```

The specification prototype and its original checks live in `prototype/`.

```
cd prototype
npm install
npm test
```

## What you need to set up

- An email sending service, by filling in `SMTP_HOST`, `SMTP_PORT`, `SMTP_USER`, `SMTP_PASSWORD` and `SMTP_FROM` in `.env`.
- A web address of your own, in `PUBLIC_BASE_URL`, before any link is sent to a real person.
- Hosting for this server. GitHub Pages can only serve the static file at the root. It cannot run accounts.
- A platform-owner sign-in. When `DEMO_MODE` is off, set both `OWNER_EMAIL` and `OWNER_PASSWORD` before the server starts. The published demo password is refused in that mode, and the demo owner account is not created. Demo mode (`DEMO_MODE=1`) is the only mode that creates the sample owner.

Stripe test payments can be started only after the security tests have passed. A live secret key is refused. Nothing is marked paid until a signed payment notice arrives. The platform does not keep a balance of the job money: the record says Stripe holds it, and a connected contractor account is the destination. Leave `STRIPE_SECRET_KEY` empty until you have a test key (`sk_test_...`). Set `SECURITY_GATE=passed` only on a machine where `npm test` has passed.

The postcodes we serve start as 39 Melbourne postcodes within about 12 km of Flinders Street Station, taken from approximate centres. The platform owner can replace that list. Check it against a postcode map before launch. Victorian public holidays for 2026 and 2027 are stored for later deadlines and must be checked against the Victorian Government list.

QR codes are web addresses with a random token. A manager can show a code on screen and download a PNG or an SVG. That download is not a printed label sheet. Printing a label sheet stays off until the security tests have passed and `PUBLIC_BASE_URL` is a permanent https address, not a temporary or localhost address. Urgent reports are emailed. They are not sent by text message. Demo mode keeps printing off even if those checks have passed.

## Keeping the data when a server restarts

The free Render web service forgets its disk when it sleeps or is replaced. Two optional stores keep the database and the uploaded files. Leave them unset on your own computer and for the demo. The app then keeps using the SQLite file and the local `var` folder. Nothing here creates a paid service for you.

Database, only if you want it to survive a restart:

1. In the Render dashboard, open this workspace and add a Postgres database. The smallest Render Postgres plan is a paid plan. Check the current price on Render’s pricing page before you confirm it. In 2026 the smallest database is roughly US$7 a month, and a busier one is more. Render’s prices change, so read the page on the day you buy.
2. Copy the connection string Render shows. Put it in the environment as `DATABASE_URL`. Do not paste that value into git or into a pull request.
3. Redeploy. The app creates its tables there. While `DATABASE_URL` is empty, it keeps using SQLite.

Files, only if you want photos and documents to survive a restart:

1. Create a Cloudflare R2 bucket. R2’s free allowance covers a small app (about 10 GB stored, and no fee for people downloading the files). Past that, storage is about US$0.015 per GB each month. Check Cloudflare’s R2 pricing page on the day you turn it on. You do not need a paid Render disk for the files.
2. Create an R2 API token that can read and write that bucket.
3. Set these environment variables, and leave them empty until you have the bucket. Do not put the real values in git:

```
S3_BUCKET
S3_ENDPOINT
S3_REGION
S3_ACCESS_KEY_ID
S3_SECRET_ACCESS_KEY
```

`S3_ENDPOINT` is the R2 S3 address Cloudflare shows for the bucket. `S3_REGION` can be `auto`.

## A daily check while the free service sleeps

The free web service stops when nobody is using it, so a timer inside the process does not run overnight. On startup the app catches up: it replays each missed Melbourne day, up to 14 days, then runs today’s checks. That covers document reminders, deposit expiry, card-hold capture, review windows, overdue payment reminders, invoice reminders and scheduled reports.

A Render cron job can trigger the same catch-up while the web service is asleep. Create a cron job that sends:

```
POST https://your-service.onrender.com/api/cron/run
Authorization: Bearer <CRON_SECRET>
```

Set `CRON_SECRET` on the web service and on the cron job. Use a long random value. Do not put it in git. If `CRON_SECRET` is empty, the endpoint refuses every request. The reply does not include the secret. A suggested schedule is `15 16 * * *` (16:15 UTC, which is early morning in Melbourne). The cron command can be:

```
curl -fsS -X POST "$PUBLIC_BASE_URL/api/cron/run" -H "Authorization: Bearer $CRON_SECRET"
```

Stripe test mode still needs `STRIPE_SECRET_KEY` (a test key only) and `STRIPE_WEBHOOK_SECRET`. If the webhook secret is missing, payment notices are rejected and a warning is written to the log. There is no built-in stand-in secret.

## Share a link

The file `render.yaml` at the root of the repository is a Render blueprint. It starts the free web service with `DEMO_MODE=1` and no secrets. The free service sleeps when nobody is using it, so the first open after that takes about a minute. The steps for creating the link are in the pull request that added this file. Pick the branch that contains `render.yaml`. It is not on `main` until that pull request is merged.
