import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import iconv from 'iconv-lite';
import { BgDatecsXIslFiscalPrinter } from '../../src/Drivers/BgDatecs/BgDatecsXIslFiscalPrinter.js';
import { BgZfpFiscalPrinter } from '../../src/Drivers/BgZfp/BgZfpFiscalPrinter.js';
import { StandardizedStatusMessageException } from '../../src/Exceptions/StandardizedStatusMessageException.js';
import { ServiceController } from '../../src/Service/ServiceController.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { PrintJob, PrintJobAction } from '../../src/Service/PrintJob.js';
import { toCamelCase } from '../../src/Helpers/camelCase.js';

/**
 * A receipt the device closed is printed, whatever a read after the close says.
 *
 * 7g.wine, Ruse, 24.12.2026, Datecs FP-700X DT652532. 13:02:55 the paper ran out
 * while sale Shop/2622 (31.20 cash, УНП DT652532-0053-0002628) was closing. The
 * close answered result 0 and document 12939 with E301 in the status bytes; the
 * X driver took that as done. The clock read right after it (0x3e) answered
 * "24-12-26 13:02:55" but the paper-out bits were still set, so it threw, and the
 * whole sale was answered E010. The till showed a failure; after the paper change
 * it sent the sale again (task id .../E1) and the device printed receipt 12940
 * for the same sale. The drawer was 31.20 short of the device, and the day's Z
 * report 31.20 over Odoo.
 *
 * Command answers below are the ones in the Pi's debug log for that minute.
 */

const ESC_PAPER_OUT = 'Device rejected command 0x%s: E199 General error; E301 End of paper';

function rejection(cmd, data) {
  const e = new StandardizedStatusMessageException(ESC_PAPER_OUT.replace('%s', cmd.toString(16)));
  e.responseData = data == null ? undefined : iconv.encode(data, 'cp1251');
  e.command = cmd;
  return e;
}

const SALE = () => ({
  UniqueSaleNumber: 'DT652532-0053-0002628',
  Items: [
    { Type: 'sale', Text: 'МАЙМУНКИ 750 мл', Quantity: 3, UnitPrice: 5.5, TaxGroup: 2 },
    { Type: 'sale', Text: 'РОЗЕ ДЕ СОВИНЬОН 1 л', Quantity: 1, UnitPrice: 3.5, TaxGroup: 2 },
    { Type: 'sale', Text: 'ШАПКА НА ТОЯГА 1 л', Quantity: 1, UnitPrice: 3.5, TaxGroup: 2 },
    { Type: 'sale', Text: 'КАБЕРНЕ СОВИНЬОН АРТИСТИК 750 мл', Quantity: 1, UnitPrice: 7.7, TaxGroup: 2 },
  ],
  Payments: [{ Amount: 31.2, PaymentType: 'cash' }],
});

/**
 * An FP-700X that answers like DT652532 did. `paperOutAtClose` makes the close
 * and every command after it report E301 (the paper is out until someone
 * changes it); `clockData` is what the refused clock read still carries.
 */
function fp700x({ paperOutAtClose, clockData = '0\t24-12-26 13:02:55\t' } = {}) {
  const printer = new BgDatecsXIslFiscalPrinter({ write: async () => {}, read: async () => Buffer.alloc(0), descriptor: 'test' }, null);
  printer.info = Object.assign(printer.info || {}, { FiscalMemorySerialNumber: '79012510' });
  let receipt = 12939;
  let paperOut = false;
  const sent = [];
  vi.spyOn(printer, '_sendCommand').mockImplementation(async (cmd) => {
    sent.push(cmd);
    const answer = (data) => {
      if (paperOut) throw rejection(cmd, data);
      return iconv.encode(data, 'cp1251');
    };
    switch (cmd) {
      case 0x30: case 0x31: return answer(`0\t${receipt}\t`);
      case 0x35: return answer('0\tD\t0.00\t');
      case 0x4c: return answer(`0\t1\t${receipt}\t4\t31.20\t31.20\t`);
      case 0x38: {
        if (paperOutAtClose) paperOut = true;
        return answer(`0\t${receipt++}\t`);
      }
      case 0x3e: return answer(clockData);
      default: return answer('0\t');
    }
  });
  return { printer, sent, changePaper: () => { paperOut = false; } };
}

const ok = (status) => status.Ok === true && !status.Messages.some((m) => m.Type === 'error');
const codes = (status, type) => status.Messages.filter((m) => m.Type === type).map((m) => m.Code);

