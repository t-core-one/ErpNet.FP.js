import { describe, it, expect, vi } from 'vitest';
import request from 'supertest';
import express from 'express';
import printersRouter, { resolvePrinterId } from '../../src/Routes/printers.js';
import { DeviceStatusWithReceiptInfo } from '../../src/Core/DeviceStatus.js';

// The .NET server names a detected printer by its lower-cased serial
// (ed342268) and POS configurations carry that id; this server stores the
// serial as reported (ED342268). Lookups must find it either way, without
// renaming any stored id.

function app(service) {
  const a = express();
  a.use(express.json());
  a.locals.service = service;
  a.use('/printers', printersRouter);
  return a;
}

function service(printers) {
  const infos = Object.fromEntries(Object.keys(printers).map((id) => [id, { SerialNumber: id.toUpperCase() }]));
  return {
    isReady: true,
    printers,
    printersInfo: infos,
    runAsync: vi.fn(async (job) => {
      const s = new DeviceStatusWithReceiptInfo();
      s.ReceiptNumber = job.printer.name;
      return s;
    }),
  };
}

describe('resolvePrinterId', () => {
  const svc = service({ ED342268: { name: 'eltrade' }, dt970048: { name: 'datecs' } });

  it('keeps an exact id', () => {
    expect(resolvePrinterId(svc, 'ED342268')).toBe('ED342268');
    expect(resolvePrinterId(svc, 'dt970048')).toBe('dt970048');
  });

  it('maps another casing to the stored id', () => {
    expect(resolvePrinterId(svc, 'ed342268')).toBe('ED342268');
    expect(resolvePrinterId(svc, 'DT970048')).toBe('dt970048');
    expect(resolvePrinterId(svc, 'Ed342268')).toBe('ED342268');
  });

  it('leaves an unknown id alone', () => {
    expect(resolvePrinterId(svc, 'zz000000')).toBe('zz000000');
  });

  it('prefers the exact id when two stored ids differ only in case', () => {
    const both = service({ ab123456: { name: 'lower' }, AB123456: { name: 'upper' } });
    expect(resolvePrinterId(both, 'ab123456')).toBe('ab123456');
    expect(resolvePrinterId(both, 'AB123456')).toBe('AB123456');
    // Ambiguous: no guess, the request 404s as it did before.
    expect(resolvePrinterId(both, 'Ab123456')).toBe('Ab123456');
  });

  it('copes with a service that has no printers yet', () => {
    expect(resolvePrinterId({ isReady: false }, 'ed342268')).toBe('ed342268');
    expect(resolvePrinterId(undefined, 'ed342268')).toBe('ed342268');
  });
});

describe('printer routes match the id case-insensitively', () => {
  const svc = service({ ED342268: { name: 'eltrade' }, dt970048: { name: 'datecs' } });

  it('GET /printers/:id finds a printer stored upper-case by its lower-case id', async () => {
    const res = await request(app(svc)).get('/printers/ed342268');
    expect(res.status).toBe(200);
    expect(res.body.SerialNumber).toBe('ED342268');
  });

  it('POST /printers/:id/receipt runs on the stored printer', async () => {
    const res = await request(app(svc)).post('/printers/ed342268/receipt').send({});
    expect(res.status).toBe(200);
    expect(res.body.ReceiptNumber).toBe('eltrade');
  });

  it('existing ids keep working unchanged', async () => {
    expect((await request(app(svc)).get('/printers/ED342268')).status).toBe(200);
    const res = await request(app(svc)).post('/printers/dt970048/receipt').send({});
    expect(res.body.ReceiptNumber).toBe('datecs');
  });

  it('an unknown printer is still 404', async () => {
    expect((await request(app(svc)).get('/printers/xx000000')).status).toBe(404);
    expect((await request(app(svc)).post('/printers/xx000000/receipt').send({})).status).toBe(404);
  });

  it('does not rename stored ids', async () => {
    await request(app(svc)).get('/printers/ed342268');
    expect(Object.keys(svc.printers)).toEqual(['ED342268', 'dt970048']);
  });
});
