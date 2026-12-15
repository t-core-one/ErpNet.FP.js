import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import printersRouter from '../../src/Routes/printers.js';
import { toCamelCase } from '../../src/Helpers/camelCase.js';
import { ServiceController } from '../../src/Service/ServiceController.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { Provider } from '../../src/Provider/Provider.js';
import { TcpTransport } from '../../src/Transports/TcpTransport.js';
import { BgEltradeIslFiscalPrinterDriver } from '../../src/Drivers/BgEltrade/BgEltradeIslFiscalPrinter.js';
import { createEltradeEmulator } from '../../tools/eltrade-emulator.js';

// End to end over HTTP and TCP: the printers API, the job queue, the bg.ed.isl
// driver and a TCP transport, talking to the Eltrade emulator — the path a
// request from Odoo takes, with the emulator where the device would be. The
// printer is configured under its serial in upper case and addressed the way
// the .NET server's clients do, in lower case.

const SERIAL = 'ED999999';
const FM = '44999999';
const ID = SERIAL.toLowerCase();

class TestService extends ServiceController {
  setupProvider() {
    this._provider = new Provider(this._configOptions)
      .register(new BgEltradeIslFiscalPrinterDriver(), new TcpTransport());
  }
}

let emu;
let device;
let api;
let service;
let usnDir;
const savedAdminToken = process.env.USN_ADMIN_TOKEN;

beforeAll(async () => {
  delete process.env.USN_ADMIN_TOKEN;
  // The device paces SYNs as a real one does, so slow commands go through
  // the driver's busy-wait.
  emu = createEltradeEmulator({ log: false, serial: SERIAL, fm: FM, synChunks: 3, synIntervalMs: 20, startCash: 100 });
  device = emu.device;
  const port = await emu.listen(0, '127.0.0.1');

  usnDir = fs.mkdtempSync(path.join(os.tmpdir(), 'eltrade-usn-'));
  const options = new ServiceOptions();
  options.AutoDetect = false;
  options.UsnStatePath = path.join(usnDir, 'usn-state.json');
  options.Printers = { [SERIAL]: { Uri: `bg.ed.isl://127.0.0.1:${port}` } };
  service = new TestService(options);
  await service.setup();

  const app = express();
  app.use(express.json());
  app.use((req, res, next) => {
    const orig = res.json.bind(res);
    res.json = (data) => orig(toCamelCase(data));
    next();
  });
  app.locals.service = service;
  app.use('/printers', printersRouter);
  api = request(app);
});

afterAll(async () => {
  await emu.close();
  fs.rmSync(usnDir, { recursive: true, force: true });
  if (savedAdminToken !== undefined) process.env.USN_ADMIN_TOKEN = savedAdminToken;
});

async function nextUsn(key) {
  const res = await api.post(`/printers/${ID}/usn`).send({ operatorCode: '0001', idempotencyKey: key });
  expect(res.status).toBe(200);
  return res.body.uniqueSaleNumber;
}

const coffee = (qty = 1) => ({ type: 'sale', text: 'Кафе', quantity: qty, unitPrice: 2.5, taxGroup: 2 });

describe('Eltrade over HTTP — discovery', () => {
  it('lists the device and finds it by its lower-case id', async () => {
    const list = await api.get('/printers');
    expect(Object.keys(list.body)).toEqual([SERIAL]);
    const res = await api.get(`/printers/${ID}`);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      serialNumber: SERIAL, fiscalMemorySerialNumber: FM, manufacturer: 'Eltrade',
      itemTextMaxLength: 30, commentTextMaxLength: 46, supportsSubTotalAmountModifiers: true,
    });
  });

  it('reports a healthy device', async () => {
    const res = await api.get(`/printers/${ID}/status`);
    expect(res.body.ok).toBe(true);
    expect(res.body.deviceDateTime).toBeTruthy();
  });
});

