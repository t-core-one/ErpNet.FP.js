import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ServiceController } from '../../src/Service/ServiceController.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { PrintJob, PrintJobAction } from '../../src/Service/PrintJob.js';
import { DeviceStatus, DeviceStatusWithReceiptInfo } from '../../src/Core/DeviceStatus.js';
import { ReceiptInfo } from '../../src/Core/ReceiptInfo.js';
import { toCamelCase } from '../../src/Helpers/camelCase.js';

/**
 * One УНП, one printed receipt.
 *
 * 7g.wine, Мечка, 18.12.2026. 17:19 the till printed a sale (receipt 0015619,
 * 61.60, УНП DT408090-0020-0001035). The Pi lost power about 17:25; the till
 * still had the order open and it was changed into a different sale
 * (12 x ШАПКА НА ТОЯГА at 3.50). At 17:30 it was sent with the same task id and
 * the same УНП; nothing remembered that the УНП was already on paper, and the
 * device printed receipt 0015620 under it. Odoo kept the first sale and ignored
 * the second, and the shop's cash was 42.00 more than Odoo's.
 */

const USN = 'DT408090-0020-0001035';

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-usn1-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function controller() {
  const opts = Object.assign(new ServiceOptions(), {
    UsnStatePath: path.join(dir, 'usn-state.json'),
    TaskStatePath: path.join(dir, 'task-results.json'),
  });
  const c = new ServiceController(opts);
  c.restoreTasks();
  return c;
}

function printed(number, amount) {
  const s = new DeviceStatusWithReceiptInfo();
  s.ReceiptNumber = number;
  s.ReceiptAmount = amount;
  s.ReceiptDateTime = new Date('2026-12-18T15:19:42.000Z');
  s.FiscalMemorySerialNumber = '02408090';
  return s;
}

// The 17:19 sale and the 17:30 one, as the till sent them.
const first = () => ({
  UniqueSaleNumber: USN,
  Items: [
    { Type: 'sale', Text: 'ЧЕРВЕНО ВИНО 1 л', Quantity: 11, UnitPrice: 2.8, TaxGroup: 2 },
    { Type: 'sale', Text: 'ШАПКА НА ТОЯГА 1 л', Quantity: 11, UnitPrice: 2.8, TaxGroup: 2 },
  ],
  Payments: [{ Amount: 61.6, PaymentType: 'cash' }],
});
const changed = () => ({
  UniqueSaleNumber: USN,
  Items: [{ Type: 'sale', Text: 'ШАПКА НА ТОЯГА 1 л', Quantity: 12, UnitPrice: 3.5, TaxGroup: 2 }],
  Payments: [{ Amount: 42, PaymentType: 'cash' }],
});

function device() {
  let n = 15619;
  const p = {
    printReceipt: vi.fn(async (doc) => printed(`00${n++}`, doc.Payments[0].Amount)),
    printReversalReceipt: vi.fn(async (doc) => printed(`00${n++}`, doc.Payments[0].Amount)),
    printInvoice: vi.fn(async (doc) => printed(`00${n++}`, doc.Payments[0].Amount)),
  };
  return p;
}

const run = (c, printer, action, document, taskId) =>
  c.runAsync(new PrintJob({ printer, action, document, taskId, asyncTimeout: 2000 }));

// The till's own reading of a print answer (plana_pos_fiscal fiscal_service.js):
// status = result.deviceStatus || result; ok only on status.ok === true.
function tillReads(result) {
  const r = toCamelCase(result);
  const status = r.deviceStatus || r;
  return {
    ok: !r.error && status.ok === true,
    deviceRejected: !r.error && status.ok === false,
    errorText: (status.messages || []).filter((m) => m.type === 'error').map((m) => `${m.code}: ${m.text}`).join(';\n'),
    warnings: (status.messages || []).filter((m) => m.type === 'warning').map((m) => m.code),
    receiptNumber: (r.receiptInfo || r).receiptNumber,
  };
}

