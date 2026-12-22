import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { UsnRegister } from '../../src/Service/UsnRegister.js';

let dir;
let statePath;

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'usn-'));
  statePath = path.join(dir, 'usn-state.json');
});

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true });
});

function make(opts = {}) {
  return new UsnRegister({ statePath, ...opts });
}

// Fresh register with a device initialized at 0 (the normal first-run setup).
function makeInitialized(serial = 'DT970048', start = 0, opts = {}) {
  const reg = make(opts);
  reg.initializeDevice(serial, start);
  return reg;
}

describe('UsnRegister fail-closed safety (no silent reset)', () => {
  it('refuses to mint for a device that was never initialized', () => {
    const reg = make();
    expect(() =>
      reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k1' })
    ).toThrow(/not initialized/i);
  });

  it('mints only after explicit initialization', () => {
    const reg = makeInitialized('DT970048', 0);
    const r = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k1' });
    expect(r.uniqueSaleNumber).toBe('DT970048-0001-0000001');
  });

  it('KEY CASE: a lost state file does NOT reset to 0 — it fails closed', () => {
    const reg1 = makeInitialized('DT970048', 0);
    reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });

    // Simulate the state file being wiped (deleted / SD reformat / redeploy).
    fs.rmSync(statePath, { force: true });
    fs.rmSync(`${statePath}.bak`, { force: true });

    const reg2 = make();
    // Must NOT silently restart at 1 — it refuses until reseeded.
    expect(() =>
      reg2.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'c' })
    ).toThrow(/not initialized/i);
  });

  it('recovers via a forward reseed after loss (continues above the lost max)', () => {
    const reg1 = makeInitialized('DT970048', 0);
    for (const k of ['a', 'b', 'c']) {
      reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: k });
    }
    fs.rmSync(statePath, { force: true });

    // Recovery: reseed to the Odoo high-water mark (3) + margin.
    const reg2 = make();
    reg2.initializeDevice('DT970048', 3 + 100);
    const r = reg2.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'd' });
    expect(r.sequenceNumber).toBe(104);
    expect(r.uniqueSaleNumber).toBe('DT970048-0001-0000104');
  });
});

describe('UsnRegister.reserve', () => {
  it('formats a valid УНП and increments monotonically', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    const r = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });
    expect(r.uniqueSaleNumber).toBe('DT970048-0001-0000002');
    expect(r.uniqueSaleNumber).toMatch(/^[A-Z]{2}[0-9]{6}-[A-Z0-9]{4}-[0-9]{7}$/);
  });

  it('is idempotent and returns a numeric sequenceNumber on reuse', () => {
    const reg = makeInitialized('DT970048', 0);
    const first = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k1' });
    const again = reg.reserve({ serialNumber: 'DT970048', operatorCode: '9999', idempotencyKey: 'k1' });
    expect(again.uniqueSaleNumber).toBe(first.uniqueSaleNumber);
    expect(again.reused).toBe(true);
    expect(again.sequenceNumber).toBe(1); // numeric, not the УНП string
  });

  it('keeps independent counters per device', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.initializeDevice('ZK123456', 0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    const other = reg.reserve({ serialNumber: 'ZK123456', operatorCode: '0001', idempotencyKey: 'a' });
    expect(other.uniqueSaleNumber).toBe('ZK123456-0001-0000001');
  });

  it('rejects invalid serial / operator / missing key', () => {
    const reg = makeInitialized('DT970048', 0);
    expect(() => reg.reserve({ serialNumber: 'BAD', operatorCode: '0001', idempotencyKey: 'k' })).toThrow(/serial/i);
    expect(() => reg.reserve({ serialNumber: 'DT970048', operatorCode: 'TOOLONG', idempotencyKey: 'k' })).toThrow(/operator/i);
    expect(() => reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001' })).toThrow(/idempotencyKey/i);
  });
});

describe('UsnRegister.initializeDevice (init & reseed)', () => {
  it('refuses to re-initialize an initialized device without force', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    expect(() => reg.initializeDevice('DT970048', 500)).toThrow(/already initialized/i);
  });

  it('reseeds forward with force', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    reg.initializeDevice('DT970048', 500, { force: true });
    const r = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });
    expect(r.sequenceNumber).toBe(501);
  });

  it('is forward-only: refuses to lower the counter unless allowDecrease', () => {
    const reg = makeInitialized('DT970048', 100);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' }); // 101
    expect(() => reg.initializeDevice('DT970048', 50, { force: true })).toThrow(/lower/i);
    // Explicit override is allowed (logged).
    expect(() => reg.initializeDevice('DT970048', 50, { force: true, allowDecrease: true })).not.toThrow();
  });

  it('rejects an out-of-range startSequence', () => {
    const reg = make();
    expect(() => reg.initializeDevice('DT970048', -1)).toThrow(/startSequence/i);
    expect(() => reg.initializeDevice('DT970048', 99999999)).toThrow(/startSequence/i);
  });
});

