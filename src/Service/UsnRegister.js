import fs from 'fs';
import path from 'path';
import os from 'os';
import logger from '../logger.js';
import { writeFileDurable } from '../Helpers/durableWrite.js';

// УНП (Unique Sale Number) format per Наредба № Н-18/2006, Приложение №29 т.9:
//   <FU serial: 2 letters + 6 digits> - <operator code: 4 alnum> - <7-digit sequence>
// e.g. DT970048-0001-0000001
const SERIAL_REGEX = /^[A-Z]{2}[0-9]{6}$/;
const OPERATOR_REGEX = /^[A-Z0-9]{4}$/;
const MAX_SEQUENCE = 9999999;
// Invoice-number sequence: the print server allocates the raw sequence; Odoo
// prepends the POS-centre prefix and zero-pads to the legal 10-digit width and
// enforces the actual per-prefix ceiling. 10 digits is the absolute hard cap.
const MAX_INVOICE_SEQUENCE = 9999999999;
// Cash vouchers (ПКО = incoming, РКО = outgoing): one series per type per
// device, numbered <shop prefix><counter zero-padded to `width`>, digits only.
const VOUCHER_TYPES = {
  PKO: 'PKO', 'ПКО': 'PKO', IN: 'PKO',
  RKO: 'RKO', 'РКО': 'RKO', OUT: 'RKO',
};
const VOUCHER_LABELS = { PKO: 'ПКО', RKO: 'РКО' };
const VOUCHER_PREFIX_REGEX = /^[0-9]{0,6}$/;
const DEFAULT_VOUCHER_WIDTH = 6;
const MAX_VOUCHER_WIDTH = 10;
const STATE_VERSION = 2;

// How many recently-issued idempotency keys to remember per device (retry/reload
// guard; Odoo caches the УНП and syncs it, so old keys can be forgotten).
const MAX_ISSUED_PER_DEVICE = 5000;

// How many printed sales to remember for the one-УНП-one-receipt guard. The
// guard matters for a till that re-sends a sale minutes or hours later (after a
// reload, a power cut, a print-server restart); a thousand covers days of
// trading in the busiest shop while keeping this file - rewritten on every
// reservation - small.
const MAX_PRINTED = 1000;

function pad7(n) {
  return String(n).padStart(7, '0');
}

// Where the durable counter lives. Deliberately OUTSIDE the app/deploy dir so a
// git pull, container rebuild or `npm ci` cannot wipe it. Precedence:
// explicit config (UsnStatePath) > USN_STATE_PATH env > ~/.erpnet-fp/.
export function defaultStatePath() {
  if (process.env.USN_STATE_PATH) return process.env.USN_STATE_PATH;
  let home = null;
  try {
    home = os.homedir();
  } catch (_) {
    home = null;
  }
  const dir = home ? path.join(home, '.erpnet-fp') : path.join(process.cwd(), '.erpnet-fp');
  return path.join(dir, 'usn-state.json');
}

/**
 * Durable, per-device authority for УНП allocation.
 *
 * The print server is the natural single writer for a fiscal device's sale
 * sequence: exactly one device is bound per serial, so the counter never needs
 * cross-machine coordination.
 *
 * Safety model (fail-closed): a duplicate/reused УНП is a hard compliance
 * violation, so the register NEVER invents a starting number. A device may mint
 * only after it has been explicitly initialized — with 0 for a brand-new device,
 * or with the high-water mark recovered from Odoo after a state loss. If the
 * state file is missing (deleted/wiped) a device is simply "not initialized" and
 * minting is refused until reseeded; if the file is present but corrupt the
 * whole register refuses to start. Either way the counter is never silently
 * reset to 0. The counter is persisted write-through (atomic temp+rename, plus a
 * `.bak` snapshot) so an in-flight write can never lose or repeat a number.
 *
 * Allocation is idempotent by a client-supplied key (the Odoo order uid), so
 * retries and client reloads never burn or duplicate a number.
 */
