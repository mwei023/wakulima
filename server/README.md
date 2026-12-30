# Wakulima LAN Backup Receiver (ADR-001, Phase 2.1)

A small, zero-dependency Node service that runs on an **always-on computer in
the shop**, on the same router as the till. The till pushes its full JSON
snapshot here automatically. This is the off-device copy that makes a
lost/broken till a hardware problem, not a data-loss event. **Works with no
internet at all** — LAN only.

## One-time setup (on the backup computer)

1. Install Node.js 20+.
2. Copy this repo's `server/` folder over (or the whole project).
3. Run it:
   ```bash
   BACKUP_TOKEN=<pick-a-secret> node server/backup-server.mjs
   ```
   Env: `PORT` (default **8787**), `BACKUP_DIR` (default `./backups`),
   `MAX_SNAPSHOTS` (default 30), `BACKUP_SHRINK_TOLERANCE` (default `0.5`),
   `ALLOWED_ORIGINS` (default any).

   `BACKUP_TOKEN` is **required**. There is deliberately no default: a token
   shipped in the source is a published password. Without it the service starts
   but refuses every request with `503`.

The console prints its address, e.g. `http://0.0.0.0:8787` — that is the URL
the till uses.

## Router settings (once)

- DHCP-reserve the backup computer's IP (e.g. `192.168.1.10`) so it never changes.
- Make sure AP/Client **isolation is OFF** (device-to-device traffic allowed).
- Allow the port in the backup computer's firewall (inbound 8787 TCP).

## Till settings (once)

Settings tab → "Off-device backup (shop network)":
- Receiver URL: `http://192.168.1.10:8787`
- Backup token: the same `BACKUP_TOKEN`
- Save, then **Push backup now** to test — success toast means done. From then
  on pushes happen automatically (hourly, plus on app open / tab return).

The till runs in a browser, so both services answer CORS preflights
(`OPTIONS`) and the custom `x-backup-token` header. If the PWA is served over
HTTPS, an `http://` receiver is blocked as mixed content by the browser —
either serve the app over the same LAN or put both behind TLS.

## What it stores

Plain files in `BACKUP_DIR`:
- `latest.json` — the newest snapshot (a replacement till restores from this).
- `snapshot-<timestamp>.json` — every push, pruned to `MAX_SNAPSHOTS`.

Every write is temp-file-plus-rename, so a crash mid-write cannot truncate
`latest.json`.

### When a push is refused

The receiver protects the good copy:

| Situation | Response |
|---|---|
| Snapshot is drastically smaller than the stored one (fresh install's demo data, wiped DB) | `409` + the shrink detail. Retry with `?force=1` (token still required) if intentional. |
| Snapshot's `created_at` is older than `latest.json` (restored or clock-behind till) | `200` with `stale: true`; the file is kept, `latest` is not touched. |
| Wrong/missing token, on reads **or** writes | `401` |
| `BACKUP_TOKEN` unset on the receiver | `503` |

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /backup` | `x-backup-token` | Store a snapshot |
| `GET /latest` | `x-backup-token` | Newest snapshot (restore source) |
| `GET /snapshots` | `x-backup-token` | List stored files |
| `GET /health` | none | Liveness + whether a token is configured |

Reads need the token too: `/latest` is the entire customer, credit and sales
ledger, and it used to be readable by anyone on the shop WiFi.

## Recovery drill (do quarterly)

1. On the replacement till: open the PWA.
2. Set the receiver URL + backup token under *Settings → Off-device backup*.
3. *Data Export & Backup → Restore from the Backup Computer* → **Check backup
   computer** shows the snapshot's date and record counts → **Restore this
   snapshot** → confirm. The pull is authenticated and schema-validated before
   anything is replaced, and the data being replaced is first kept in the local
   rolling backups.
4. Sales, customers, credit balances and the receipt counter return exactly
   (proven by `src/lib/receiver.integration.test.ts`).

If the app itself is unavailable, the same file can be restored by hand: fetch
`latest.json` from `BACKUP_DIR` with the token (`curl -H "x-backup-token: …"
http://192.168.1.10:8787/latest -o latest.json`) and use *Restore from Backup
File* in the Backup tab.

Fresh-device recovery (v4 snapshots): the snapshot also carries local users
(hashed PINs) and shop settings. On the new device, the login screen's
**Recover shop from server** flow calls `POST /sync/pair` on the sync API with
the shop recovery code, then reads `GET /latest` with the same code as
`x-backup-token`. Set `SHOP_PAIRING_CODE` in `.env` (both API and receiver get
it in docker-compose; leave it empty to reuse `BACKUP_TOKEN`). The pairing
code has the same trust as `BACKUP_TOKEN` and is accepted for reads and
writes, so a recovered till keeps backing up automatically. Legacy v1–v3
snapshots still restore, but they carry no users.

If the shop later gets a VPS (ADR-001 stage 2), the same `latest.json` can be
shipped there nightly — the receiver is deliberately boring on purpose. A VPS
deployment **must** terminate TLS in front of both services; do not expose
`8787`/`8788` as plain HTTP to the internet.

---

# M-Pesa Daraja bridge (STK push, optional)

`server/mpesa/daraja-server.mjs` lets the till send a Safaricom payment prompt
to a customer's phone and receive the 10-character confirmation code back
automatically. The till never holds the Safaricom consumer secret or passkey —
only the bridge does.

**Without this service the POS still works:** the cashier types the code from
the M-Pesa SMS. Every code must be 10 letters/numbers, must include a letter,
and can be used on one sale only.

## Requirements

- A **Buy Goods Till** (Lipa na M-Pesa) with its shortcode and passkey.
- A Safaricom Daraja app (consumer key + secret). Start with `MPESA_ENV=sandbox`,
  then switch to `production` after testing with small real amounts.
- Outbound internet access from the machine that runs the bridge.
- A **public HTTPS callback URL** that Safaricom can reach:
  `https://your-host/mpesa/callback`. The callback must be publicly reachable,
  so this normally lives on a VPS behind Caddy/nginx, or via a tunnel. A shop
  LAN with no internet can still use manual code entry.

## Run

```bash
MPESA_API_TOKEN=<long-random-token> \
MPESA_ENV=sandbox \
MPESA_CONSUMER_KEY=... MPESA_CONSUMER_SECRET=... \
MPESA_SHORTCODE=123456 MPESA_PASSKEY=... \
MPESA_CALLBACK_URL=https://your-host/mpesa/callback \
MPESA_CALLBACK_SECRET=<another-long-random-token> \
node server/mpesa/daraja-server.mjs
```

Or with `docker compose up -d mpesa-daraja` after filling the `MPESA_*` values
in `.env`. The service listens on port **8789** (override with `PORT`).

## Endpoints

| Endpoint | Auth | Purpose |
|---|---|---|
| `POST /stk-push` | `x-mpesa-token` | Send a payment prompt: `{ phone, amountKes, accountRef? }` |
| `GET /status/:checkoutRequestId` | `x-mpesa-token` | `pending` / `success` (+ receipt code) / `failed` |
| `POST /callback?token=…` | callback secret | Safaricom's payment result (public HTTPS) |
| `GET /health` | none | Liveness + whether Daraja is configured |

## Till setup

Settings → **M-Pesa Daraja (STK push)**:
- Bridge URL: `http://<server-ip>:8789` (or the HTTPS public URL)
- API token: the same `MPESA_API_TOKEN`

Then in POS choose **M-Pesa**, enter the customer's phone, and click
**Send request**. When Safaricom confirms payment, the code fills in
automatically; click **Complete Sale**. If the prompt fails or times out, type
the SMS code manually.

## Safety rules in the bridge

- A success callback must match the CheckoutRequestID we created **and** the
  requested amount; a mismatch is recorded as failed, never as paid.
- The callback URL carries a secret `?token=`, so a forged callback URL is
  rejected.
- A payment stays `pending` until Safaricom's callback arrives. If the callback
  is lost, the status poll queries Daraja to detect an explicit failure.
- Secrets are never logged or returned by `/health`.
- `MPESA_API_TOKEN` is required; without it the till endpoints answer `503`.