describe('UsnRegister persistence & durability', () => {
  it('continues the sequence after a restart (state reloaded)', () => {
    const reg1 = makeInitialized('DT970048', 0);
    reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });
    const reg2 = make(); // reload
    expect(reg2.isDeviceInitialized('DT970048')).toBe(true);
    const r = reg2.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'c' });
    expect(r.sequenceNumber).toBe(3);
  });

  it('reports the current counter and remembered-key count (monitoring)', () => {
    const reg = makeInitialized('DT970048', 40);
    expect(reg.current('DT970048')).toBe(40);
    expect(reg.issuedCount('DT970048')).toBe(0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });
    expect(reg.current('DT970048')).toBe(42);
    expect(reg.issuedCount('DT970048')).toBe(2);
    // Unknown device: safe zeros, no throw.
    expect(reg.current('ZZ999999')).toBe(0);
    expect(reg.issuedCount('ZZ999999')).toBe(0);
  });

  it('remembers issued keys across restart (idempotent after reboot)', () => {
    const reg1 = makeInitialized('DT970048', 0);
    const first = reg1.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    const reg2 = make();
    const again = reg2.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    expect(again.uniqueSaleNumber).toBe(first.uniqueSaleNumber);
    expect(again.reused).toBe(true);
  });

  it('writes atomically and keeps a .bak snapshot; no leftover .tmp', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'a' });
    reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'b' });
    expect(fs.existsSync(statePath)).toBe(true);
    expect(fs.existsSync(`${statePath}.tmp`)).toBe(false);
    expect(fs.existsSync(`${statePath}.bak`)).toBe(true); // prior state snapshot
  });
});

describe('UsnRegister load-time fail-closed', () => {
  it('refuses to start over an unparseable state file', () => {
    fs.writeFileSync(statePath, '{ this is not json', 'utf8');
    expect(() => make()).toThrow(/corrupt|unreadable/i);
  });

  it('refuses to start over a valid-JSON-but-wrong-shape file (no silent reset)', () => {
    fs.writeFileSync(statePath, JSON.stringify({ foo: 'bar' }), 'utf8');
    expect(() => make()).toThrow(/unexpected shape|corrupt/i);
  });

  it('treats a genuinely absent file as "not initialized", not a fresh 0', () => {
    // No file written at all.
    const reg = make();
    expect(reg.isDeviceInitialized('DT970048')).toBe(false);
    expect(() =>
      reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k' })
    ).toThrow(/not initialized/i);
  });
});

describe('UsnRegister idempotency pruning', () => {
  it('forgets the oldest keys past the cap but keeps the counter (gap, not dup)', () => {
    const reg = makeInitialized('DT970048', 0, { maxIssuedPerDevice: 3 });
    for (let i = 1; i <= 5; i++) {
      reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: `k${i}` });
    }
    const revived = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k1' });
    expect(revived.reused).toBe(false);
    expect(revived.sequenceNumber).toBe(6); // new number, monotonic — no duplicate
    const recent = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'k5' });
    expect(recent.reused).toBe(true);
  });
});

describe('UsnRegister invoice-number counter', () => {
  it('refuses to reserve before invoice numbering is initialized', () => {
    const reg = makeInitialized('DT970048', 0); // УНП initialized, invoice not
    expect(() =>
      reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'a' })
    ).toThrow(/not initialized/i);
  });

  it('requires the device (УНП) to exist before invoice numbering can be initialized', () => {
    const reg = make();
    expect(() => reg.initializeInvoiceDevice('DT970048', 0)).toThrow(/no УНП state|before invoice/i);
  });

  it('mints raw invoice sequences after init, idempotent by key', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.initializeInvoiceDevice('DT970048', 0);
    expect(reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'o1' }).invoiceNumber).toBe(1);
    expect(reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'o2' }).invoiceNumber).toBe(2);
    const again = reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'o1' });
    expect(again.invoiceNumber).toBe(1);
    expect(again.reused).toBe(true);
  });

  it('keeps the invoice counter independent from the УНП counter', () => {
    const reg = makeInitialized('DT970048', 100);
    reg.initializeInvoiceDevice('DT970048', 5000);
    const usn = reg.reserve({ serialNumber: 'DT970048', operatorCode: '0001', idempotencyKey: 'x' });
    const inv = reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'x' });
    expect(usn.sequenceNumber).toBe(101);
    expect(inv.invoiceNumber).toBe(5001);
  });

  it('reseeds the invoice counter forward-only', () => {
    const reg = makeInitialized('DT970048', 0);
    reg.initializeInvoiceDevice('DT970048', 0);
    reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'a' }); // counter=1
    expect(() => reg.initializeInvoiceDevice('DT970048', 0, { force: true })).toThrow(/lower/i);
    reg.initializeInvoiceDevice('DT970048', 500, { force: true });
    expect(reg.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'b' }).invoiceNumber).toBe(501);
  });

  it('persists the invoice counter across a restart', () => {
    const reg1 = makeInitialized('DT970048', 0);
    reg1.initializeInvoiceDevice('DT970048', 0);
    reg1.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'a' });
    const reg2 = make();
    expect(reg2.isInvoiceInitialized('DT970048')).toBe(true);
    expect(reg2.reserveInvoiceNumber({ serialNumber: 'DT970048', idempotencyKey: 'b' }).invoiceNumber).toBe(2);
  });
});

