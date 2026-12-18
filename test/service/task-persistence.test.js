import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { ServiceController, TASK_RESULT_TTL_MS } from '../../src/Service/ServiceController.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { PrintJob, PrintJobAction } from '../../src/Service/PrintJob.js';
import { TaskStatus } from '../../src/Service/TaskStatus.js';
import { DeviceStatus, DeviceStatusWithReceiptInfo } from '../../src/Core/DeviceStatus.js';
import { toCamelCase } from '../../src/Helpers/camelCase.js';

/**
 * Finished fiscal-document tasks survive a restart.
 *
 * 7g.wine, Мечка, 18.12.2026: the task table lived only in memory. The Pi lost
 * power a few minutes after a receipt printed; after the restart taskinfo
 * answered "unknown" for that receipt's task, which is the answer that makes
 * the till send the document again. Here a "restart" is a second controller on
 * the same state directory, as the service builds it at start-up.
 */

let dir;
beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'fp-tasks-')); });
afterEach(() => { fs.rmSync(dir, { recursive: true, force: true }); });

function controller() {
  const opts = Object.assign(new ServiceOptions(), {
    UsnStatePath: path.join(dir, 'usn-state.json'),
    TaskStatePath: path.join(dir, 'task-results.json'),
  });
  return new ServiceController(opts);
}

