# Browser end-to-end

This is the file to read before changing a core screen, and the log that shows whether `npm run e2e` last crashed.

`npm test` does not run this suite. GitHub Actions **test** does not either. A green pull request does not mean the browser checks passed. The run log below is the record.

## When to update it

Update `e2e/core.test.mjs` in the same change as landing, onboarding, the week, the basket, login, Profile, Meals, Ingredients, Ops, or Inbox. Then run:

```bash
npm run e2e
```

Commit the new rows the suite appends under [Run log](#run-log). Add a check when a feature adds a step a customer or the viewer admin can see. Keep the new failure label short. Do not log page text, names, addresses, emails, codes, or amounts from an order.

A `blocked` row means a `PLENTRY_*` secret was missing on that machine. That is not a product crash. A `fail` row is. The newest `pass` row for a test is the last time that check finished.

## How to run

Google Chrome must be on `PATH`. The suite serves this repo on `127.0.0.1` and drives that copy, so the branch under test is what runs.

Signed-in checks need these environment variables (values stay in Cloud Agent secrets, never in git):

- `PLENTRY_SMOKE_EMAIL`, `PLENTRY_SMOKE_PASSWORD` — a normal customer
- `PLENTRY_ADMIN_EMAIL`, `PLENTRY_ADMIN_PASSWORD`, `PLENTRY_ADMIN_TOTP_SECRET` — the viewer admin (I-A16). The TOTP value is the base32 setup key, not a 6-digit code.

Without those five, the logged-out week still runs. The other two stop at once and the log says which name was missing.

## How it works

`e2e/core.test.mjs` uses node:test and Playwright with system Chrome (`channel: "chrome"`), viewport 390×844, one test at a time. Headless Chrome gets `--no-sandbox` and `--disable-dev-shm-usage`. Service workers are blocked.

Each test opens a fresh browser context. An init script clears `#admin-list`, `#inbox-list`, `#orders-list`, and profile order text as soon as they leave “Loading…”, and it replaces the header name with “Account”. Assertions on Ops read those cleared nodes (charge-button count, whether a status control is enabled, load error or not). They never read the order text.

`fetch` rejects `pay`, `checkout`, `order-email`, Stripe, and any non-GET to `orders`, `meals`, `ingredient_prices`, `order_messages`, plus the receipt RPCs. Reads of the catalog and the Ops queue stay allowed. A Playwright route is not used: proxying the orders read left the queue on Loading.

Sign-in types into the fields and clears them in the same call, after `submitAuth` has read them. Failures throw a fixed label (`login rejected`, `week did not finish generating`, …). The log stores that label, not the page.

The suite does not place an order, open Stripe, capture, add a meal, add an ingredient, verify, edit, charge, or change a status. The viewer account must stay a viewer. Owner credentials make Add meal visible and the third check fails on purpose.

## The checks

### 1. Visitor plans a week

No account. Landing **Plan my week**, Tesco, diet Continue, tags Continue, postcode `E2 8AA`, dinners Continue, cupboard Continue. Then `#menu-week .day-card` is 1–7, the week shows `Basket £` and `5%`, and Ops stays hidden.

Failure labels: `app did not boot`, `store continue stayed disabled`, `week did not finish generating`, `week did not show 1 to 7 dinners`, `week did not show a basket total`, `week did not show the 5% fee`, `logged-out week showed Ops`.

### 2. Customer signs in

Password login. If the account has no saved week, the same onboarding runs. The week shows 1–7 dinners. Ops, Meals, Ingredients, and Inbox stay hidden, and no authenticator sheet appears. Basket opens on **Your basket** with a price and the 5% line. The order button is present and is not clicked. Profile **Sign out** returns the header to **Log in**.

Failure labels: `login sheet did not open`, `login rejected`, `customer login asked for a 2-step code`, `customer sign-in did not finish`, `customer week did not appear`, `customer saw an admin tab`, `basket drawer did not open`, `basket drawer was incomplete`, `profile sign out was missing`, `sign out did not return to Log in`.

### 3. Viewer admin reads and cannot write

Password login, then the 6-digit code from `PLENTRY_ADMIN_TOTP_SECRET`. Meals, Ingredients, Ops, and Inbox are visible. Meals shows at least one live card, and Add meal, Verify, and Edit stay unavailable. Ingredients shows at least one category, and Add ingredient stays hidden. Ops heading is **Ops — order queue**, the queue loaded, no Charge button is enabled, and no status control is enabled. Inbox heading is **Inbox**.

Failure labels: `authenticator sheet did not open`, `authenticator code rejected`, `viewer admin nav did not appear`, `viewer admin nav was incomplete`, `meals did not load for the viewer`, `viewer could add a meal`, `viewer could verify a meal`, `viewer could edit a meal`, `ingredients did not load for the viewer`, `viewer could add an ingredient`, `ops queue did not load`, `ops queue did not load (GET)` (or `POST` or `not sent`), `Ops heading was missing`, `viewer saw a charge button`, `viewer could change an order status`, `inbox did not open`.

## Run log

Newest first. `npm run e2e` inserts a row when it finishes. `pass` finished. `fail` crashed or missed a step. `blocked` did not start because a secret was missing. Notes are the short label only.

| When (GMT) | Commit | Test | Result | ms | Note |
|---|---|---|---|---|---|
| 2026-12-05 15:42 | 2a65784 | a visitor can plan a week without an account | pass | 3297 |  |
| 2026-12-05 15:42 | 2a65784 | a customer can sign in, see a basket, and not see Ops | blocked | 1 | Missing PLENTRY_SMOKE_EMAIL |
| 2026-12-05 15:42 | 2a65784 | a viewer admin can open Ops, Meals, Ingredients, and Inbox, and cannot write | blocked | 0 | Missing PLENTRY_ADMIN_EMAIL |
<!-- e2e-log:append-above -->
| 2026-12-04 18:05 | 99df2f4 | suite | pass | — | 3 pass, secrets present, no order |
