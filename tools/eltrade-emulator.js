/**
 * Eltrade fiscal-device emulator (ISL over TCP).
 *
 * Speaks the Eltrade ISL protocol that the `bg.ed.isl` driver
 * (BgEltradeIslFiscalPrinter) talks, over a plain TCP socket. Point
 * ErpNet.FP.js at it with the printer URI `bg.ed.isl://<host>:<port>` and the
 * whole stack — Odoo → ErpNet.FP.js → driver → this emulator — runs with no
 * hardware.
 *
 * It keeps device state (open receipt, payments, cash register, document and
 * receipt counters, last receipt for the duplicate, clock) and REFUSES what a
 * device refuses, the way a device does: a normal answer with the matching
 * status bit set (E401 syntax, E402 unknown command, E404 not allowed now,
 * E301 no paper, ...). The link layer is real too: checksums are verified (a
 * damaged request gets NAK), a repeated sequence number gets the previous
 * answer without running the command again, and slow commands can be made to
 * send SYN first. Faults and link trouble can be injected for tests.
 *
 * Run standalone:   node tools/eltrade-emulator.js       (PORT env, default 8299)
 *   ELTRADE_EMU_SERIAL   device serial, ED + 6 digits   (default ED999999)
 *   ELTRADE_EMU_FM       fiscal memory number, 8 digits (default 44999999)
 *   ELTRADE_EMU_CASH     cash in the drawer at start    (default 0)
 *   ELTRADE_EMU_SYN_MS   SYN time for close/reports     (default 300)
 *   ELTRADE_EMU_CONTROL_PORT  HTTP control: GET /__state, POST /__fault, POST /__inject
 * Import in a test:  import { createEltradeEmulator, EltradeDevice } from './tools/eltrade-emulator.js'
 */

import net from 'net';
import http from 'http';
import iconv from 'iconv-lite';
import { fileURLToPath } from 'url';

const PREAMBLE = 0x01;
const TERMINATOR = 0x03;
const SEPARATOR = 0x04;
const POSTAMBLE = 0x05;
const NAK = 0x15;
const SYN = 0x16;

const UNP_RE = /^([A-Z]{2}\d{6})-[A-Z0-9]{4}-\d{7}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/;
const TAX_LETTERS = 'АБВГДЕЖЗ';
const PAYMENT_CODES = 'PNCDIJKLMQR';
const PAYMENT_NAMES = {
  P: 'В БРОЙ', N: 'ЧЕК', C: 'КУПОНИ', D: 'ВЪНШНИ КУПОНИ', I: 'АМБАЛАЖ', J: 'ВЪТРЕШНО',
  K: 'ПОВРЕДИ', L: 'КАРТА', M: 'БАНКА', Q: 'НЗОК', R: 'РЕЗЕРВ',
};

// Status bits (byte, bit) — the Eltrade table.
const BIT = {
  syntax: [0, 0], invalidCommand: [0, 1], clock: [0, 2], noDisplay: [0, 3], printer: [0, 4],
  overflow: [1, 0], mode: [1, 1], cover: [1, 5],
  paper: [2, 0], paperLow: [2, 1], fiscalOpen: [2, 3], nonFiscalOpen: [2, 5],
  eik: [4, 1], fmSet: [4, 2], fmLow: [4, 3],
  fmFormatted: [5, 1], fiscalMode: [5, 3], taxRates: [5, 4],
};

const p2 = (n) => String(n).padStart(2, '0');
const round2 = (n) => Math.round(n * 100) / 100;
const cents = (n) => Math.round(n * 100);
/** Signed amount in stotinki, sign + 8 digits ("+00000300" = 3.00). */
const signed = (n) => `${n < 0 ? '-' : '+'}${String(Math.abs(cents(n))).padStart(8, '0')}`;
const money = (n) => n.toFixed(2);

function bcc(sum) {
  return [(sum >> 12) & 0x0f, (sum >> 8) & 0x0f, (sum >> 4) & 0x0f, sum & 0x0f].map((x) => x + 0x30);
}