describe('ISL: a read after the receipt closed', () => {
  it('reports the Ruse receipt as printed, with its number and the device time (24.12.2026 13:02)', async () => {
    const { printer, sent } = fp700x({ paperOutAtClose: true });
    const status = await printer.printReceipt(SALE());

    expect(ok(status)).toBe(true);
    expect(status.ReceiptNumber).toBe('12939');
    expect(status.ReceiptAmount).toBe(31.2);
    expect(status.FiscalMemorySerialNumber).toBe('79012510');
    // The time the device sent with its refusal, not this server's clock.
    expect(status.ReceiptDateTime).toEqual(new Date(2026, 11, 24, 13, 2, 55));
    expect(codes(status, 'warning')).toEqual(['W010']);
    expect(status.Messages.find((m) => m.Code === 'W010').Text).toMatch(/E301 End of paper/);
    // A printed receipt is never "aborted" afterwards.
    expect(sent).not.toContain(0x3c);
  });

  it('uses this server\'s time when the refused clock read carries no time', async () => {
    const { printer } = fp700x({ paperOutAtClose: true, clockData: '-111024\t' });
    const before = Date.now();
    const status = await printer.printReceipt(SALE());

    expect(ok(status)).toBe(true);
    expect(status.ReceiptNumber).toBe('12939');
    expect(status.ReceiptDateTime.getTime()).toBeGreaterThanOrEqual(before);
    expect(codes(status, 'warning')).toEqual(['W010']);
    expect(status.Messages[0].Text).toMatch(/this server's/);
  });

  it('still reports a printed receipt when its number cannot be read, and says not to print it again', async () => {
    const { printer } = fp700x();
    const status = await printer._getLastReceiptInfo(''); // a close response without the number

    expect(ok(status)).toBe(true);
    expect(status.ReceiptNumber).toBe('');
    expect(codes(status, 'warning')).toEqual(['W011']);
    expect(status.Messages[0].Text).toMatch(/Do not print the sale again/);
  });

  it('leaves a healthy close exactly as before: no warnings', async () => {
    const { printer } = fp700x();
    const status = await printer.printReceipt(SALE());

    expect(status.Ok).toBe(true);
    expect(status.Messages).toEqual([]);
    expect(status.ReceiptNumber).toBe('12939');
    expect(status.ReceiptDateTime).toEqual(new Date(2026, 11, 24, 13, 2, 55));
  });

  it('still fails a sale whose close the device really refused', async () => {
    const { printer, sent } = fp700x();
    const refused = printer._sendCommand.getMockImplementation();
    printer._sendCommand.mockImplementation(async (cmd, args) => {
      if (cmd === 0x38) throw rejection(0x38, '-111018\t'); // negative result: not closed
      return refused(cmd, args);
    });
    const status = await printer.printReceipt(SALE());

    expect(status.Ok).toBe(false);
    expect(codes(status, 'error')).toEqual(['E100']);
    expect(sent).toContain(0x3c);
  });
});

describe('ZFP: a read after the receipt closed', () => {
  it('reports the receipt as printed when its QR data cannot be read', async () => {
    const printer = new BgZfpFiscalPrinter({ write: async () => {}, read: async () => Buffer.alloc(0), descriptor: 'test' }, null);
    printer.info = Object.assign(printer.info || {}, { FiscalMemorySerialNumber: '50163145' });
    vi.spyOn(printer, '_sendCommand').mockRejectedValue(new Error('E301 End of paper'));
    const status = await printer._getLastReceiptInfo();

    expect(ok(status)).toBe(true);
    expect(status.FiscalMemorySerialNumber).toBe('50163145');
    expect(status.ReceiptDateTime).toBeInstanceOf(Date);
    expect(codes(status, 'warning')).toEqual(['W011']);
  });
});

describe('the till\'s retry after the Ruse paper change', () => {
  let dir;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-closed-')); });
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

  const run = (c, printer, taskId) =>
    c.runAsync(new PrintJob({ printer, action: PrintJobAction.Receipt, document: SALE(), taskId, asyncTimeout: 2000 }));

  // plana_pos_fiscal fiscal_service.js: ok only on a positive status.ok === true.
  function tillReads(result) {
    const r = toCamelCase(result);
    const status = r.deviceStatus || r;
    return {
      ok: !r.error && status.ok === true,
      warnings: (status.messages || []).filter((m) => m.type === 'warning').map((m) => m.code),
      receiptNumber: (r.receiptInfo || r).receiptNumber,
    };
  }

  it('gets receipt 12939 the first time, and its answer again (W801) instead of receipt 12940', async () => {
    const c = controller();
    const { printer, sent, changePaper } = fp700x({ paperOutAtClose: true });
    const task = 'cmVjZWlwdC9wb3Mub3JkZXIvZTRjMDEzN2UtYjRkZC00NTZjLWFlM2UtZWFkYWJlNmU5ZjFh';

    const first = tillReads(await run(c, printer, task));
    expect(first.ok).toBe(true);
    expect(first.receiptNumber).toBe('12939');
    expect(first.warnings).toEqual(['W010']);

    // Even a till that retries anyway (paper changed, new task id) prints nothing.
    changePaper();
    const closes = sent.filter((cmd) => cmd === 0x38).length;
    const again = tillReads(await run(c, printer, `${task}L0Ux`));
    expect(again.ok).toBe(true);
    expect(again.receiptNumber).toBe('12939');
    expect(again.warnings).toEqual(['W010', 'W801']);
    expect(sent.filter((cmd) => cmd === 0x38).length).toBe(closes);
    expect(sent.filter((cmd) => cmd === 0x30).length).toBe(1);
  });
});