describe('Eltrade over HTTP — sale and storno with a УНП minted by this server', () => {
  let sold;

  it('initialises the device\'s УНП counter', async () => {
    const res = await api.post(`/printers/${ID}/usn/init`).send({ startSequence: 0 });
    expect(res.status).toBe(200);
  });

  it('prints a receipt', async () => {
    const usn = await nextUsn('order-1');
    expect(usn).toBe(`${SERIAL}-0001-0000001`);
    const res = await api.post(`/printers/${ID}/receipt`).send({
      uniqueSaleNumber: usn,
      operator: 'Мария',
      items: [coffee(2), { type: 'footer-comment', text: 'Благодарим!' }],
      payments: [{ paymentType: 'cash', amount: 10 }, { paymentType: 'change', amount: -5 }],
    });
    expect(res.body.ok).toBe(true);
    expect(res.body.receiptNumber).toMatch(/^\d{7}$/);
    expect(res.body.fiscalMemorySerialNumber).toBe(FM);
    expect(res.body.receiptAmount).toBeCloseTo(5, 2);
    sold = { number: res.body.receiptNumber, at: res.body.receiptDateTime };

    const printed = device.receipts.at(-1);
    expect(printed).toMatchObject({ kind: 'sale', unp: usn, operator: 'Мария', subtotal: 5, change: 5 });
  });

  it('prints its storno, refunded in cash', async () => {
    const usn = await nextUsn('refund-1');
    const res = await api.post(`/printers/${ID}/reversalreceipt`).send({
      uniqueSaleNumber: usn,
      reason: 'refund',
      receiptNumber: sold.number,
      receiptDateTime: sold.at,
      fiscalMemorySerialNumber: FM,
      items: [coffee(1)],
      payments: [{ paymentType: 'card', amount: 2.5 }],
    });
    expect(res.body.ok).toBe(true);
    expect(res.body.messages.map((m) => m.code)).toContain('W302');
    const storno = device.receipts.at(-1);
    expect(storno.kind).toBe('storno');
    expect(storno.storno).toMatchObject({ fm: FM, reason: 'R', number: sold.number });
    expect(storno.storno.time).toMatch(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}$/);
    expect(storno.payments).toEqual([{ mode: 'P', amount: 2.5 }]);
  });

  it('refuses an underpaid receipt and leaves nothing open', async () => {
    const before = device.receipts.length;
    const res = await api.post(`/printers/${ID}/receipt`).send({
      uniqueSaleNumber: await nextUsn('order-2'),
      items: [coffee(1)],
      payments: [{ paymentType: 'card', amount: 2.49 }],
    });
    expect(res.body.ok).toBe(false);
    expect(res.body.messages[0].code).toBe('E403');
    expect(device.receipt).toBe(null);
    expect(device.receipts.length).toBe(before);
  });

  it('prints exactly once through a NAK and a damaged answer', async () => {
    const before = device.receipts.length;
    device.inject.nak = 1;
    device.inject.garble = 1;
    const res = await api.post(`/printers/${ID}/receipt`).send({
      uniqueSaleNumber: await nextUsn('order-3'),
      items: [coffee(1)],
      payments: [{ paymentType: 'card', amount: 2.5 }],
    });
    expect(res.body.ok).toBe(true);
    expect(device.receipts.length).toBe(before + 1);
  });
});

describe('Eltrade over HTTP — cash, reports, faults', () => {
  it('deposit and withdraw move the cash the device reports', async () => {
    const start = (await api.get(`/printers/${ID}/cash`)).body.amount;
    expect((await api.post(`/printers/${ID}/deposit`).send({ amount: 50 })).body.ok).toBe(true);
    expect((await api.post(`/printers/${ID}/withdraw`).send({ amount: 20 })).body.ok).toBe(true);
    expect((await api.get(`/printers/${ID}/cash`)).body.amount).toBeCloseTo(start + 30, 2);
    const tooMuch = await api.post(`/printers/${ID}/withdraw`).send({ amount: 100000 });
    expect(tooMuch.body.ok).toBe(false);
  });

  it('prints a duplicate, an X and a Z report', async () => {
    for (const action of ['duplicate', 'xreport', 'zreport']) {
      const res = await api.post(`/printers/${ID}/${action}`).send({});
      expect(res.body.ok, action).toBe(true);
    }
    expect(device.reports.map((r) => r.type)).toEqual(['X', 'Z']);
  });

  it('no paper: status and receipts fail with E301, then recover', async () => {
    device.fault = { paper: true };
    const status = await api.get(`/printers/${ID}/status`);
    expect(status.body.ok).toBe(false);
    expect(status.body.messages.map((m) => m.code)).toContain('E301');
    const receipt = await api.post(`/printers/${ID}/receipt`).send({
      uniqueSaleNumber: await nextUsn('order-4'), items: [coffee(1)],
    });
    expect(receipt.body.ok).toBe(false);
    device.fault = null;
    expect((await api.get(`/printers/${ID}/status`)).body.ok).toBe(true);
  });

  it('reset finishes a receipt left open after payment', async () => {
    // An interrupted job, sent past the queue: opened, sold, part paid.
    const printer = service.printers[SERIAL];
    await printer._sendCommand(0x90, `Operator,${await nextUsn('order-5')}`);
    await printer._sendCommand(0x31, 'X\tБ5.00');
    await printer._sendCommand(0x35, '\tL2.00');
    expect(device.receipt).not.toBe(null);

    const res = await api.post(`/printers/${ID}/reset`).send({});
    expect(res.body.ok).toBe(true);
    expect(device.receipt).toBe(null);
    expect(device.receipts.at(-1).payments).toEqual([{ mode: 'L', amount: 2 }, { mode: 'P', amount: 3 }]);
  });
});