export class UsnRegister {
  constructor(options = {}) {
    this._statePath = options.statePath || defaultStatePath();
    this._maxIssuedPerDevice = options.maxIssuedPerDevice || MAX_ISSUED_PER_DEVICE;
    this._maxPrinted = options.maxPrinted || MAX_PRINTED;
    this._state = this._load();
  }

  get statePath() {
    return this._statePath;
  }

  _load() {
    let raw;
    try {
      raw = fs.readFileSync(this._statePath, 'utf8');
    } catch (e) {
      if (e.code === 'ENOENT') {
        // No state file: either a brand-new install or the file was lost. We
        // cannot tell those apart from the filesystem alone, so we do NOT invent
        // a starting number — every device stays "not initialized" and minting
        // is refused (fail-closed) until initialized/reseeded explicitly.
        logger.warn(
          `УНП state file ${this._statePath} not found. Devices must be initialized ` +
          `(0 for new, or the high-water mark recovered from Odoo) before minting.`
        );
        return { version: STATE_VERSION, devices: {} };
      }
      // Present but unreadable (permissions, I/O error) — fail closed.
      throw new Error(
        `Refusing to start: УНП state file ${this._statePath} is unreadable (${e.message}). ` +
        `Restore it (a .bak sits next to it) or reseed from the УНП recorded in Odoo.`
      );
    }
    let json;
    try {
      json = JSON.parse(raw);
    } catch (e) {
      // Present but corrupt — fail closed rather than silently resetting to 0.
      throw new Error(
        `Refusing to start: УНП state file ${this._statePath} is corrupt (${e.message}). ` +
        `Restore it (a .bak sits next to it) or reseed from the УНП recorded in Odoo.`
      );
    }
    if (!json || typeof json !== 'object' || !json.devices || typeof json.devices !== 'object') {
      // Valid JSON but wrong shape — treat like corruption (do NOT reset).
      throw new Error(
        `Refusing to start: УНП state file ${this._statePath} has an unexpected shape. ` +
        `Restore it or reseed from the УНП recorded in Odoo.`
      );
    }
    if (json.vouchers != null && typeof json.vouchers !== 'object') {
      throw new Error(
        `Refusing to start: УНП state file ${this._statePath} has an unexpected voucher section. ` +
        `Restore it (a .bak sits next to it) or reseed the voucher numbers from Odoo.`
      );
    }
    if (json.printed != null && (typeof json.printed !== 'object'
        || !json.printed.byUsn || typeof json.printed.byUsn !== 'object' || !Array.isArray(json.printed.order))) {
      // A guard cache, not a counter: losing it cannot repeat a number, so a bad
      // section is dropped (loudly) instead of refusing to start the shop.
      logger.error(`УНП state file ${this._statePath}: unreadable printed-sales section dropped; ` +
        `the one-УНП-one-receipt guard starts empty.`);
      delete json.printed;
    }
    if (!json.version) json.version = STATE_VERSION;
    return json;
  }

  _persist() {
    const dir = path.dirname(this._statePath);
    fs.mkdirSync(dir, { recursive: true });
    // Keep a forensic snapshot of the prior good state before overwriting, so a
    // human can inspect/recover after damage. It is NOT auto-trusted: recovery
    // always goes through an explicit reseed (see initializeDevice).
    try {
      if (fs.existsSync(this._statePath)) {
        fs.copyFileSync(this._statePath, `${this._statePath}.bak`);
      }
    } catch (e) {
      logger.warn(`Could not write УНП state backup: ${e.message}`);
    }
    // Durable atomic write (temp + fsync + rename + dir fsync): an un-fsync'd
    // write can roll back on a power loss, and a later _load would resume from a
    // lower counter and re-issue already-printed numbers.
    writeFileDurable(this._statePath, JSON.stringify(this._state, null, 2), 'УНП state');
  }