describe('a УНП already on a printed receipt', () => {
  it('refuses a different sale under it as a device rejection, and nothing reaches the device (Мечка replay)', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    // The task result has gone (retention window, or the restart): same task id, changed order.
    delete c._tasks['T-0001'];

    const res = await run(c, printer, PrintJobAction.Receipt, changed(), 'T-0001');
    const till = tillReads(res);
    expect(printer.printReceipt).toHaveBeenCalledOnce();
    expect(till.ok).toBe(false);
    expect(till.deviceRejected).toBe(true);
    expect(till.errorText).toMatch(/^E801: УНП DT408090-0020-0001035 is already on receipt 0015619 \(61\.60, /);
    expect(till.errorText).toMatch(/Nothing was printed/);
    expect(till.errorText).toMatch(/new order/);
  });

  it('refuses a different sale under another task id too (the till retries a rejection as a fresh task)', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    const res = await run(c, printer, PrintJobAction.Receipt, changed(), 'T-0001-E1');
    expect(tillReads(res).deviceRejected).toBe(true);
    expect(printer.printReceipt).toHaveBeenCalledOnce();
  });

  it('answers the same sale sent again with the ORIGINAL receipt and prints nothing', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    const res = await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001-E1');
    const till = tillReads(res);
    expect(printer.printReceipt).toHaveBeenCalledOnce();
    expect(till.ok).toBe(true);
    expect(till.receiptNumber).toBe('0015619');
    expect(till.warnings).toEqual(['W801']);
  });

  it('still holds after a restart: the record lives in the УНП state', async () => {
    const printer = device();
    await run(controller(), printer, PrintJobAction.Receipt, first(), 'T-0001');
    const after = controller();
    after._tasks = {}; // whatever the task table says, the УНП register decides
    const res = await run(after, printer, PrintJobAction.Receipt, changed(), 'T-0001');
    expect(tillReads(res).deviceRejected).toBe(true);
    expect(printer.printReceipt).toHaveBeenCalledOnce();
    const state = JSON.parse(fs.readFileSync(path.join(dir, 'usn-state.json'), 'utf8'));
    expect(state.printed.byUsn[USN]).toMatchObject({ receiptNumber: '0015619', receiptAmount: 61.6, taskId: 'T-0001' });
  });

  it('never blocks a storno: it carries the original sale\'s УНП (Н-18 Прил.29 т.10)', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    const storno = { ...first(), ReceiptNumber: '0015619', FiscalMemorySerialNumber: '02408090', Reason: 'operator-error' };
    const res = await run(c, printer, PrintJobAction.ReversalReceipt, storno, 'S-0001');
    expect(printer.printReversalReceipt).toHaveBeenCalledOnce();
    expect(tillReads(res).ok).toBe(true);
    // ...and the storno does not replace the sale's record.
    expect(c.usnRegister.printedSale(USN)).toMatchObject({ receiptNumber: '0015619', kind: 'receipt' });
  });

  it('a sale the device rejected is not recorded, so the retry prints', async () => {
    const c = controller();
    const printer = device();
    const rejected = new DeviceStatusWithReceiptInfo();
    rejected.addError('E405', 'Paper out');
    printer.printReceipt.mockResolvedValueOnce(rejected);
    const r1 = await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    expect(tillReads(r1).deviceRejected).toBe(true);
    const r2 = await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001-E1');
    expect(tillReads(r2).ok).toBe(true);
    expect(printer.printReceipt).toHaveBeenCalledTimes(2);
  });

  it('an invoice under a УНП already on a receipt is a different sale and is refused', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    const invoice = { ...first(), Recipient: { Name: 'Недко Стефанов ЕООД' } };
    const res = await run(c, printer, PrintJobAction.Invoice, invoice, 'I-0001');
    expect(tillReads(res).deviceRejected).toBe(true);
    expect(printer.printInvoice).not.toHaveBeenCalled();
  });

  it('answers in the nested shape for drivers that use it (SIS)', async () => {
    const c = controller();
    const printer = device();
    printer.printReceipt.mockImplementationOnce(async () => {
      const info = new ReceiptInfo();
      info.ReceiptNumber = '0000123';
      info.ReceiptAmount = 61.6;
      return { receiptInfo: info, deviceStatus: new DeviceStatus() };
    });
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');

    const same = toCamelCase(await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001-E1'));
    expect(same.receiptInfo.receiptNumber).toBe('0000123');
    expect(same.deviceStatus.ok).toBe(true);

    const other = toCamelCase(await run(c, printer, PrintJobAction.Receipt, changed(), 'T-0001-E2'));
    expect(other.deviceStatus.ok).toBe(false);
    expect(other.deviceStatus.messages[0].code).toBe('E801');
    expect(printer.printReceipt).toHaveBeenCalledOnce();
  });

  it('a different УНП prints normally', async () => {
    const c = controller();
    const printer = device();
    await run(c, printer, PrintJobAction.Receipt, first(), 'T-0001');
    const res = await run(c, printer, PrintJobAction.Receipt, { ...changed(), UniqueSaleNumber: 'DT408090-0020-0001036' }, 'T-0002');
    expect(tillReads(res).ok).toBe(true);
    expect(printer.printReceipt).toHaveBeenCalledTimes(2);
  });
});