class Refusal extends Error {
  constructor(flag, why) {
    super(why);
    this.flag = flag;
  }
}
const refuse = (flag, why) => { throw new Refusal(flag, why); };

/**
 * The device: protocol state and command handling, with no I/O. receive()
 * takes request bytes and returns the chunks the device sends back, each one
 * a Buffer of SYN/NAK bytes or a whole answer frame.
 */
export class EltradeDevice {
  constructor(options = {}) {
    this.serial = options.serial || 'ED999999';
    this.fm = options.fm || '44999999';
    this.model = options.model || 'ELTRADE A3';
    this.taxNumber = options.taxNumber || '204999888';
    // Seven fields, as ErpNet.FP expects and the devices at the shops answer;
    // set infoFields: 6 for the layout in the protocol document.
    this.infoFields = options.infoFields === 6 ? 6 : 7;
    this.strictUnp = options.strictUnp !== false;
    this.synChunks = options.synChunks != null ? options.synChunks : 0; // SYNs before a slow answer
    this.log = options.log || (() => {});

    this.cash = options.startCash || 0;
    this.servIn = 0;
    this.servOut = 0;
    this.docNumber = options.startDocNumber || 0;     // every printed document (0x71)
    this.allReceipts = 0;                              // since the last Z report
    this.fiscReceipts = 0;
    this.zNumber = options.startZNumber || 0;
    this.dayTotal = 0;
    this.clockOffsetMs = 0;
    this.lastFmRecord = null;                          // time of the last Z report
    this.receipt = null;                               // the open fiscal receipt
    this.lastReceipt = null;                           // last closed fiscal receipt
    this.receipts = [];                                // closed receipts, newest last (max 200)
    this.reports = [];
    this.commands = [];                                // { cmd, data, refused } (max 500)
    this.fault = null;                                 // { paper|cover|clock|printer|paperLow: true }
    this.inject = { nak: 0, garble: 0, drop: 0, syn: 0 };

    this._lastSeq = null;
    this._lastAnswer = null;
    this._rx = Buffer.alloc(0);
  }

  now() {
    return new Date(Date.now() + this.clockOffsetMs);
  }

  // ─── Link layer ─────────────────────────────────────────────────────────

  receive(bytes) {
    this._rx = Buffer.concat([this._rx, bytes]);
    const out = [];
    for (;;) {
      const start = this._rx.indexOf(PREAMBLE);
      if (start < 0) { this._rx = Buffer.alloc(0); break; }
      const end = this._rx.indexOf(TERMINATOR, start + 1);
      if (end < 0) { this._rx = this._rx.subarray(start); break; }
      const frame = this._rx.subarray(start, end + 1);
      this._rx = this._rx.subarray(end + 1);
      out.push(...this._onFrame(frame));
    }
    return out;
  }

  _onFrame(frame) {
    // 01 LEN SEQ CMD DATA 05 BCC[4] 03
    const post = frame.length - 6;
    if (post < 4 || frame[post] !== POSTAMBLE || frame[1] !== 0x20 + 4 + (post - 4)) {
      return [Buffer.from([NAK])];
    }
    let sum = 0;
    for (let i = 1; i <= post; i++) sum += frame[i];
    const expected = bcc(sum);
    for (let i = 0; i < 4; i++) {
      if (frame[post + 1 + i] !== expected[i]) return [Buffer.from([NAK])];
    }
    if (this.inject.nak > 0) {
      this.inject.nak--;
      return [Buffer.from([NAK])];
    }
    const seq = frame[2];
    const cmd = frame[3];
    if (seq === this._lastSeq && this._lastAnswer) {
      return [this._lastAnswer]; // same sequence number: repeat, do not run again
    }
    const data = iconv.decode(Buffer.from(frame.subarray(4, post)), 'cp1251');
    const { text, flags, slow } = this._execute(cmd, data);
    const answer = this._buildAnswer(seq, cmd, text, flags);
    this._lastSeq = seq;
    this._lastAnswer = answer;

    const chunks = [];
    const syns = this.inject.syn > 0 ? this.inject.syn : (slow ? this.synChunks : 0);
    if (this.inject.syn > 0) this.inject.syn = 0;
    for (let i = 0; i < syns; i++) chunks.push(Buffer.from([SYN]));
    if (this.inject.drop > 0) {
      this.inject.drop--;
      return chunks;
    }
    if (this.inject.garble > 0) {
      this.inject.garble--;
      const bad = Buffer.from(answer);
      bad[bad.length - 2] ^= 0x01; // last checksum digit
      chunks.push(bad);
      return chunks;
    }
    chunks.push(answer);
    return chunks;
  }