describe('UsnRegister cash-voucher numbers (ПКО / РКО)', () => {
  const SERIAL = 'DT123456';
  const reserve = (reg, type, key) => reg.reserveVoucherNumber({ serialNumber: SERIAL, type, idempotencyKey: key });

  it('refuses to reserve before the series is initialized', () => {
    const reg = make();
    expect(() => reserve(reg, 'РКО', 'm1')).toThrow(/not initialized/i);
  });

  it('never makes the device look УНП-initialized', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'PKO', 0, { prefix: '07' });
    expect(reg.isDeviceInitialized(SERIAL)).toBe(false);
    expect(() =>
      reg.reserve({ serialNumber: SERIAL, operatorCode: '0001', idempotencyKey: 'sale' })
    ).toThrow(/not initialized/i);
  });

  it('formats <prefix><6-digit counter>, continuing after the last number used', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'РКО', 44, { prefix: '07' });
    const r = reserve(reg, 'RKO', 'm1');
    expect(r).toEqual({ voucherNumber: '07000045', sequenceNumber: 45, type: 'RKO', prefix: '07', reused: false });
  });

  it('keeps ПКО and РКО as separate series', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'ПКО', 0, { prefix: '07' });
    reg.initializeVoucherSeries(SERIAL, 'РКО', 10, { prefix: '07' });
    expect(reserve(reg, 'PKO', 'a').voucherNumber).toBe('07000001');
    expect(reserve(reg, 'RKO', 'b').voucherNumber).toBe('07000011');
    expect(reserve(reg, 'in', 'c').voucherNumber).toBe('07000002');
    expect(reserve(reg, 'out', 'd').voucherNumber).toBe('07000012');
  });

  it('returns the same number for the same cash move', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'RKO', 0, { prefix: '07' });
    const first = reserve(reg, 'RKO', 'move-uuid');
    const again = reserve(reg, 'РКО', 'move-uuid');
    expect(again.voucherNumber).toBe(first.voucherNumber);
    expect(again.reused).toBe(true);
    expect(reserve(reg, 'RKO', 'next').sequenceNumber).toBe(2);
  });

  it('refuses one cash move as both a ПКО and a РКО', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'PKO', 0, { prefix: '07' });
    reg.initializeVoucherSeries(SERIAL, 'RKO', 0, { prefix: '07' });
    reserve(reg, 'PKO', 'move-uuid');
    expect(() => reserve(reg, 'RKO', 'move-uuid')).toThrow(/both a ПКО and a РКО/);
    expect(reg.voucherInfo(SERIAL).RKO.counter).toBe(0);
  });

  it('reseeds forward-only, needs force, and refuses invalid input', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'RKO', 5, { prefix: '07' });
    expect(() => reg.initializeVoucherSeries(SERIAL, 'RKO', 9, { prefix: '07' })).toThrow(/force/);
    expect(() => reg.initializeVoucherSeries(SERIAL, 'RKO', 4, { prefix: '07', force: true })).toThrow(/lower/i);
    reg.initializeVoucherSeries(SERIAL, 'RKO', 4, { prefix: '07', force: true, allowDecrease: true });
    expect(() => reg.initializeVoucherSeries(SERIAL, 'XKO', 0)).toThrow(/voucher type/);
    expect(() => reg.initializeVoucherSeries(SERIAL, 'RKO', 0, { prefix: 'A1', force: true })).toThrow(/prefix/);
    // The full number instead of the counter part is caught by the width.
    expect(() => reg.initializeVoucherSeries(SERIAL, 'PKO', 7000045, { prefix: '07' })).toThrow(/without the prefix/);
  });

  it('applies the forward-only rule across a prefix change too', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'PKO', 30, { prefix: '07' });
    expect(() => reg.initializeVoucherSeries(SERIAL, 'PKO', 0, { prefix: '08', force: true })).toThrow(/lower/i);
    reg.initializeVoucherSeries(SERIAL, 'PKO', 0, { prefix: '08', force: true, allowDecrease: true });
    expect(reserve(reg, 'PKO', 'a').voucherNumber).toBe('08000001');
  });

  it('refuses past the last number the width can hold', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'PKO', 98, { prefix: '7', width: 2 });
    expect(reserve(reg, 'PKO', 'a').voucherNumber).toBe('799');
    expect(() => reserve(reg, 'PKO', 'b')).toThrow(/exhausted/);
  });

  it('persists across a restart and keeps the УНП state intact', () => {
    const reg1 = makeInitialized(SERIAL, 100);
    reg1.initializeVoucherSeries(SERIAL, 'RKO', 0, { prefix: '07' });
    reserve(reg1, 'RKO', 'a');
    const reg2 = make();
    expect(reg2.current(SERIAL)).toBe(100);
    expect(reg2.voucherInfo(SERIAL).RKO).toMatchObject({ initialized: true, counter: 1, lastNumber: '07000001' });
    expect(reg2.voucherInfo(SERIAL).PKO).toEqual({ initialized: false });
    expect(reserve(reg2, 'RKO', 'a').reused).toBe(true);
    expect(reserve(reg2, 'RKO', 'b').voucherNumber).toBe('07000002');
  });

  it('refuses to start on a damaged voucher section rather than forget it', () => {
    fs.writeFileSync(statePath, JSON.stringify({ version: 2, devices: {}, vouchers: 'oops' }));
    expect(() => make()).toThrow(/voucher section/);
  });

  it('rolls back when the write fails, so a retry cannot skip or repeat', () => {
    const reg = make();
    reg.initializeVoucherSeries(SERIAL, 'RKO', 0, { prefix: '07' });
    const persist = reg._persist;
    reg._persist = () => { throw new Error('disk full'); };
    expect(() => reserve(reg, 'RKO', 'a')).toThrow(/disk full/);
    reg._persist = persist;
    expect(reserve(reg, 'RKO', 'a')).toMatchObject({ voucherNumber: '07000001', reused: false });
  });
});