// The tills start every document with asyncTimeout=0 and then poll
// GET /printers/taskinfo until it says "finished" (plana_pos_fiscal
// fiscal_service.js printTransaction; plana_fiscal_print on Odoo 15 alike).
// The guard answers without touching the device, so the task is finished
// before runAsync's own wait: runAsync must not then mark it "timeout", or the
// till polls a task that never finishes and hangs on "printing".
describe('the guard\'s answer through the till\'s asyncTimeout=0 path', () => {
  const start = (c, printer, document, taskId) =>
    c.runAsync(new PrintJob({ printer, action: PrintJobAction.Receipt, document, taskId, asyncTimeout: 0 }));

  async function poll(c, taskId) {
    for (let i = 0; i < 100; i++) {
      const t = c.getTaskInfo(taskId);
      if (t.taskStatus === 'finished') return t;
      await new Promise((r) => setTimeout(r, 10));
    }
    return c.getTaskInfo(taskId);
  }

  it('the same sale re-sent (W801) finishes, with the original receipt', async () => {
    const c = controller();
    const printer = device();
    await start(c, printer, first(), 'T-0001');
    expect((await poll(c, 'T-0001')).taskStatus).toBe('finished');
    delete c._tasks['T-0001']; // retention over, or a restart before the till asked again

    expect(await start(c, printer, first(), 'T-0001')).toEqual({ taskId: 'T-0001' });
    const t = await poll(c, 'T-0001');
    expect(t.taskStatus).toBe('finished');
    expect(tillReads(t.result)).toMatchObject({ ok: true, receiptNumber: '0015619', warnings: ['W801'] });
    expect(printer.printReceipt).toHaveBeenCalledOnce();
  });

  it('a different sale under a printed УНП (E801) finishes as a rejection', async () => {
    const c = controller();
    const printer = device();
    await start(c, printer, first(), 'T-0001');
    await poll(c, 'T-0001');

    await start(c, printer, changed(), 'T-0001-E1');
    const t = await poll(c, 'T-0001-E1');
    expect(t.taskStatus).toBe('finished');
    expect(tillReads(t.result).deviceRejected).toBe(true);
    expect(printer.printReceipt).toHaveBeenCalledOnce();
  });

  it('a printing task is still reported as running until the device answers', async () => {
    const c = controller();
    const printer = device();
    let release;
    printer.printReceipt.mockImplementationOnce(() => new Promise((r) => { release = () => r(printed('0015619', 61.6)); }));
    await start(c, printer, first(), 'T-0001');
    expect(c.getTaskInfo('T-0001').taskStatus).not.toBe('finished');
    release();
    expect((await poll(c, 'T-0001')).taskStatus).toBe('finished');
  });
});