function restarted() {
  const c = controller();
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

const sale = (usn = 'DT408090-0020-0001035') => ({
  UniqueSaleNumber: usn,
  Items: [{ Type: 'sale', Text: 'ЧЕРВЕНО ВИНО 1 л', Quantity: 11, UnitPrice: 2.8, TaxGroup: 2 }],
  Payments: [{ Amount: 30.8, PaymentType: 'cash' }],
});

function receiptJob(printer, taskId, document = sale()) {
  return new PrintJob({ printer, action: PrintJobAction.Receipt, document, taskId, asyncTimeout: 2000 });
}

// What the till actually receives: the HTTP layer camelCases the result.
const wire = (info) => JSON.parse(JSON.stringify(toCamelCase(info)));

describe('fiscal document tasks are kept across a restart', () => {
  it('a printed receipt is still "finished" after a restart, with the same answer, and is not printed again', async () => {
    const printer = { printReceipt: vi.fn(async () => printed('0015619', 30.8)) };
    const before = controller();
    await before.runAsync(receiptJob(printer, 'T1'));
    const answerBefore = wire(before.getTaskInfo('T1'));
    expect(answerBefore.taskStatus).toBe(TaskStatus.Finished);

    const after = restarted();
    expect(wire(after.getTaskInfo('T1'))).toEqual(answerBefore);

    const again = { printReceipt: vi.fn(async () => printed('0015620', 30.8)) };
    expect(await after.runAsync(receiptJob(again, 'T1'))).toEqual({ taskId: 'T1' });
    await after._processQueue();
    expect(again.printReceipt).not.toHaveBeenCalled();
    expect(printer.printReceipt).toHaveBeenCalledOnce();
  });

  it('keeps deposits, withdrawals and service receipts too, but not read-only jobs', async () => {
    const ok = () => new DeviceStatus();
    const printer = {
      printMoneyDeposit: vi.fn(async () => ok()),
      printMoneyWithdraw: vi.fn(async () => ok()),
      printServiceReceipt: vi.fn(async () => ok()),
      checkStatus: vi.fn(async () => ok()),
    };
    const c = controller();
    const run = (action, taskId, document = null) =>
      c.runAsync(new PrintJob({ printer, action, document, taskId, asyncTimeout: 2000 }));
    await run(PrintJobAction.Deposit, 'deposit/pos.session/488/O0', { Amount: 52.9 });
    await run(PrintJobAction.Withdraw, 'w1:cash', { Amount: 198.16 });
    await run(PrintJobAction.ServiceReceipt, 'w1:voucher', { Lines: ['РКО 02000042'] });
    await run(PrintJobAction.Status, 'status-1');

    const after = restarted();
    expect(after.getTaskInfo('deposit/pos.session/488/O0').taskStatus).toBe(TaskStatus.Finished);
    expect(after.getTaskInfo('w1:cash').taskStatus).toBe(TaskStatus.Finished);
    expect(after.getTaskInfo('w1:voucher').taskStatus).toBe(TaskStatus.Finished);
    expect(after.getTaskInfo('status-1').taskStatus).toBe(TaskStatus.Unknown);

    const file = JSON.parse(fs.readFileSync(path.join(dir, 'task-results.json'), 'utf8'));
    expect(file.tasks['deposit/pos.session/488/O0']).toMatchObject({ kind: 'cash deposit', amount: 52.9 });
  });

  it('stores a summary with each task: kind, УНП, amount, receipt number', async () => {
    const printer = { printReceipt: vi.fn(async () => printed('0015619', 30.8)) };
    await controller().runAsync(receiptJob(printer, 'T1'));
    const file = JSON.parse(fs.readFileSync(path.join(dir, 'task-results.json'), 'utf8'));
    expect(file.tasks.T1).toMatchObject({
      kind: 'receipt', usn: 'DT408090-0020-0001035', amount: 30.8, receiptNumber: '0015619', status: 'finished',
    });
  });

  it('does not bring back results older than the retention window', async () => {
    const printer = { printReceipt: vi.fn(async () => printed('0015619', 30.8)) };
    await controller().runAsync(receiptJob(printer, 'T1'));
    const p = path.join(dir, 'task-results.json');
    const file = JSON.parse(fs.readFileSync(p, 'utf8'));
    file.tasks.T1.finishedAt = Date.now() - TASK_RESULT_TTL_MS - 1000;
    fs.writeFileSync(p, JSON.stringify(file));

    expect(restarted().getTaskInfo('T1').taskStatus).toBe(TaskStatus.Unknown);
  });

  it('is restored first thing in setup(), before printers are connected', async () => {
    const printer = { printReceipt: vi.fn(async () => printed('0015619', 30.8)) };
    await controller().runAsync(receiptJob(printer, 'T1'));
    const c = controller();
    c._configOptions.AutoDetect = false;
    let seenAtConnect = null;
    c.setupProvider = () => {
      seenAtConnect = c.getTaskInfo('T1').taskStatus;
      c._provider = { connect: async () => null };
    };
    await c.setup();
    expect(seenAtConnect).toBe(TaskStatus.Finished);
  });

  it('starts with an empty table when the file is unreadable, and keeps the file aside', () => {
    fs.writeFileSync(path.join(dir, 'task-results.json'), '{ not json');
    const c = restarted();
    expect(c.getTaskInfo('T1').taskStatus).toBe(TaskStatus.Unknown);
    expect(fs.readdirSync(dir).some((f) => f.startsWith('task-results.json.corrupt-'))).toBe(true);
  });
});

describe('a document the restart interrupted is never printed again silently', () => {
  async function interrupted() {
    // The device never answers: the process "dies" while the receipt is printing.
    const printer = { printReceipt: vi.fn(() => new Promise(() => {})) };
    const before = controller();
    const res = await before.runAsync(Object.assign(receiptJob(printer, 'T1'), { asyncTimeout: 50 }));
    expect(res).toEqual({ taskId: 'T1' });
    expect(printer.printReceipt).toHaveBeenCalledOnce();
    return restarted();
  }

  it('answers E802 as a task error (ambiguous: the till keeps the same task id) and prints nothing', async () => {
    const after = await interrupted();
    const info = after.getTaskInfo('T1');
    expect(info.taskStatus).toBe(TaskStatus.Finished);
    expect(info.result.error).toMatch(/^E802: The print server restarted while this receipt was being printed/);

    const again = { printReceipt: vi.fn(async () => printed('0015620', 30.8)) };
    await after.runAsync(receiptJob(again, 'T1'));
    await after._processQueue();
    expect(again.printReceipt).not.toHaveBeenCalled();
  });

  it('releases the task when the hold ends, so the sale is not stuck for good', async () => {
    const after = await interrupted();
    after._tasks.T1.finishedAt = Date.now() - TASK_RESULT_TTL_MS - 1000;
    expect(after.getTaskInfo('T1').taskStatus).toBe(TaskStatus.Unknown);

    const again = { printReceipt: vi.fn(async () => printed('0015620', 30.8)) };
    const res = await after.runAsync(receiptJob(again, 'T1'));
    expect(again.printReceipt).toHaveBeenCalledOnce();
    expect(res.ReceiptNumber).toBe('0015620');
  });

  it('an enqueued task that never reached the device is simply unknown after a restart', async () => {
    const before = controller();
    before._isProcessing = true; // the queue is busy: T2 waits behind another job
    const printer = { printReceipt: vi.fn(async () => printed('0015619', 30.8)) };
    await before.runAsync(Object.assign(receiptJob(printer, 'T2'), { asyncTimeout: 20 }));
    expect(printer.printReceipt).not.toHaveBeenCalled();

    expect(restarted().getTaskInfo('T2').taskStatus).toBe(TaskStatus.Unknown);
  });
});
