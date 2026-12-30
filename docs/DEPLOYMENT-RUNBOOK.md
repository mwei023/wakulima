# Wakulima Deployment Runbook

This runbook is for installing Wakulima on the actual shop machine and getting it into daily production use with real store data, backups, and a verified restore flow.

## 1. Scope

This app is designed as a local-first POS and inventory system. It runs as a static web app and stores its operational data in IndexedDB on the machine/browser.

Production deployment therefore has three parts:

1. Install and serve the app on a reliable shop computer.
2. Perform the first-run shop setup with real product and customer data.
3. Configure backup and restore so the shop can recover from a machine loss or corruption.

## 2. Production requirements

Minimum:
- One reliable shop computer (preferably a small desktop or laptop kept on)
- Chrome or Edge (latest stable)
- Node.js 20+ only for building and local serve tasks
- Internet access for one-time installation and updates
- A backup receiver or a regular manual export workflow

Recommended:
- UPS or stable power supply
- Chrome set to open the app in kiosk/full-screen mode for cashier use
- A dedicated directory such as `/opt/wakulima` or `C:\Wakulima`
- A backup machine or cloud location for off-device copies

## 3. Install the app

On the shop machine:

```bash
cd /opt/wakulima
npm install
npm run build
```

This produces the production files in `dist/`.

## 4. Serve the app

Use a static hosting method. Recommended options:
- Nginx on the shop machine
- a small local static server process
- a simple internal web server if the shop only needs a single machine

Example with a basic static server:

```bash
cd /opt/wakulima
npx serve dist -l 4173
```

Then open the app in the browser at:

```text
http://localhost:4173
```

For kiosk mode, open it in Chrome as:
- full-screen
- start on login or via a desktop shortcut
- set the browser to keep the app running in a fixed tab

## 5. First-run setup on the real shop machine

Because the app intentionally starts blank, the first time it opens you must set up the shop data manually.

Do this in order:

1. Open the app in the browser
2. Create or confirm the shop profile / store record
3. Create admin and cashier users if needed
4. Add the first products manually or from a CSV/import process
5. Add registered customers and credit limits
6. Set any opening balances or historical debt
7. Add initial stock quantities
8. Verify selling prices and cost prices in integer cents
9. Confirm the receipt numbering is correct

Important:
- Do not rely on demo/mock products or customers
- Keep the initial stock accurate before the first sale day
- All money values should already be stored as integer cents

## 6. Initial data entry checklist

Before the first live sale:

- [ ] Store name recorded
- [ ] Product list loaded
- [ ] Each product has category, unit, stock quantity, cost price, selling price
- [ ] Reorder levels set
- [ ] Registered customers entered
- [ ] Customer credit limits entered
- [ ] Opening balances checked
- [ ] Walk-in customer is available for non-credit sales
- [ ] At least one test product exists for a sales rehearsal

## 7. Configure backup receiver

For daily safety, the shop should push backups to a backup receiver on an always-on computer or internal server.

Required settings:
- receiver URL
- backup token
- correct network access from the till to the receiver

Recommended layout:
- one shop computer runs the receiver service
- tills push snapshots automatically
- a daily off-device export is retained in a separate secure folder

Test backup flow:

```bash
npm run backup-server
```

Then in the app:
- open Settings
- set the receiver URL and token
- click “Push backup now”
- confirm the backup files appear on the receiver

## 8. Validate restore process

This is the most important operational drill.

Before going live, perform a test restore:

1. Make a few sales and a few product edits
2. Export or push a backup
3. Wipe the local IndexedDB data or restore to a fresh browser profile
4. Import the backup or pull the latest snapshot
5. Verify:
   - products exist
   - customers exist
   - sales remain
   - stock totals match
   - outstanding balances match
   - receipt counter continues correctly

## 9. Daily operating rules

For daily use:

- [ ] Do not clear browser storage without a verified backup
- [ ] Export or push a backup at end of each business day
- [ ] Check backup reminder banners in the app
- [ ] Keep at least one backup outside the till machine
- [ ] Keep the shop computer on a stable power source
- [ ] Do not use the app with a stale browser cache after a deployment update
- [ ] Review audit logs when a discrepancy is found

## 10. Deployment sign-off checklist

Before declaring the shop live:

- [ ] `npm install` succeeded on the production machine
- [ ] `npm run build` succeeded
- [ ] app served successfully from the machine
- [ ] browser opens and loads without errors
- [ ] products and customers entered
- [ ] stock counts correct
- [ ] sales can be made in cash, M-Pesa, and credit flows
- [ ] returns work
- [ ] void sale flow works
- [ ] backup push works
- [ ] restore test succeeds
- [ ] a second person verifies the data before the first full business day

## 11. Rollback / recovery

If the machine fails:

1. Restore the app on the replacement machine
2. Restore data from the latest backup
3. Verify stock and customer balances before reopening sales
4. Re-run a short sales rehearsal before resuming normal operations

## 12. Recommended production posture

For this project, the safest setup is:
- one local-first till machine
- one always-on receiver machine
- daily backup push
- one off-device copy every day
- restore rehearsal at least once per month

This is the practical production baseline for the shop with the current architecture.

## 13. Production hosting: pick one of these two shapes

### A. Single-PC kiosk (simplest, recommended for one shop)

- One shop computer. The app is served on that same computer at
  `http://localhost:4173` (or `http://127.0.0.1:4173`).
- `localhost` counts as a secure context, so the PWA installs, the service
  worker caches the app for offline use, and browser storage persistence works.
- The backup receiver and sync/M-Pesa services can run on the same computer
  (Docker Compose) or on a second always-on PC on the same router.
- Chrome opens the till in kiosk/full-screen on login. Use one dedicated OS
  account that only the owner controls, and one dedicated Chrome profile.
- Keep a daily copy of the backup folder OFF this computer (USB or cloud).

Do **not** open the app over plain `http://192.168.x.x` on other devices:
service workers, install, camera scanning and storage persistence need HTTPS
(except on localhost).

### B. LAN or multi-till with HTTPS

If more than one device will use the till, put the app behind HTTPS:

- Serve the built `dist/` folder with Caddy or nginx on a shop server or VPS.
  A minimal Caddyfile is enough:

  ```caddy
  shop.example.com {
      root * /opt/wakulima/dist
      file_server
      try_files {path} /index.html
  }
  ```

- Caddy obtains and renews a TLS certificate automatically.
- Put the backup receiver, sync API and M-Pesa bridge behind the same HTTPS
  host as reverse proxies (or keep them on the LAN **only if** the app itself
  is served over plain HTTP on localhost). An HTTPS page cannot call an
  `http://` service — the browser blocks it as mixed content.
- Never expose ports 8787, 8788 or 8789 directly to the internet without TLS.
- Restrict `ALLOWED_ORIGINS` in `.env` to the exact till origin, e.g.
  `ALLOWED_ORIGINS=https://shop.example.com`.

### Commit and tag before deploying

Deploy from a committed, tagged build — not from an uncommitted working tree:

```bash
npm run lint && npx tsc --noEmit && npx vitest run && npm run build
```

Build the `dist/` folder on the machine that serves it (or copy `dist/` there).

## 14. M-Pesa Till with Daraja (STK push)

Without Daraja the POS still records M-Pesa sales: the cashier types the
10-character confirmation code from the customer's SMS. The app rejects phone
numbers, wrong-length input, and any code already used on another sale.

To add automatic STK push:

1. Get a Safaricom Daraja app (consumer key + secret) and the Buy Goods Till
   shortcode + passkey. Start with `MPESA_ENV=sandbox`.
2. Choose a public HTTPS callback URL, e.g.
   `https://shop.example.com/mpesa/callback`, and a long random
   `MPESA_CALLBACK_SECRET` and `MPESA_API_TOKEN`.
3. Fill the `MPESA_*` values in `.env` and start the bridge:
   `docker compose up -d mpesa-daraja`, or
   `node server/mpesa/daraja-server.mjs`.
   See `server/README.md` for the full endpoint and env reference.
4. In the till: Settings → **M-Pesa Daraja (STK push)** → enter the bridge URL
   and the same `MPESA_API_TOKEN` → Save → reload the POS tab.
5. Test with a small sandbox payment. Check that the receipt code fills in and
   `Complete Sale` records the sale with that code.
6. Switch to `MPESA_ENV=production` only after the sandbox flow is confirmed.

Operational rules for M-Pesa:

- If the bridge is down or the internet is out, the cashier enters the SMS code
  manually. Selling never waits on Daraja.
- Reconcile M-Pesa sales against the Safaricom statement daily: every sale
  with `payment_method = mpesa` must have a matching confirmation code.
