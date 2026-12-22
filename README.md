# ErpNet.FP.js

A Node.js port of [ErpNet.FP](https://github.com/erpnet/ErpNet.FP) — a lightweight HTTP server that provides a REST/JSON API for communicating with fiscal printers.

## Why this port exists

The original ErpNet.FP is written in C# and targets .NET. While it runs well on modern hardware, deploying it on **older Raspberry Pi devices** (e.g. Raspberry Pi 2) is impractical — .NET runtime performance on ARMv7 is poor and resource usage is high for a simple serial gateway workload.

This port replaces the .NET runtime with Node.js, which has excellent ARM support, low memory footprint, and official binaries for Raspberry Pi. The result is the same REST API and the same fiscal printer protocol support, running comfortably on a Raspberry Pi 3 with 1 GB of RAM.

## Compatibility

The HTTP API is fully compatible with the original ErpNet.FP server. Existing clients (such as Odoo POS modules) work without modification.

Supported printer families (ISL protocol):

- **Datecs** — FP-700, FP-700X, and variants (`bg.dt.p.isl`, `bg.dt.c.isl`, `bg.dt.x.isl`)
- **Eltrade** (`bg.ed.isl`)
- **Daisy** (`bg.dy.isl`)
- **Incotex** (`bg.in.isl`)
- **ICP** (`bg.is.icp`)
- **Tremol ZFP** (`bg.zk.zfp`, `bg.zk.v2.zfp`)

## New: Fiscal Memory Report

This port adds `POST /printers/:id/mreport` — an endpoint not present in the original server that prints a **fiscal memory report** directly from the printer's fiscal memory module.

```text
POST /printers/{printerId}/mreport
```

Request body (all fields optional):

```json
{
  "startDate": "2024-01-01",
  "endDate":   "2024-03-31",
  "detailed":  false
}
```

| Field       | Description                                                      |
| ----------- | ---------------------------------------------------------------- |
| `startDate` | Beginning of the date range (ISO date). Omit for full memory.    |
| `endDate`   | End of the date range (ISO date).                                |
| `detailed`  | `false` (default) — short report; `true` — full detailed report. |

The short report (`detailed: false`) prints a summary of daily Z-report totals for the requested period. The full report (`detailed: true`) prints every individual receipt record from fiscal memory. Both reports are printed directly on the fiscal printer's paper tape.

## New: Unique Sale Number (УНП) reservation

This port adds `POST /printers/:id/usn` — an endpoint not present in the
original server. It lets the print server act as the authoritative, **offline-safe**
source of Unique Sale Numbers (УНП) for a fiscal device, per Наредба № Н-18/2006,
Приложение №29 т.9.

```text
POST /printers/{printerId}/usn
```

Request body:

```json
{
  "operatorCode": "0001",
  "idempotencyKey": "00042-001-0007"
}
```

| Field            | Description                                                       |
| ---------------- | ----------------------------------------------------------------- |
| `operatorCode`   | 4-char operator code embedded in the USN (Odoo `res.users.ref`).  |
| `idempotencyKey` | Stable per-sale key (Odoo POS order `uid`); retries reuse number. |

Response:

```json
{
  "uniqueSaleNumber": "DT970048-0001-0000001",
  "sequenceNumber": 1,
  "serialNumber": "DT970048",
  "reused": false
}
```

The device serial is resolved from the printer itself. The per-device counter is
**persisted durably** (write to temp → `fsync` → atomic rename → directory
`fsync`, plus a `.bak` snapshot) so a crash or power loss can never repeat or
lose a number, and allocation is **idempotent** by `idempotencyKey` so retries
and client reloads never burn or duplicate a number. Because it performs no
fiscal-device or network I/O, a client (such as an Odoo POS on an unreliable
internet link) can reserve a УНП over the LAN even while the internet is down.

### State location

The counter lives **outside the app directory** so a `git pull`, container
rebuild or `npm ci` cannot wipe it. Resolution order:

1. `UsnStatePath` in the `ErpNet.FP` section of `appsettings.json`
2. `USN_STATE_PATH` environment variable
3. `~/.erpnet-fp/usn-state.json` (default)

On systemd, prefer `StateDirectory=erpnet-fp` and point `USN_STATE_PATH` at
`/var/lib/erpnet-fp/usn-state.json`.

### Fail-closed safety & initialization

A duplicate УНП is a hard compliance violation, so the register **never invents a
starting number**:

- A device must be **explicitly initialized before it can mint** — with `0` for a
  brand-new device, or the recovered high-water mark after a state loss.
- A **missing** state file (deleted / reformatted / redeployed) leaves devices
  *uninitialized*; minting is refused (not silently restarted at 1).
- A **corrupt or wrong-shaped** state file makes the service refuse to start.

```text
GET  /printers/{printerId}/usn            → { serialNumber, initialized, counter, issuedKeys, statePath }
POST /printers/{printerId}/usn/init       → initialize / reseed the counter
```

`/usn/init` body: `{ "startSequence": <int>, "force": <bool>, "allowDecrease": <bool> }`.
It is **forward-only** (refuses to lower the counter unless `allowDecrease`) and,
when the `USN_ADMIN_TOKEN` env var is set, requires a matching
`X-USN-Admin-Token` header.

> **Limitation — `USN_ADMIN_TOKEN` vs. the Odoo POS init dialog.** The
> *Initialize / Recover УНП* dialog in the `plana_pos_fiscal` Odoo module calls
> these `/init` endpoints straight from the browser and does **not** send the
> `X-USN-Admin-Token` header (and the CORS allow-list does not permit it), so a
> print server started with `USN_ADMIN_TOKEN` set will reject the dialog with
> HTTP 401. It fails safe — no counter is changed — but the dialog then cannot
> initialize or recover a counter. If you rely on that dialog, **leave
> `USN_ADMIN_TOKEN` unset** and protect the `/init` endpoints by keeping the
> print server on a trusted LAN reachable only by the POS/Odoo hosts. Normal УНП
> minting (`POST /usn`) is never gated by the token — only `/init` is.

### Recovery after a state loss

The УНП recorded in Odoo (`pos.order.fiscal_usn`) is the audited system of record
and the recovery source of truth. Under the СУПТО retention model (Наредба № Н-18
Прил.29 т.12), **every issued УНП belongs to a retained order — completed or
cancelled/анулирана — and all are synced**, so once every terminal is drained
Odoo's `MAX` is the **exact** high-water mark. Н-18 forbids gaps, so recovery
reseeds to that exact value, no margin:

1. Stop selling on the affected device and **drain every terminal**: finish or
   cancel all open sales, then let the offline queues fully sync so every issued
   number (incl. cancelled sales) has reached Odoo.
2. Measure the per-device high-water mark:

   ```sql
   SELECT MAX(CAST(split_part(fiscal_usn, '-', 3) AS integer))
   FROM pos_order WHERE fiscal_usn LIKE 'DT970048-%';
   ```

3. Reseed forward: `POST /usn/init { startSequence: <max>, force: true }`.

The Odoo module `plana_pos_fiscal` automates steps 2–3 via the
**Initialize / Recover УНП** button on the POS config (run it from a browser on
the device's LAN). Only if a full drain is impossible should an operator add a
margin — accepting a documented gap in preference to a duplicate.

### Viewing УНП state in the admin page

The admin page (the service root, e.g. `http://<host>:8001/`) shows a read-only
**УНП state** panel under each detected printer — for validation without any
tooling. Click **Detect Printers**; each device then lists:

| Field | Meaning |
| --- | --- |
| Serial (ФУ ИН) | the device's individual number |
| Current sequence (high-water mark) | the counter — the last issued sequence |
| Next УНП | `SERIAL-…-<counter+1>` (the operator segment is filled per cashier at mint) |
| Remembered sale keys | how many recent idempotency keys are cached |
| State file | absolute path of the durable counter file |

A green **initialized** / red **NOT initialized** badge reflects the fail-closed
state, and a **Refresh УНП state** button re-reads it live. The panel is backed by
`GET /printers/:id/usn`, so it does no device or backend I/O and works offline.

## New: No second receipt after a restart

On 18.12.2026 a shop Pi lost power a few minutes after printing a sale. The task
table was only in memory, so afterwards `GET /printers/taskinfo` answered
`unknown` for that receipt; the till sent the order again (changed into a
different sale by then) under the same УНП, and the device printed a second
receipt. Two things now stop that.

**Task results survive a restart.** Tasks for documents that reach paper —
receipt, storno receipt, invoice, credit note, deposit, withdrawal, service
receipt, Z report — are written to `task-results.json` before the device is
touched and again with its answer. At start-up they are loaded before the
first request is served, so `taskinfo` answers as it did before the restart,
for the same one-hour retention. The file sits next to the УНП state
(`TaskStatePath` in `appsettings.json`, else `TASK_STATE_PATH`, else the УНП
state's directory). It is a cache: if it is unreadable the service starts
with an empty table and keeps the bad file as `task-results.json.corrupt-<ms>`.

A document the restart interrupted (sent to the device, no answer recorded)
may or may not be on paper. Its task answers **`E802`** as a task error for the
one-hour window, so a client that rejoins the task (same `taskId`) is told to
check the device's last receipt instead of printing a copy. After the window
the task is gone and a retry prints.

**One УНП, one receipt.** When a receipt or invoice with a `UniqueSaleNumber`
prints, the УНП is recorded in the УНП state (the last 1000 sales). Another
receipt or invoice under that УНП is then not sent to the device:

| Sent again | Answer |
| --- | --- |
| the same sale (same document type, items, payments, recipient) | the original receipt's answer, plus warning **`W801`** |
| a different sale | a device-style rejection, error **`E801`**, naming the earlier receipt; ring the sale up as a new order, which gets its own УНП |

Storno receipts and credit notes carry the original sale's УНП (Наредба Н-18,
Прил.29 т.10) and are never checked or recorded.

## New: Invoice and credit note (invoice on the fiscal receipt)

The service can print a **fiscal invoice** (фактура) or **credit note** (кредитно
известие) directly on the fiscal receipt, so the fiscal document *is* the legal
invoice — no separate paper invoice needed.

```text
POST /printers/{printerId}/invoice      → print a fiscal invoice
POST /printers/{printerId}/creditnote   → print a fiscal credit note (storno)
```

Both use the same **async task** pattern as `/receipt` (`?asyncTimeout=0&taskId=…`,
then poll `taskinfo`), so retries are idempotent.

**Device capability — check before offering it.** Invoice printing is only
implemented by SIS-type devices. `GET /printers/{printerId}` reports the flags:

```json
{ "supportsInvoice": true, "supportsCreditNote": true,
  "invoiceNumberAssignment": "device-assigned",
  "creditNoteNumberAssignment": "device-assigned" }
```

On a device that doesn't support it the call returns error **`E413`** (not
supported) — so gate the feature on `supportsInvoice` / `supportsCreditNote`.

**Request body** — a normal receipt/reversal payload plus a `recipient`:

```json
POST /printers/{printerId}/invoice
{
  "uniqueSaleNumber": "DT970048-0001-0000042",
  "recipient": {
    "name": "ACME EOOD",
    "identifier": "203945123",
    "identifierType": "legal-registration",
    "address": "ul. Vitosha 1",
    "city": "Sofia",
    "vatNumber": "BG203945123"
  },
  "items":    [ { "text": "Product", "quantity": 1, "unitPrice": 10.0, "taxGroup": 2 } ],
  "payments": [ { "amount": 10.0, "paymentType": "card" } ]
}
```

- `identifierType` ∈ `unspecified` · `legal-registration` · `national-id` ·
  `foreigner-id` · `tax-number`. `name`, `identifier`, `identifierType` and
  `address` are required (missing ones → **`E405`**).
- **Number assignment:** when the flag is `device-assigned` (the default) the
  device sets the invoice/credit-note number — do **not** send `number`
  (sending one → **`E412`**). When it is `external-required`, send `number`.
- A **credit note** additionally requires `originalInvoiceNumber` and carries the
  reversal fields (`reason`, `receiptNumber`, `receiptDateTime`,
  `fiscalMemorySerialNumber`) that point back at the original document.

**In Odoo (`plana_pos_fiscal`):** enable *Invoice on fiscal receipt* on the POS
config to print the invoice on the device for to-invoice orders with a customer —
automatically skipped (falling back to a plain receipt) when the device lacks the
capability. The standard Odoo invoice flow remains available when the toggle is off.

## New: Service receipt (СЛУЖЕБЕН БОН)

`POST /printers/:id/servicereceipt` prints free text on the fiscal device,
outside the fiscal memory — e.g. a ПКО/РКО voucher right after a cash in/out.
The device adds its own header, footer, document number and the "СЛУЖЕБЕН БОН"
marking; the slip is kept in its electronic journal (КЛЕН).

```
POST /printers/{printerId}/servicereceipt?taskId=<idempotent id>
Content-Type: application/json

{
  "Lines": [
    { "Text": "РАЗХОДЕН КАСОВ ОРДЕР", "Bold": true, "Align": "center" },
    "№ 07000123          Дата: 18.10.2026",
    "Сума: 150.00",
    "Основание: внасяне в банка",
    "",
    "Получил: .....................",
    "Касиер:  ....................."
  ]
}
```

Each entry is a string or `{ Text, Bold, DoubleHeight, Align }` (`left` |
`center` | `right`). Lines are wrapped at word boundaries to the device's width
(the devices truncate long lines silently, losing the end — on a voucher, the
amount); embedded newlines split a line; control characters are removed.
Formatting is applied where the device supports it (Datecs X family) and
ignored elsewhere; alignment is emulated with spaces where it is not native.

**Reprint:** add `"Copy": true` and the slip is marked `КОПИЕ` (centred, bold)
before and after the lines — the device's own document number still changes.

Response: `{ ok, messages, printed, closed, slipNumber, linesPrinted }`

- `printed: true` — every line printed and the slip closed normally. This is the
  only state in which the voucher is complete; anything else, print it again.
- `closed: false` — this job may have left a service receipt **open** on the
  device (`E703`), and it will refuse fiscal receipts until it is closed. See
  *Recovery* below — the caller does not have to do anything to unblock it.
- `slipNumber` — the device's document number for the slip, the same counter
  fiscal receipts use (read with command 113 on Datecs P, from the close answer
  on Datecs X). If it cannot be read, the slip still counts as printed and the
  response carries warning `W704`. `linesPrinted` — physical lines actually
  printed (after wrapping), also on a partial print.

**The service deposit/withdrawal slip cannot carry the reason.** `POST
/printers/:id/deposit` and `/withdraw` use command 70, which on both Datecs
families takes only the amount (P: `[<Amount>]`, X: `{Type}<SEP>{Amount}<SEP>`).
Print the reason on the voucher.

**Why this and not `/rawrequest`:** a slip is open → lines → close. Chained as
separate `/rawrequest` calls, anything interrupting it half way (a reload, a
dropped connection, a power cut) leaves a service receipt open on the device,
which then refuses every fiscal receipt until someone closes it. This endpoint
runs the whole slip as one queued job, closes the slip if any line fails
(`W702`: only part printed — print again), clears a slip left open by an
earlier interrupted attempt, and never touches an open *fiscal* receipt.

**Supported on:** Datecs P (FP-700, FP-800) and Datecs X (FP-700X) — commands
38/42/39 checked against each family's programmer's manual
(`supportsServiceReceipt` in `/printers`). Other drivers answer `E700`.

**Legal:** under Наредба Н-18 a registered device may issue service receipts
only in expressly listed cases — documents for service-deposited/withdrawn
amounts among them — and never for a sale or a customer order. The endpoint
cannot check content; that is the caller's responsibility.

Errors: `E700` not supported · `E701` invalid request · `E702` device refused or
failed · `E703` the slip could not be closed (the device will refuse fiscal
receipts until it is).

**Recovery from `E703`.** The usual cause is the paper running out mid-slip:
the device then refuses every print command, the close included, without
changing state; or it lost power or connection. The slip stays open until the
device can print again. The print server closes it by itself:

- Before every job the device would refuse while a slip is open — receipt,
  storno, invoice, credit note, deposit, withdrawal, X/Z/period reports,
  duplicate, set date/time — it checks the device's status bytes (byte 2 bit 5,
  "service receipt open", on Datecs P and X). If a slip is open it closes it
  (the device prints the slip's footer), runs the job, and adds warning `W703`
  to the job's response. With nothing open this costs no extra command.
- If the slip still cannot be closed, the job is **not attempted** and
  answers `E703` naming the reason (e.g. no paper). Fix that and retry.
- `POST /printers/:id/reset` (the POS's *Reset device*) does the same with a
  fresh status read, and no longer reports an error just because no fiscal
  receipt was open to abort.

So the caller's part is only this: on `printed: false`, keep the voucher as not
printed and print it again — with a **new** `taskId` (a reused one returns the
earlier result) and without `Copy` (the interrupted slip was never complete).
A sale in between needs no special handling.

## New: Cash-voucher numbers (ПКО / РКО)

Two gapless series per fiscal device — **ПКО** (incoming, `PKO`) and **РКО**
(outgoing, `RKO`) — numbered `<prefix><counter>`, digits only: prefix `07` and
the default 6-digit counter give `07000045`. Allocation is local to the print
server, like the УНП, so it works while the internet is down, and it is stored
in the same durable state file (in its own `vouchers` section — seeding a
voucher series never makes a device look УНП-initialized).

```text
POST /printers/{printerId}/vouchernumber/init  → seed / reseed one series
POST /printers/{printerId}/vouchernumber       → reserve the next number
GET  /printers/{printerId}/vouchernumber       → both series' state
```

**Seed** (once per series, from the system that owns the books):

```json
POST /printers/{printerId}/vouchernumber/init
{ "type": "РКО", "prefix": "07", "startSequence": 44 }
→ { "serialNumber": "…", "type": "RKO", "prefix": "07", "width": 6, "counter": 44 }
```

`startSequence` is the **last number already used** (0 for a new book) — the
counter part only, without the prefix; the next reservation gets 45. Optional
`width` (1–10, default 6). Reseeding an initialized series needs `force: true`
and is forward-only unless `allowDecrease: true` — also across a prefix change,
since the register cannot know whether the old prefix's numbers were used.
Gated by `X-USN-Admin-Token` when `USN_ADMIN_TOKEN` is set.

**Reserve** — before the device moves any cash, keyed by the cash move's own id:

```json
POST /printers/{printerId}/vouchernumber
{ "type": "RKO", "idempotencyKey": "<cash move uuid>" }
→ { "voucherNumber": "07000045", "sequenceNumber": 45, "type": "RKO",
    "prefix": "07", "serialNumber": "…", "reused": false }
```

The same key always returns the same number (`reused: true`), so a retry, a
reload or a resend after a power cut never burns a second one. The same key
under the other type is refused — one cash move is one voucher. Accepted type
spellings: `ПКО`/`PKO`/`in` and `РКО`/`RKO`/`out`. An uninitialized series
refuses (400) rather than invent a starting number.

## New: ESC/POS receipt printers (pass-through)

Plain ESC/POS printers attached to the box — e.g. a Datecs EP-2000 for kitchen
tickets and pre-bills — can be used by any computer on the network. The server
does not build ESC/POS itself: the client sends the finished bytes and the
server writes them to the printer unchanged. Nothing here is fiscal.

```json
"ErpNet.FP": {
  "EscPosPrinters": {
    "kitchen": { "Port": "/dev/serial/by-path/platform-…-usb-0:1.3:1.0", "BaudRate": 115200 }
  }
}
```

Name the port by its `/dev/serial/by-path/…` link: `/dev/ttyACM0` and
`/dev/ttyUSB0` change with plug order. `BaudRate` (default 115200) matters only
on an RS-232 cable; the EP-2000's own USB port is a virtual serial port
(CDC ACM) and ignores it. Configured ports are **never probed by fiscal-printer
detection** — its ISL frames would print as garbage — including a detection
started by hand while `AutoDetect` is off.

```text
GET  /escpos                 → [{ id, port, baudRate, present }]
GET  /escpos/{id}/status     → { ok, status }
POST /escpos/{id}/print      → { ok, bytes, status }
```

`print` takes the job as an `application/octet-stream` body, or as JSON
`{ "data": "<base64>" }`, up to 256 KB. The server appends `ESC v` (transmit
status) to every job. The printer handles commands in order, so its one-byte
answer arrives only after it has taken the whole job, which makes the answer
the delivery receipt:

```json
{ "ok": true, "bytes": 351,
  "status": { "byte": 64, "ready": true, "message": "paper near end",
              "flags": { "paperOutOrCoverOpen": false, "headOverheated": false,
                         "cutterBlocked": false, "paperNearEnd": true, "noPaperInPresenter": false } } }
```

`ready` is false for no paper / cover open, an overheated head or a blocked
cutter; "paper near end" is only a warning. Jobs to one printer run one at a
time. When the printer does not answer within 20 s the request fails with
**503** and `delivered` tells the two cases apart:

- `delivered: false`: the printer held the line with XOFF (out of paper, cover
  open) and never took the data. The job is dropped, so it cannot print
  unnoticed later.
- `delivered: true`: the data left, but no answer came. The printer may print
  the job once it recovers.

An unknown id answers 404; an unplugged printer answers 503 with a reason.
`/ep2000-test.html` offers "Printer on this print server" when any are
configured, and runs the same tests through these endpoints.

## Running

```bash
npm install
node src/index.js
```

Configuration is in `appsettings.json`. The server listens on port `8001` by default and auto-detects connected fiscal printers on startup.

### Serial line speed

Serial (COM) ports are opened at `115200` unless told otherwise. Not every device
runs at that rate — a Datecs FP-800 over RS-232 is commonly `9600` — and a
mismatched speed is indistinguishable from "no printer found" (detection just
reports `Printers found: 0`). Set the service-wide default:

```json
"ErpNet.FP": { "BaudRate": 9600 }
```

or pin it per device in the printer URI, which also works for a mixed fleet:

```json
"Printers": { "fp800": { "Uri": "bg.dt.p.isl:///dev/ttyUSB0?baud=9600" } }
```

The URI form wins over `BaudRate`; `?baudrate=` is accepted as an alias. A
USB-to-RS232 adapter appears as `/dev/ttyUSB0` (FTDI chipsets are the safest
choice — the port must report a `vendorId`/`manufacturer` or auto-detection
skips it).

### Printer clocks (daily check)

Datecs P/C printers (FP-700, FP-800, FP-2000…) have no daylight-saving
handling: after every switch they print receipts an hour off until someone sets
them, and they drift by seconds a month. The server therefore compares each
printer's clock with its own once a day, and once five minutes after start-up,
and sets the printer to the system time when they differ by more than
`MaxDriftSeconds`:

```json
"ErpNet.FP": { "ClockSync": { "Enabled": true, "At": "06:30", "MaxDriftSeconds": 60, "MaxCorrectionMinutes": 75 } }
```

These are the defaults; leave the block out to keep them. Pick `At` before
opening time. Safeguards:

- Nothing is changed unless the system clock is NTP-synchronised
  (`timedatectl` says so). A Raspberry Pi has no real-time clock, and a fiscal
  clock set wrongly forward cannot be set back past the documents printed
  meanwhile.
- A difference above `MaxCorrectionMinutes` is only logged as an error: one of
  the two clocks is wrong and a person has to decide which.
- The device refuses a time earlier than its last document. That is logged as a
  warning and the next check tries again; before opening, the last document is
  the previous evening's, so a one-hour step back goes through.
- Commands go through the job queue, so a check never lands inside a receipt.

Every check logs one `ClockSync:` line per printer. To set a clock by hand:
`POST /printers/{id}/datetime` with `{}` (system time) or
`{"DeviceDateTime": "..."}`.

### On Raspberry Pi

```bash
# Add user to dialout group (once, requires re-login)
sudo usermod -aG dialout $USER

# Run
node src/index.js
```

For persistent operation, install as a systemd service:

```ini
[Unit]
Description=ErpNet.FP Fiscal Printer Service
After=network.target

[Service]
WorkingDirectory=/home/pi/ErpNet.FP.js
ExecStart=/usr/bin/node src/index.js
Restart=always
User=pi

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl enable --now erpnet-fp
```

## Testing without hardware — SIS device emulator

`tools/sis-emulator.js` is a dependency-free HTTP server that speaks the SIS
JSON-RPC protocol of the `bg.sis.json` driver. Point ErpNet.FP.js at it and the
whole chain — **Odoo → ErpNet.FP.js → driver → emulator** — runs end-to-end with
no fiscal hardware. SIS is used because it is plain JSON and is the only protocol
that also supports invoices / credit notes (feature #6).

1. **Start the emulator** (default port 8199):

   ```bash
   npm run emulator
   # or: PORT=9100 SIS_EMU_FD=DT970048 SIS_EMU_FM=50170034 npm run emulator
   ```

2. **Point ErpNet.FP.js at it** — add a printer to `appsettings.json` (the URI
   scheme is `bg.sis.json://<host>:<port>`):

   ```json
   "Printers": { "sis-emu": { "Uri": "bg.sis.json://localhost:8199" } }
   ```

   or, with the service running, use **Add printer…** on the admin page with the
   same URI. Then `npm start` — the printer appears as `DT970048` and the УНП
   state panel shows its counter.

3. **Point Odoo at ErpNet.FP.js** — on the POS config set *Fiscal Print Server*
   to the ErpNet.FP.js URL and *Fiscal Printer* to `DT970048`, click
   **Initialize / Recover УНП**, then sell. Receipts, storno, cash in/out,
   reports and invoices all flow to the emulator.

The emulator maintains a fiscal-receipt counter, a cash drawer and the last QR
code, and logs every request. A small control surface aids testing:

```text
GET  /__state                          → { receiptCounter, cashBalance, lastQr, fault }
POST /__fault  {"prn":"PAPER END"}      → make getStatus/printReceipt fault (blocks payment)
POST /__fault  {"clear":true}           → clear the fault
```

**Automated:** `npm test` includes `test/integration/sis-emulator.test.js`, which
drives the real `bg.sis.json` driver + HTTP transport against the emulator
(receipt, storno, cash, reports, invoice, credit note, fault injection).

## Testing without hardware — Eltrade device emulator

`tools/eltrade-emulator.js` speaks the Eltrade ISL protocol of the `bg.ed.isl`
driver over TCP, framing and all: it verifies checksums (NAK on a damaged
request), answers a repeated sequence number with its previous answer, sends
SYN before slow commands, and refuses what a device refuses with the status
bit set (E401 syntax, E404 not allowed now, E301 no paper, ...). It keeps an
open receipt, payments, the cash drawer, document numbers and the last
receipt for the duplicate, and prints each receipt to the console.

```bash
npm run emulator:eltrade
# or: PORT=8299 ELTRADE_EMU_SERIAL=ED999999 ELTRADE_EMU_FM=44999999 \
#     ELTRADE_EMU_CONTROL_PORT=8300 npm run emulator:eltrade
```

Printer URI: `bg.ed.isl://<host>:8299`. The УНП must carry the emulator's
serial (default `ED999999`, kept clear of real devices). With
`ELTRADE_EMU_CONTROL_PORT` set:

```text
GET  /__state                     → cash, counters, open receipt, last receipts, reports
POST /__fault  {"paper":true}     → also cover, clock, printer, paperLow; {"clear":true} clears
POST /__inject {"nak":1}          → also garble, drop, syn: link trouble for the next requests
```

**Automated:** `test/drivers/eltrade.test.js` checks the driver on the wire
against the emulator's device in memory; `test/integration/eltrade-emulator.test.js`
goes through the HTTP API, the job queue and TCP.

## License

Same as the original [ErpNet.FP](https://github.com/erpnet/ErpNet.FP) project.