  _statusBytes(flags) {
    const s = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80];
    const set = (name) => { const [b, bit] = BIT[name]; s[b] |= (1 << bit); };
    for (const f of ['noDisplay', 'eik', 'fmSet', 'fmFormatted', 'fiscalMode', 'taxRates']) set(f);
    if (this.receipt) set('fiscalOpen');
    if (this.fault) {
      for (const name of ['paper', 'cover', 'clock', 'printer', 'paperLow', 'fmLow']) {
        if (this.fault[name]) set(name);
      }
    }
    for (const f of flags) set(f);
    return s;
  }

  _buildAnswer(seq, cmd, text, flags) {
    const data = iconv.encode(text || '', 'cp1251');
    const body = [0x20 + 11 + data.length, seq, cmd, ...data, SEPARATOR, ...this._statusBytes(flags), POSTAMBLE];
    let sum = 0;
    for (const b of body) sum += b;
    return Buffer.from([PREAMBLE, ...body, ...bcc(sum), TERMINATOR]);
  }

  // ─── Commands ───────────────────────────────────────────────────────────

  _execute(cmd, data) {
    const name = `0x${cmd.toString(16)}`;
    try {
      const { text = '', slow = false } = this._command(cmd, data) || {};
      this._remember({ cmd: name, data, refused: null });
      return { text, flags: [], slow };
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      this._remember({ cmd: name, data, refused: e.flag });
      this.log(`${name} ${JSON.stringify(data)} REFUSED (${e.flag}): ${e.message}`);
      return { text: '', flags: [e.flag], slow: false };
    }
  }

  _remember(entry) {
    this.commands.push(entry);
    if (this.commands.length > 500) this.commands.shift();
  }

  /** Faults that stop the printing mechanism refuse anything that prints. */
  _assertCanPrint() {
    if (this.fault && this.fault.paper) refuse('paper', 'no paper');
    if (this.fault && this.fault.cover) refuse('cover', 'cover open');
    if (this.fault && this.fault.printer) refuse('printer', 'printing mechanism failure');
  }

  _assertClock() {
    if (this.fault && this.fault.clock) refuse('clock', 'the clock needs setting');
  }

  _command(cmd, data) {
    switch (cmd) {
      case 0x5A: return this._deviceInfo(data);
      case 0x63: return { text: `${this.taxNumber},ЕИК` };
      case 0x3E: return { text: this._formatClock(this.now()) };
      case 0x3D: return this._setClock(data);
      case 0x4A: return { text: '' };
      case 0x90: return this._open(data);
      case 0x31: return this._sale(data);
      case 0x33: return this._subtotal(data);
      case 0x35: return this._total(data);
      case 0x36: return this._comment(data);
      case 0x38: return this._close();
      case 0x3C: return this._abort();
      case 0x4C: return this._receiptStatus(data);
      case 0x46: return this._moneyTransfer(data);
      case 0x45: return this._dailyReport(data);
      case 0x4F:
      case 0x5E: return this._periodReport(cmd, data);
      case 0x6D: return this._duplicate(data);
      case 0x71: return { text: String(this.docNumber).padStart(7, '0') };
      default: return refuse('invalidCommand', `unknown command 0x${cmd.toString(16)}`);
    }
  }

  _deviceInfo(data) {
    if (data !== '' && data !== '1') refuse('syntax', '0x5A takes "1" or nothing');
    const fields = this.infoFields === 7
      ? [this.model, '1.00BG', '04Feb19 1200', 'A1B2', '0000', this.serial, this.fm]
      : [this.model, '1.00BG 04Feb19 1200', 'A1B2', '0000', this.serial, this.fm];
    return { text: fields.join(',') };
  }

  _formatClock(d) {
    return `${p2(d.getDate())}-${p2(d.getMonth() + 1)}-${p2(d.getFullYear() % 100)} `
      + `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}`;
  }

  _setClock(data) {
    const m = data.match(/^(\d{2})-(\d{2})-(\d{2}) (\d{2}):(\d{2})(?::(\d{2}))?$/);
    if (!m) refuse('syntax', 'clock is DD-MM-YY HH:MM[:SS]');
    if (this.receipt) refuse('mode', 'a receipt is open');
    const target = new Date(2000 + Number(m[3]), Number(m[2]) - 1, Number(m[1]),
      Number(m[4]), Number(m[5]), Number(m[6] || 0));
    if (Number.isNaN(target.getTime())) refuse('syntax', 'not a date');
    if (this.lastFmRecord && target < this.lastFmRecord) {
      refuse('mode', 'earlier than the last fiscal memory record');
    }
    this.clockOffsetMs = target.getTime() - Date.now();
    if (this.fault && this.fault.clock) delete this.fault.clock;
    return {};
  }

  _open(data) {
    this._assertClock();
    this._assertCanPrint();
    if (this.receipt) refuse('mode', 'a receipt is already open');
    const f = data.split(',');
    const [operator, unp, type] = f;
    if (!operator) refuse('syntax', 'operator name missing');
    const m = (unp || '').match(UNP_RE);
    if (!m) refuse('syntax', `bad УНП "${unp || ''}"`);
    if (this.strictUnp && m[1] !== this.serial) refuse('syntax', `УНП ${unp} is not this device's (${this.serial})`);
    const receipt = {
      kind: 'sale', operator, unp, items: [], comments: [], payments: [],
      subtotal: 0, paid: 0, paying: false, settled: false, storno: null, openedAt: this.now(),
    };
    if (type === undefined) {
      if (f.length !== 2) refuse('syntax', 'unexpected fields');
    } else if (type === 'I') {
      if (f.length !== 3) refuse('syntax', 'unexpected fields');
      receipt.kind = 'invoice';
    } else if (type === 'S') {
      const [, , , fmin, reason, num, time, inv] = f;
      if (!/^\d{8}$/.test(fmin || '')) refuse('syntax', `storno FM "${fmin || ''}" is not 8 digits`);
      if (!['O', 'R', 'T'].includes(reason)) refuse('syntax', `storno reason "${reason || ''}" is not O, R or T`);
      if (!/^\d{1,7}$/.test(num || '')) refuse('syntax', `storno receipt number "${num || ''}"`);
      if (time !== undefined && !ISO_RE.test(time)) refuse('syntax', `storno time "${time}" is not YYYY-MM-DDThh:mm:ss`);
      if (f.length > 8) refuse('syntax', 'unexpected fields');
      receipt.kind = 'storno';
      receipt.storno = { fm: fmin, reason, number: num, time: time || null, invoice: inv || null };
    } else {
      refuse('syntax', `unknown receipt type "${type}"`);
    }
    this.receipt = receipt;
    this.log(`open ${receipt.kind} ${unp} by "${operator}"`);
    return { text: `${String(this.allReceipts + 1).padStart(4, '0')},${String(this.fiscReceipts + 1).padStart(4, '0')}` };
  }

  _requireOpen() {
    if (!this.receipt) refuse('mode', 'no receipt is open');
  }

  _parseModifier(rest, base) {
    if (!rest) return 0;
    const m = rest.match(/^([,;])([+-]?\d{1,8}(?:\.\d{1,2})?)$/);
    if (!m) refuse('syntax', `bad discount/surcharge "${rest}"`);
    const v = Number(m[2]);
    if (m[1] === ',') {
      if (Math.abs(v) > 99) refuse('syntax', 'percentage beyond ±99.00');
      return round2(base * v / 100);
    }
    if (v < 0 && -v > base) refuse('syntax', 'discount larger than the sale');
    return round2(v);
  }

  _sale(data) {
    this._requireOpen();
    this._assertCanPrint();
    if (this.receipt.paying) refuse('mode', 'payment has started');
    const tab = data.indexOf('\t');
    if (tab < 0) refuse('syntax', 'no Tab before the tax letter');
    const textPart = data.slice(0, tab);
    for (const line of textPart.split('\n')) {
      if (line.length > 30) refuse('syntax', `item text longer than 30: "${line}"`);
    }
    let rest = data.slice(tab + 1);
    let tax;
    let dept = null;
    const deptMatch = rest.match(/^(\d{1,3})\t/);
    if (deptMatch) {
      dept = Number(deptMatch[1]);
      if (dept < 1 || dept > 100) refuse('syntax', 'department is 1..100');
      tax = 'А';
      rest = rest.slice(deptMatch[0].length);
    } else {
      tax = rest.charAt(0);
      if (!TAX_LETTERS.includes(tax)) refuse('syntax', `tax group "${tax}" is not А..З`);
      rest = rest.slice(1);
    }
    const m = rest.match(/^(-?\d{1,8}(?:\.\d{1,2})?)(?:\*(\d{1,8}(?:\.\d{1,3})?))?(.*)$/);
    if (!m) refuse('syntax', `bad price/quantity "${rest}"`);
    const price = Number(m[1]);
    const qty = m[2] !== undefined ? Number(m[2]) : 1;
    if (m[2] !== undefined && m[2].replace('.', '').replace(/^0+/, '').length > 8) refuse('syntax', 'quantity too long');
    const base = round2(price * qty);
    const modifier = this._parseModifier(m[3], base);
    const amount = round2(base + modifier);
    if (Math.abs(this.receipt.subtotal + amount) >= 1e8) refuse('overflow', 'sum overflow');
    this.receipt.items.push({ text: textPart, tax, dept, price, qty, modifier, amount });
    this.receipt.subtotal = round2(this.receipt.subtotal + amount);
    return {};
  }

  _subtotal(data) {
    this._requireOpen();
    if (this.receipt.paying) refuse('mode', 'payment has started');
    const m = data.match(/^([01])([01])(.*)$/);
    if (!m) refuse('syntax', 'subtotal is <Print><Display>[,Perc|;Abs]');
    const modifier = this._parseModifier(m[3], this.receipt.subtotal);
    if (modifier !== 0) {
      if (this.receipt.subtotal + modifier < 0) refuse('syntax', 'discount larger than the subtotal');
      this.receipt.items.push({ text: modifier < 0 ? 'ОТСТЪПКА' : 'НАДБАВКА', subtotalModifier: true, amount: modifier });
      this.receipt.subtotal = round2(this.receipt.subtotal + modifier);
    }
    const st = money(this.receipt.subtotal);
    return { text: [st, st, '0.00', '0.00', '0.00', '0.00', '0.00', '0.00', '0.00'].join(',') };
  }

  _total(data) {
    this._requireOpen();
    this._assertCanPrint();
    const r = this.receipt;
    const tab = data.indexOf('\t');
    if (tab < 0) refuse('syntax', 'no Tab in the payment');
    if (r.settled) refuse('mode', 'the receipt is already paid');
    if (r.subtotal < 0) {
      r.paying = true;
      return { text: `E${signed(r.subtotal)}` };
    }
    const tail = data.slice(tab + 1);
    const due = round2(r.subtotal - r.paid);
    let mode = 'P';
    let amount;
    if (tail === '') {
      amount = due; // Tab alone: everything due, in cash
    } else {
      const m = tail.match(/^([A-Z]?)(\+?)(\d{1,8}(?:\.\d{1,2})?)$/);
      if (!m) refuse('syntax', `bad payment "${tail}"`);
      if (m[1]) {
        if (!PAYMENT_CODES.includes(m[1])) refuse('syntax', `unknown payment type "${m[1]}"`);
        mode = m[1];
      }
      amount = Number(m[3]);
    }
    r.paying = true;
    r.payments.push({ mode, amount });
    r.paid = round2(r.paid + amount);
    if (r.paid < r.subtotal) {
      return { text: `D${signed(round2(r.subtotal - r.paid))}` };
    }
    r.settled = true;
    r.change = round2(r.paid - r.subtotal);
    return { text: `R${signed(r.change)}` };
  }

  _comment(data) {
    this._requireOpen();
    this._assertCanPrint();
    this.receipt.comments.push({ text: data.slice(0, 46), afterPayment: this.receipt.paying });
    return {};
  }

  _close() {
    this._requireOpen();
    this._assertCanPrint();
    const r = this.receipt;
    if (!r.settled) refuse('mode', 'the receipt is not paid in full');
    const sign = r.kind === 'storno' ? -1 : 1;
    // Cash drawer: cash payments in (out for a storno), less the change given.
    const cashPaid = r.payments.filter((p) => p.mode === 'P').reduce((s, p) => s + p.amount, 0);
    this.cash = round2(this.cash + sign * (cashPaid - (r.change || 0)));
    this.dayTotal = round2(this.dayTotal + sign * r.subtotal);
    this.docNumber += 1;
    this.allReceipts += 1;
    this.fiscReceipts += 1;
    const closed = {
      ...r, number: String(this.docNumber).padStart(7, '0'), closedAt: this.now(), duplicated: false,
    };
    this.lastReceipt = r.items.some((i) => !i.subtotalModifier) ? closed : this.lastReceipt;
    this.receipts.push(closed);
    if (this.receipts.length > 200) this.receipts.shift();
    this.receipt = null;
    this.log(this.render(closed));
    return { text: `${String(this.allReceipts).padStart(4, '0')},${String(this.fiscReceipts).padStart(4, '0')}`, slow: true };
  }

  _abort() {
    this._requireOpen();
    if (this.receipt.paying) refuse('mode', 'payment has started; cannot cancel');
    this.log(`abort ${this.receipt.kind} ${this.receipt.unp}`);
    this.receipt = null;
    this.docNumber += 1; // the cancelled receipt is still a printed document
    this.allReceipts += 1;
    return {};
  }

  _receiptStatus(data) {
    if (data !== '' && data !== 'T') refuse('syntax', '0x4C takes "T" or nothing');
    const r = this.receipt;
    const source = r || this.lastReceipt;
    const items = source ? source.items.filter((i) => !i.subtotalModifier).length : 0;
    const amount = source ? source.subtotal : 0;
    const fields = [r ? '1' : '0', String(items).padStart(4, '0'), signed(amount)];
    if (data === 'T') fields.push(signed(source ? source.paid : 0));
    return { text: fields.join(',') };
  }

  _moneyTransfer(data) {
    const answer = (code) => ({ text: [code, cents(this.cash), cents(this.servIn), cents(this.servOut)].join(',') });
    if (data === '' || /^[+-]?0+(\.0+)?$/.test(data)) return answer('P');
    const m = data.match(/^([+-]?)(\d{1,9}(?:\.\d{1,2})?)$/);
    if (!m) refuse('syntax', `bad amount "${data}"`);
    if (this.receipt) return answer('F');
    this._assertCanPrint();
    const amount = Number(m[2]) * (m[1] === '-' ? -1 : 1);
    if (amount < 0 && this.cash + amount < 0) return answer('F');
    this.cash = round2(this.cash + amount);
    if (amount > 0) this.servIn = round2(this.servIn + amount);
    else this.servOut = round2(this.servOut - amount);
    this.docNumber += 1;
    this.log(`${amount > 0 ? 'СЛУЖЕБНО ВЪВЕДЕНИ' : 'СЛУЖЕБНО ИЗВЕДЕНИ'} ${money(Math.abs(amount))}; cash ${money(this.cash)}`);
    return answer('P');
  }

  _dailyReport(data) {
    this._assertClock();
    this._assertCanPrint();
    if (this.receipt) refuse('mode', 'a receipt is open');
    const z = data === '' || data === '0' || data === 'N' || data === 'A';
    if (!z && data !== '2') refuse('syntax', `bad report option "${data}"`);
    this.docNumber += 1;
    const total = this.dayTotal;
    if (z) {
      this.zNumber += 1;
      this.lastFmRecord = this.now();
      this.reports.push({ type: 'Z', number: this.zNumber, total, at: this.lastFmRecord });
      this.log(`Z-ОТЧЕТ #${this.zNumber} total ${money(total)}`);
      this.allReceipts = 0;
      this.fiscReceipts = 0;
      this.dayTotal = 0;
      this.cash = 0;
      this.servIn = 0;
      this.servOut = 0;
    } else {
      this.reports.push({ type: 'X', total, at: this.now() });
      this.log(`X-ОТЧЕТ total ${money(total)}`);
    }
    return { text: `${String(this.zNumber).padStart(4, '0')},${signed(total)}`, slow: true };
  }

  _periodReport(cmd, data) {
    this._assertCanPrint();
    if (this.receipt) refuse('mode', 'a receipt is open');
    if (!/^[#*]{0,2}\d{2,6}(,\d{6})?$/.test(data)) refuse('syntax', `bad period "${data}"`);
    this.docNumber += 1;
    this.reports.push({ type: cmd === 0x4F ? 'period-short' : 'period-detailed', period: data, at: this.now() });
    return { slow: true };
  }

  _duplicate(data) {
    if (data !== '1') refuse('syntax', 'duplicate count must be 1');
    this._assertCanPrint();
    if (this.receipt) refuse('mode', 'a receipt is open');
    if (!this.lastReceipt || this.lastReceipt.duplicated) refuse('mode', 'no receipt to duplicate');
    this.lastReceipt.duplicated = true;
    this.docNumber += 1;
    this.log(`ДУБЛИКАТ of ${this.lastReceipt.number}`);
    return { slow: true };
  }

  /** The receipt as it would print, roughly. */
  render(r) {
    const lines = [`---- ${r.kind === 'storno' ? 'СТОРНО ' : ''}ФИСКАЛЕН БОН ${r.number} ----`, `Оператор: ${r.operator}`];
    if (r.storno) lines.push(`Сторно на ${r.storno.number} / ФП ${r.storno.fm} / ${r.storno.time || ''} (${r.storno.reason})`);
    for (const c of r.comments.filter((x) => !x.afterPayment)) lines.push(`#${c.text}#`);
    for (const i of r.items) {
      if (i.subtotalModifier) lines.push(`  ${i.text} ${money(i.amount)}`);
      else lines.push(`  ${i.text.replace(/\n/g, ' / ')}  ${i.qty !== 1 ? `${i.qty} x ${money(i.price)} = ` : ''}${money(i.amount)} ${i.tax}`);
    }
    lines.push(`ОБЩА СУМА ${money(r.subtotal)}`);
    for (const p of r.payments) lines.push(`  ${PAYMENT_NAMES[p.mode]} ${money(p.amount)}`);
    if (r.change) lines.push(`  РЕСТО ${money(r.change)}`);
    for (const c of r.comments.filter((x) => x.afterPayment)) lines.push(`#${c.text}#`);
    lines.push(`УНП ${r.unp}`, `${this._formatClock(r.closedAt)}  ФП ${this.fm}  ${this.serial}`);
    return lines.join('\n');
  }

  snapshot() {
    return {
      serial: this.serial, fm: this.fm, model: this.model, cash: this.cash,
      docNumber: this.docNumber, allReceipts: this.allReceipts, fiscReceipts: this.fiscReceipts,
      zNumber: this.zNumber, deviceTime: this.now().toISOString(), fault: this.fault,
      openReceipt: this.receipt,
      lastReceipts: this.receipts.slice(-10).map((r) => ({
        number: r.number, kind: r.kind, unp: r.unp, operator: r.operator, total: r.subtotal,
        payments: r.payments, storno: r.storno,
      })),
      reports: this.reports.slice(-10),
    };
  }
}

/**
 * The device on a TCP port. Each SYN goes out 60 ms after the previous one,
 * as a real device paces them.
 */
export function createEltradeEmulator(options = {}) {
  const logEnabled = options.log !== false;
  const log = (...a) => { if (logEnabled) console.log('[eltrade-emu]', ...a); };
  const device = new EltradeDevice({ ...options, log: (line) => log(line) });
  const sockets = new Set();

  const server = net.createServer((socket) => {
    sockets.add(socket);
    let queue = Promise.resolve();
    socket.on('data', (bytes) => {
      const chunks = device.receive(bytes);
      queue = queue.then(async () => {
        for (const chunk of chunks) {
          if (socket.destroyed) return;
          if (chunk.length === 1 && chunk[0] === SYN) {
            socket.write(chunk);
            await new Promise((r) => setTimeout(r, options.synIntervalMs || 60));
          } else {
            socket.write(chunk);
          }
        }
      });
    });
    socket.on('error', () => {});
    socket.on('close', () => sockets.delete(socket));
  });

  let control = null;
  return {
    server,
    device,
    get state() { return device; },
    /** Start listening; resolves with the bound port (pass 0 for an ephemeral port). */
    listen(port = 0, host) {
      return new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, host, () => resolve(server.address().port));
      });
    },
    /** HTTP control surface: GET /__state, POST /__fault, POST /__inject. */
    listenControl(port = 0, host) {
      control = http.createServer((req, res) => {
        const reply = (code, body) => {
          res.writeHead(code, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify(body, null, 2));
        };
        let body = '';
        req.on('data', (c) => { body += c; });
        req.on('end', () => {
          let input = {};
          try { input = body ? JSON.parse(body) : {}; } catch (_) { return reply(400, { error: 'bad JSON' }); }
          if (req.method === 'GET' && req.url.startsWith('/__state')) return reply(200, device.snapshot());
          if (req.method === 'POST' && req.url.startsWith('/__fault')) {
            device.fault = input.clear ? null : { ...(device.fault || {}), ...input };
            log(`fault set to ${JSON.stringify(device.fault)}`);
            return reply(200, { fault: device.fault });
          }
          if (req.method === 'POST' && req.url.startsWith('/__inject')) {
            Object.assign(device.inject, input);
            return reply(200, { inject: device.inject });
          }
          return reply(404, { error: 'GET /__state, POST /__fault, POST /__inject' });
        });
      });
      return new Promise((resolve, reject) => {
        control.once('error', reject);
        control.listen(port, host, () => resolve(control.address().port));
      });
    },
    close() {
      for (const s of sockets) s.destroy();
      const closing = [new Promise((resolve) => server.close(resolve))];
      if (control) closing.push(new Promise((resolve) => control.close(resolve)));
      return Promise.all(closing);
    },
  };
}