- Never reuse a code. The app blocks a duplicate code locally; if the same code
  appears on two tills, treat the second sale as suspect and check the
  Safaricom statement.

## 15. One-box cloud host (24/7 without shop hardware)

The whole server side can run on one small VPS: Postgres, sync API, backup
receiver, M-Pesa bridge, the built PWA and a Caddy HTTPS front door. The
existing shop PC/phone stays the counter till (one device is still needed to
sell); the VPS is the always-on copy and public HTTPS endpoint.

1. Rent a VPS (2 GB RAM is enough) and point a domain's A record at it.
2. On the VPS: install Docker, copy this repo to `/opt/wakulima`, and run
   `npm install && npm run build` (or copy the built `dist/` folder).
3. Copy `.env.example` to `.env` and fill in: `POSTGRES_PASSWORD`,
   `ADMIN_TOKEN`, `BACKUP_TOKEN`, `SHOP_PAIRING_CODE` (same as `BACKUP_TOKEN`
   is fine), `DOMAIN`, `ALLOWED_ORIGINS=https://<DOMAIN>`, and the `MPESA_*`
   values (callback `https://<DOMAIN>/mpesa/callback`).
4. Start everything with the VPS override (it binds API ports 8787–8789 to
   127.0.0.1, so only Caddy on 80/443 is public):
   `docker compose -f docker-compose.yml -f deploy/docker-compose.vps.yml up -d --build`.
5. On the till open `https://<DOMAIN>` (not the raw ports). In Settings set:
   Sync server URL `https://<DOMAIN>`, Backup receiver URL `https://<DOMAIN>`,
   M-Pesa bridge URL `https://<DOMAIN>/mpesa`. Do not use the base compose
   file alone on a public host: it publishes 8787–8789 on all interfaces.
   Add other tills from the server with
   `curl -X POST https://<DOMAIN>/devices -H "x-admin-token: …" -d '{"name":"Till 2"}'`
   (or use the recovery flow below).
6. Take a VPS provider snapshot schedule AND keep a daily off-site copy of the
   `latest.json` backup (or its folder volume). One VPS is still one machine.
7. Add a free uptime monitor that checks `https://<DOMAIN>/healthz` (the sync
   API health route, exposed by Caddy) and alerts by email/SMS.

Warning about offline: the till works offline and queues sales. If the till
device dies while offline, sales not yet synced cannot be recovered. Keep the
till online when selling; the app syncs within seconds.

## 16. Replacing a phone or PC (fresh-device recovery)

A replacement device needs no manual data entry and no curl commands.

1. Install/open the app at the same web address as before (browser data is
   tied to that address — keep the domain stable).
2. On the setup screen choose **Replacing a device? Recover shop from server**.
3. Enter the shop server URL (the same address), the **shop recovery code**
   (`SHOP_PAIRING_CODE`, or `BACKUP_TOKEN` if that is empty), and a device
   name such as `Counter phone`.
4. The app registers itself with the server, downloads the latest snapshot
   (products, customers, sales, returns, users with hashed PINs, shop
   settings) and catches up on newer changes. Then reload shows the normal
   login screen. Log in with your existing PIN.

Requirements and limits:
- The backup snapshot must come from the v4 (current) app so it contains the
  shop's user accounts. After upgrading, push one backup from the working
  till before relying on recovery.
- The snapshot restores users and shop settings too; the recovery code is the
  only secret needed. Keep it safe like a spare shop key. A recovered till
  stores the recovery code as its backup token, so if you change
  `SHOP_PAIRING_CODE`, update Settings → Off-device backup on that till too.
- Each recovered device gets its own device token and receipt number block, so
  receipt numbers never collide with the old device.
- If the device was offline when it died, anything not yet synced is lost.
  Watch the pending-sync count before closing the till.

## 17. Payments gaps still to plan for

These do not block a controlled single-till pilot, but know them before scaling:

- No cash-drawer/shift close (opening float, expected vs counted cash, Z report).
  Do a manual cash count and reconcile daily.
- Refunds/voids reverse stock and credit but do not record a separate payout or
  M-Pesa reversal record. Keep a manual note for cash/M-Pesa refunds.
- Credit repayments capture an amount and method but do not print a receipt.
- Receipt/business name/address are still hard-coded in the app; set them before
  printing customer receipts if the shop details differ.
- Suppliers and purchase orders are not persisted yet — keep procurement on
  paper or the existing system.