describe('UsnRegister printed sales (one УНП, one receipt)', () => {
  const USN = 'DT970048-0001-0000001';

  it('remembers a printed sale across a restart and keeps the first record', () => {
    const reg = make();
    reg.recordPrintedSale(USN, { taskId: 'a', receiptNumber: '0000001', receiptAmount: 3 });
    reg.recordPrintedSale(USN, { taskId: 'b', receiptNumber: '0000002', receiptAmount: 4 });
    expect(make().printedSale(USN)).toMatchObject({ taskId: 'a', receiptNumber: '0000001' });
    expect(make().printedSale('DT970048-0001-0000002')).toBeNull();
  });

  it('keeps only the most recent printed sales', () => {
    const reg = make({ maxPrinted: 2 });
    for (const n of [1, 2, 3]) reg.recordPrintedSale(`DT970048-0001-000000${n}`, { receiptNumber: `${n}` });
    reg.recordPrintedSale('DT970048-0001-0000004', { receiptNumber: '4' }); // persists the pruned list
    const again = make();
    expect(again.printedSale('DT970048-0001-0000001')).toBeNull();
    expect(again.printedSale('DT970048-0001-0000002')).toBeNull();
    expect(again.printedSale('DT970048-0001-0000004')).toMatchObject({ receiptNumber: '4' });
  });

  it('drops a damaged printed-sales section instead of refusing to start (it is a guard, not a counter)', () => {
    fs.writeFileSync(statePath, JSON.stringify({ version: 2, devices: {}, printed: 'oops' }));
    const reg = make();
    expect(reg.printedSale(USN)).toBeNull();
    reg.recordPrintedSale(USN, { receiptNumber: '1' });
    expect(make().printedSale(USN)).toMatchObject({ receiptNumber: '1' });
  });

  it('rolls back the record when the write fails', () => {
    const reg = make();
    const persist = reg._persist;
    reg._persist = () => { throw new Error('disk full'); };
    expect(() => reg.recordPrintedSale(USN, { receiptNumber: '1' })).toThrow(/disk full/);
    reg._persist = persist;
    expect(reg.printedSale(USN)).toBeNull();
  });
});