// ── CLI ─────────────────────────────────────────────────────────────────
const isMain = process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1];
if (isMain) {
  const port = parseInt(process.env.PORT || '8299', 10);
  const emu = createEltradeEmulator({
    serial: process.env.ELTRADE_EMU_SERIAL,
    fm: process.env.ELTRADE_EMU_FM,
    model: process.env.ELTRADE_EMU_MODEL,
    startCash: process.env.ELTRADE_EMU_CASH ? Number(process.env.ELTRADE_EMU_CASH) : 0,
    synChunks: Math.round(Number(process.env.ELTRADE_EMU_SYN_MS || 300) / 60),
  });
  emu.listen(port).then(async (p) => {
    const d = emu.device;
    console.log(`[eltrade-emu] Eltrade ISL emulator listening on tcp port ${p}`);
    console.log(`[eltrade-emu] Configure ErpNet.FP.js printer URI: bg.ed.isl://<this-host>:${p}`);
    console.log(`[eltrade-emu] serial=${d.serial} FM=${d.fm} model=${d.model}`);
    if (process.env.ELTRADE_EMU_CONTROL_PORT) {
      const cp = await emu.listenControl(parseInt(process.env.ELTRADE_EMU_CONTROL_PORT, 10));
      console.log(`[eltrade-emu] Control on http://localhost:${cp}: GET /__state · POST /__fault {"paper":true} · `
        + 'POST /__fault {"clear":true} · POST /__inject {"nak":1}');
    }
  });
}