  _existingDevice(serial) {
    const dev = this._state.devices[serial];
    if (!dev) return null;
    // Defensive: tolerate a hand-edited / older state shape.
    if (typeof dev.counter !== 'number') dev.counter = 0;
    if (!dev.issued || typeof dev.issued !== 'object') dev.issued = {};
    if (!Array.isArray(dev.order)) dev.order = Object.keys(dev.issued);
    return dev;
  }

  isDeviceInitialized(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    return !!this._state.devices[serial];
  }

  /**
   * Initialize or reseed a device's counter.
   *  - Fresh install: startSequence = 0.
   *  - Recovery after state loss: startSequence = high-water mark recovered
   *    from Odoo + a safety margin (to jump past any in-flight/offline/abandoned
   *    numbers; the resulting gap is legal under Н-18).
   *
   * Initializing a device that already has state requires `force`, so a counter
   * is never clobbered by accident. Lowering a counter is allowed only with
   * force and is logged loudly (it can repeat numbers).
   */
  initializeDevice(serialNumber, startSequence = 0, { force = false, allowDecrease = false } = {}) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    if (!SERIAL_REGEX.test(serial)) {
      throw new Error(`Invalid device serial "${serialNumber}" (expected 2 letters + 6 digits)`);
    }
    const start = Number(startSequence);
    if (!Number.isInteger(start) || start < 0 || start > MAX_SEQUENCE) {
      throw new Error(`Invalid startSequence ${startSequence} (expected integer 0..${MAX_SEQUENCE})`);
    }
    const existing = this._existingDevice(serial);
    if (existing && !force) {
      throw new Error(
        `Device ${serial} is already initialized (counter=${existing.counter}). ` +
        `Pass force=true to reseed (recovery).`
      );
    }
    // Forward-only by default: refuse to lower a counter (that repeats numbers)
    // unless the caller explicitly asserts allowDecrease.
    if (existing && start < existing.counter && !allowDecrease) {
      throw new Error(
        `Refusing to reseed device ${serial} to a LOWER counter (${existing.counter} -> ${start}); ` +
        `this would repeat already-issued numbers. Reseed forward (>= current), or pass ` +
        `allowDecrease=true only if you are certain.`
      );
    }
    if (existing && start < existing.counter) {
      logger.warn(
        `Reseeding device ${serial} to a LOWER counter (${existing.counter} -> ${start}); ` +
        `this can repeat previously issued numbers.`
      );
    }
    const prevCounter = existing ? existing.counter : null;
    const dev = existing || { counter: 0, issued: {}, order: [] };
    dev.counter = start;
    this._state.devices[serial] = dev;
    try {
      this._persist();
    } catch (e) {
      // Roll back so in-memory state matches disk; a retry re-attempts cleanly.
      if (existing) {
        existing.counter = prevCounter;
      } else {
        delete this._state.devices[serial];
      }
      throw e;
    }
    logger.info(
      `Initialized УНП device ${serial} at counter ${start}${force ? ' (force/reseed)' : ''}`
    );
    return { serialNumber: serial, counter: dev.counter };
  }

  /**
   * Reserve (or idempotently re-return) a УНП for a sale.
   *
   * Synchronous by design — there is no await between reading and writing the
   * counter, so Node's single thread guarantees two callers can never be handed
   * the same value, and the number is persisted before this returns.
   *
   * @returns {{ uniqueSaleNumber: string, sequenceNumber: number, reused: boolean }}
   */
  reserve({ serialNumber, operatorCode, idempotencyKey } = {}) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    if (!SERIAL_REGEX.test(serial)) {
      throw new Error(`Invalid device serial "${serialNumber}" for УНП (expected 2 letters + 6 digits)`);
    }
    const operator = String(operatorCode || '').trim().toUpperCase();
    if (!OPERATOR_REGEX.test(operator)) {
      throw new Error(`Invalid operator code "${operatorCode}" for УНП (expected 4 alphanumeric chars)`);
    }
    const key = String(idempotencyKey || '').trim();
    if (!key) {
      throw new Error('idempotencyKey is required for УНП reservation');
    }

    // FAIL-CLOSED: never invent a starting number. A missing device entry means
    // either a new device or a lost state file — in both cases refuse until an
    // explicit init/reseed supplies the correct starting sequence.
    const dev = this._existingDevice(serial);
    if (!dev) {
      throw new Error(
        `УНП is not initialized for device ${serial}. Initialize it (0 for a new device, ` +
        `or the high-water mark recovered from Odoo) before minting. This guard prevents ` +
        `duplicate УНП after a lost state file.`
      );
    }

    // Idempotent: same sale, same number. The operator is intentionally NOT part
    // of the key — a re-reservation returns the originally issued number even if
    // the operator later changes, preserving the 1:1 sale↔УНП.
    const existing = dev.issued[key];
    if (existing) {
      const seq = parseInt(existing.split('-').pop(), 10);
      return { uniqueSaleNumber: existing, sequenceNumber: seq, reused: true };
    }

    if (dev.counter >= MAX_SEQUENCE) {
      throw new Error(`УНП sequence exhausted for device ${serial} (reached ${MAX_SEQUENCE})`);
    }

    const seq = dev.counter + 1;
    const usn = `${serial}-${operator}-${pad7(seq)}`;

    // Commit in memory, then persist. If the durable write fails, roll the
    // mutation back so we never hand out (and then, on the idempotent retry,
    // re-hand-out) a number that was never written to disk.
    dev.counter = seq;
    dev.issued[key] = usn;
    dev.order.push(key);
    try {
      this._persist();
    } catch (e) {
      dev.counter = seq - 1;
      delete dev.issued[key];
      dev.order.pop();
      throw e;
    }
    // Memory-only bookkeeping; persisted on the next successful write.
    this._prune(dev);

    if (seq >= MAX_SEQUENCE * 0.99) {
      logger.warn(
        `УНП sequence for device ${serial} is near exhaustion (${seq}/${MAX_SEQUENCE}). ` +
        `Plan a device swap / sequence reset.`
      );
    }
    logger.info(`Reserved УНП ${usn} for device ${serial} (key=${key})`);
    return { uniqueSaleNumber: usn, sequenceNumber: seq, reused: false };
  }

  _prune(dev) {
    while (dev.order.length > this._maxIssuedPerDevice) {
      const oldest = dev.order.shift();
      delete dev.issued[oldest];
    }
  }

  /** Current sequence value for a device (0 if none/uninitialized). Read-only. */
  current(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const dev = this._state.devices[serial];
    return dev ? dev.counter : 0;
  }

  /** How many recently-issued idempotency keys are remembered for a device. */
  issuedCount(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const dev = this._state.devices[serial];
    return dev && Array.isArray(dev.order) ? dev.order.length : 0;
  }

  // ─── Invoice-number counter (parallel per-device series) ──────────────────
  //
  // A second gapless, durable, single-writer counter per device, allocated with
  // the same offline safety as the УНП. It holds only the RAW sequence integer;
  // Odoo owns the format (POS-centre prefix + 10-digit zero-pad), records each
  // number as the invoice's account.move.name, and reseeds this counter from the
  // recorded MAX on recovery. Kept as a `dev.invoice` sub-state so the УНП paths
  // above are untouched. Invoice numbering must be initialized separately, on a
  // device that already has УНП state.

  isInvoiceInitialized(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const dev = this._state.devices[serial];
    return !!(dev && dev.invoice);
  }

  /** Initialize/reseed the invoice-number counter. Forward-only unless allowDecrease. */
  initializeInvoiceDevice(serialNumber, startSequence = 0, { force = false, allowDecrease = false } = {}) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    if (!SERIAL_REGEX.test(serial)) {
      throw new Error(`Invalid device serial "${serialNumber}" (expected 2 letters + 6 digits)`);
    }
    const start = Number(startSequence);
    if (!Number.isInteger(start) || start < 0 || start > MAX_INVOICE_SEQUENCE) {
      throw new Error(`Invalid startSequence ${startSequence} (expected integer 0..${MAX_INVOICE_SEQUENCE})`);
    }
    const dev = this._existingDevice(serial);
    if (!dev) {
      throw new Error(
        `Device ${serial} has no УНП state; initialize the device (УНП) before invoice numbering.`
      );
    }
    const existing = dev.invoice;
    if (existing && !force) {
      throw new Error(
        `Invoice numbering is already initialized for device ${serial} (counter=${existing.counter}). ` +
        `Pass force=true to reseed (recovery).`
      );
    }
    if (existing && start < existing.counter && !allowDecrease) {
      throw new Error(
        `Refusing to reseed device ${serial} invoice counter to a LOWER value (${existing.counter} -> ${start}); ` +
        `this would repeat already-issued invoice numbers. Reseed forward, or pass allowDecrease=true if certain.`
      );
    }
    const prevCounter = existing ? existing.counter : null;
    const inv = existing || { counter: 0, issued: {}, order: [] };
    inv.counter = start;
    dev.invoice = inv;
    try {
      this._persist();
    } catch (e) {
      if (existing) existing.counter = prevCounter;
      else delete dev.invoice;
      throw e;
    }
    logger.info(`Initialized invoice numbering for device ${serial} at counter ${start}${force ? ' (force/reseed)' : ''}`);
    return { serialNumber: serial, counter: inv.counter };
  }

  /**
   * Reserve (or idempotently re-return) the next raw invoice sequence for a sale.
   * Fail-closed and durable just like reserve(): a missing device / uninitialized
   * invoice counter refuses rather than inventing a starting number.
   * @returns {{ invoiceNumber: number, sequenceNumber: number, reused: boolean }}
   */
  reserveInvoiceNumber({ serialNumber, idempotencyKey } = {}) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    if (!SERIAL_REGEX.test(serial)) {
      throw new Error(`Invalid device serial "${serialNumber}" for invoice number (expected 2 letters + 6 digits)`);
    }
    const key = String(idempotencyKey || '').trim();
    if (!key) {
      throw new Error('idempotencyKey is required for invoice number reservation');
    }
    const dev = this._existingDevice(serial);
    if (!dev || !dev.invoice) {
      throw new Error(
        `Invoice numbering is not initialized for device ${serial}. Initialize it (0 for a new device, ` +
        `or the high-water mark recovered from Odoo) before minting. This guard prevents duplicate ` +
        `invoice numbers after a lost state file.`
      );
    }
    const inv = dev.invoice;
    if (!inv.issued || typeof inv.issued !== 'object') inv.issued = {};
    if (!Array.isArray(inv.order)) inv.order = Object.keys(inv.issued);

    const existing = inv.issued[key];
    if (existing != null) {
      return { invoiceNumber: existing, sequenceNumber: existing, reused: true };
    }
    if (inv.counter >= MAX_INVOICE_SEQUENCE) {
      throw new Error(`Invoice sequence exhausted for device ${serial} (reached ${MAX_INVOICE_SEQUENCE})`);
    }
    const seq = inv.counter + 1;
    inv.counter = seq;
    inv.issued[key] = seq;
    inv.order.push(key);
    try {
      this._persist();
    } catch (e) {
      inv.counter = seq - 1;
      delete inv.issued[key];
      inv.order.pop();
      throw e;
    }
    while (inv.order.length > this._maxIssuedPerDevice) {
      const oldest = inv.order.shift();
      delete inv.issued[oldest];
    }
    logger.info(`Reserved invoice sequence ${seq} for device ${serial} (key=${key})`);
    return { invoiceNumber: seq, sequenceNumber: seq, reused: false };
  }

  /** Current invoice sequence value for a device (0 if none/uninitialized). */
  currentInvoice(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const dev = this._state.devices[serial];
    return dev && dev.invoice ? dev.invoice.counter : 0;
  }

  /** How many recently-issued invoice keys are remembered for a device. */
  invoiceIssuedCount(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const dev = this._state.devices[serial];
    return dev && dev.invoice && Array.isArray(dev.invoice.order) ? dev.invoice.order.length : 0;
  }

  // ─── Cash-voucher numbers (ПКО / РКО) ─────────────────────────────────────
  //
  // Each shop numbers its incoming (ПКО) and outgoing (РКО) cash vouchers in
  // two gapless series. The fiscal device is the shop's single writer, and it is
  // there when the internet is not, so the series lives here like the УНП does,
  // with the same fail-closed and durability rules.
  //
  // Kept in a top-level `vouchers` map, NOT under `devices`: an entry in
  // `devices` means "УНП initialized", and a voucher seed must never make a
  // device look ready to mint УНП from 0. Older versions of this server keep the
  // map untouched (they rewrite the whole state object), so a rollback does not
  // lose it.

  /** 'PKO' | 'RKO' for any accepted spelling, or throws. */
  static voucherType(type) {
    const t = VOUCHER_TYPES[String(type || '').trim().toUpperCase()];
    if (!t) {
      throw new Error(`Invalid voucher type "${type}" (expected ПКО/PKO or РКО/RKO)`);
    }
    return t;
  }

  _voucherSerial(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    if (!SERIAL_REGEX.test(serial)) {
      throw new Error(`Invalid device serial "${serialNumber}" for voucher numbers (expected 2 letters + 6 digits)`);
    }
    return serial;
  }

  _voucherSeries(serial, type) {
    const all = this._state.vouchers;
    const series = all && all[serial] && all[serial][type];
    if (!series) return null;
    // Defensive: tolerate a hand-edited state.
    if (!series.issued || typeof series.issued !== 'object') series.issued = {};
    if (!Array.isArray(series.order)) series.order = Object.keys(series.issued);
    return series;
  }

  static formatVoucherNumber(series, seq) {
    return `${series.prefix}${String(seq).padStart(series.width, '0')}`;
  }

  isVoucherInitialized(serialNumber, type) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    return !!this._voucherSeries(serial, UsnRegister.voucherType(type));
  }

  /**
   * Initialize or reseed one voucher series.
   *
   * `startSequence` is the LAST number already used (0 for a new book), so the
   * next reservation gets startSequence + 1. Reseeding needs `force`, and is
   * forward-only unless `allowDecrease` — also when the prefix changes, because
   * the register cannot know whether the old prefix's numbers were ever used.
   */
  initializeVoucherSeries(serialNumber, type, startSequence = 0,
    { prefix = '', width = DEFAULT_VOUCHER_WIDTH, force = false, allowDecrease = false } = {}) {
    const serial = this._voucherSerial(serialNumber);
    const t = UsnRegister.voucherType(type);
    const pre = String(prefix ?? '').trim();
    if (!VOUCHER_PREFIX_REGEX.test(pre)) {
      throw new Error(`Invalid voucher prefix "${prefix}" (expected up to 6 digits)`);
    }
    const w = Number(width ?? DEFAULT_VOUCHER_WIDTH);
    if (!Number.isInteger(w) || w < 1 || w > MAX_VOUCHER_WIDTH) {
      throw new Error(`Invalid voucher width ${width} (expected integer 1..${MAX_VOUCHER_WIDTH})`);
    }
    const max = 10 ** w - 1;
    const start = Number(startSequence);
    if (!Number.isInteger(start) || start < 0 || start > max) {
      throw new Error(
        `Invalid startSequence ${startSequence} for a ${w}-digit voucher counter (expected integer 0..${max}; ` +
        `pass the counter part only, without the prefix)`
      );
    }
    const existing = this._voucherSeries(serial, t);
    const label = VOUCHER_LABELS[t];
    if (existing && !force) {
      throw new Error(
        `${label} numbering is already initialized for device ${serial} ` +
        `(last ${UsnRegister.formatVoucherNumber(existing, existing.counter)}). Pass force=true to reseed (recovery).`
      );
    }
    if (existing && start < existing.counter && !allowDecrease) {
      throw new Error(
        `Refusing to reseed device ${serial} ${label} counter to a LOWER value (${existing.counter} -> ${start}); ` +
        `this would repeat voucher numbers already handed out. Reseed forward, or pass allowDecrease=true if certain.`
      );
    }
    const previous = existing ? { ...existing } : null;
    if (!this._state.vouchers || typeof this._state.vouchers !== 'object') this._state.vouchers = {};
    const perDevice = this._state.vouchers[serial] || (this._state.vouchers[serial] = {});
    const series = existing || { prefix: pre, width: w, counter: 0, issued: {}, order: [] };
    Object.assign(series, { prefix: pre, width: w, counter: start });
    perDevice[t] = series;
    try {
      this._persist();
    } catch (e) {
      if (previous) Object.assign(series, previous);
      else delete perDevice[t];
      if (Object.keys(perDevice).length === 0) delete this._state.vouchers[serial];
      throw e;
    }
    if (previous && (previous.prefix !== pre || previous.width !== w || start < previous.counter)) {
      logger.warn(
        `Reseeded device ${serial} ${label} series from ${UsnRegister.formatVoucherNumber(previous, previous.counter)} ` +
        `to ${UsnRegister.formatVoucherNumber(series, start)}`
      );
    }
    logger.info(
      `Initialized ${label} numbering for device ${serial}: last used ` +
      `${UsnRegister.formatVoucherNumber(series, start)}${force ? ' (force/reseed)' : ''}`
    );
    return { serialNumber: serial, type: t, prefix: pre, width: w, counter: start };
  }

  /**
   * Reserve (or idempotently re-return) the next voucher number of a type.
   *
   * Use the cash move's own id as the key and reserve BEFORE the device moves
   * any cash: a retry, a reload or a resend after a power cut then gets the same
   * number back instead of burning a new one.
   *
   * @returns {{ voucherNumber: string, sequenceNumber: number, type: string, prefix: string, reused: boolean }}
   */
  reserveVoucherNumber({ serialNumber, type, idempotencyKey } = {}) {
    const serial = this._voucherSerial(serialNumber);
    const t = UsnRegister.voucherType(type);
    const key = String(idempotencyKey || '').trim();
    if (!key) {
      throw new Error('idempotencyKey is required for voucher number reservation');
    }
    const label = VOUCHER_LABELS[t];
    const series = this._voucherSeries(serial, t);
    if (!series) {
      throw new Error(
        `${label} numbering is not initialized for device ${serial}. Initialize it with the shop prefix ` +
        `and the last number used (0 for a new book) before reserving. This guard prevents duplicate ` +
        `voucher numbers after a lost state file.`
      );
    }

    const result = (seq, reused) => ({
      voucherNumber: UsnRegister.formatVoucherNumber(series, seq),
      sequenceNumber: seq,
      type: t,
      prefix: series.prefix,
      reused,
    });
    const existing = series.issued[key];
    if (existing != null) {
      return result(existing, true);
    }
    // One cash move is one voucher: the same key under the other type is a
    // caller bug (a deposit replayed as a withdrawal), never a new number.
    const otherType = t === 'PKO' ? 'RKO' : 'PKO';
    const other = this._voucherSeries(serial, otherType);
    if (other && other.issued[key] != null) {
      throw new Error(
        `Key ${key} already has ${VOUCHER_LABELS[otherType]} ` +
        `${UsnRegister.formatVoucherNumber(other, other.issued[key])}; one cash move cannot have both a ПКО and a РКО`
      );
    }
    const max = 10 ** series.width - 1;
    if (series.counter >= max) {
      throw new Error(
        `${label} numbering exhausted for device ${serial} (reached ${UsnRegister.formatVoucherNumber(series, max)}); ` +
        `reseed with a new prefix or a wider counter`
      );
    }
    const seq = series.counter + 1;
    series.counter = seq;
    series.issued[key] = seq;
    series.order.push(key);
    try {
      this._persist();
    } catch (e) {
      series.counter = seq - 1;
      delete series.issued[key];
      series.order.pop();
      throw e;
    }
    this._prune(series);
    logger.info(`Reserved ${label} ${UsnRegister.formatVoucherNumber(series, seq)} for device ${serial} (key=${key})`);
    return result(seq, false);
  }

  /** Read-only view of both voucher series of a device (monitoring). */
  voucherInfo(serialNumber) {
    const serial = String(serialNumber || '').trim().toUpperCase();
    const view = (t) => {
      const series = this._voucherSeries(serial, t);
      if (!series) return { initialized: false };
      return {
        initialized: true,
        prefix: series.prefix,
        width: series.width,
        counter: series.counter,
        lastNumber: series.counter > 0 ? UsnRegister.formatVoucherNumber(series, series.counter) : null,
        issuedKeys: series.order.length,
      };
    };
    return { PKO: view('PKO'), RKO: view('RKO') };
  }

  // ─── Printed sales: one УНП, one receipt ───────────────────────────────────
  //
  // 7g.wine, Мечка, 18.12.2026: a till order printed at 17:19 (receipt 0015619,
  // УНП DT408090-0020-0001035). The Pi lost power at about 17:25, the till still
  // had the order open, it was changed into a different sale, and at 17:30 it
  // was sent again with the same УНП. Nothing here remembered that this УНП was
  // already on paper, so the device printed a second receipt (0015620) under it.
  // Odoo kept the first sale and ignored the second; the shop's cash and the
  // fiscal device disagreed by the second receipt's 42.00.
  //
  // The register now records each sale's УНП once its receipt has printed, so
  // the queue can refuse to print another sale under it (see ServiceController).
  // A storno carries the ORIGINAL sale's УНП (Наредба Н-18, Прил.29 т.10) and is
  // never recorded or refused here.

  /** The printed-sale record for a УНП, or null. */
  printedSale(uniqueSaleNumber) {
    const usn = String(uniqueSaleNumber || '').trim().toUpperCase();
    const printed = this._state.printed;
    if (!usn || !printed) return null;
    return printed.byUsn[usn] || null;
  }

  /**
   * Record that a sale with this УНП is on paper.
   *
   * The receipt has already printed when this runs, so a failed write must not
   * turn into a failed sale: the caller logs it and carries on. The first
   * record for a УНП wins - a second print under it is the very thing the guard
   * exists to stop, and overwriting would hide the original.
   */
  recordPrintedSale(uniqueSaleNumber, record) {
    const usn = String(uniqueSaleNumber || '').trim().toUpperCase();
    if (!usn) return null;
    if (!this._state.printed) this._state.printed = { byUsn: {}, order: [] };
    const printed = this._state.printed;
    if (printed.byUsn[usn]) {
      logger.warn(`УНП ${usn} printed again (task ${record && record.taskId}); keeping the first record ` +
        `(receipt ${printed.byUsn[usn].receiptNumber})`);
      return printed.byUsn[usn];
    }
    printed.byUsn[usn] = { ...record };
    printed.order.push(usn);
    // Pruned before the write so the file never holds more than the cap.
    const dropped = [];
    while (printed.order.length > this._maxPrinted) {
      const old = printed.order.shift();
      dropped.push([old, printed.byUsn[old]]);
      delete printed.byUsn[old];
    }
    try {
      this._persist();
    } catch (e) {
      delete printed.byUsn[usn];
      printed.order.pop();
      for (const [old, rec] of dropped.reverse()) {
        printed.order.unshift(old);
        printed.byUsn[old] = rec;
      }
      throw e;
    }
    return printed.byUsn[usn];
  }
}
