import { describe, it, expect, vi, afterEach } from 'vitest';
import { EventEmitter } from 'events';
import fs from 'fs';
import os from 'os';
import path from 'path';
import express from 'express';
import request from 'supertest';
import {
  normalizeEscPosPrinters, escPosPortsToExclude, decodeEscPosStatus,
  EscPosPrinter, EscPosService, MAX_ESCPOS_JOB_BYTES,
} from '../../src/EscPos/EscPosPrinter.js';
import escposRouter from '../../src/Routes/escpos.js';
import { ServiceController } from '../../src/Service/ServiceController.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { toCamelCase } from '../../src/Helpers/camelCase.js';

const ESC_V = [0x1b, 0x76];

/**
 * A SerialPort stand-in. `onWrite(bytes, port)` plays the printer: call
 * port.answer(...) to send status bytes back, or leave the write callback
 * pending (holdWrite) to act like a printer holding the line with XOFF.
 */
class FakePort extends EventEmitter {
  constructor(script = {}) {
    super();
    this.isOpen = true;
    this.written = [];
    this.flushed = 0;
    this.closed = false;
    this.script = script;
  }

  write(data, cb) {
    this.written.push(Buffer.from(data));
    if (this.script.holdWrite) return;
    setImmediate(() => {
      cb(null);
      if (this.script.onWrite) this.script.onWrite(Buffer.from(data), this);
    });
  }

  answer(...bytes) {
    setImmediate(() => this.emit('data', Buffer.from(bytes)));
  }

  flush(cb) { this.flushed += 1; setImmediate(cb); }

  close(cb) { this.isOpen = false; this.closed = true; setImmediate(cb); }
}

function printerWith(script, opts = {}) {
  const ports = [];
  const openPort = vi.fn(async () => {
    const p = new FakePort(script);
    ports.push(p);
    return p;
  });
  const printer = new EscPosPrinter('ep', { Port: '/dev/fake-ep', BaudRate: 115200 },
    { openPort, statusTimeoutMs: 200, jobTimeoutMs: 300, quietMs: 10, ...opts });
  return { printer, ports, openPort };
}

describe('normalizeEscPosPrinters', () => {
  it('accepts PascalCase, camelCase and a bare port string', () => {
    expect(normalizeEscPosPrinters({
      kitchen: { Port: '/dev/serial/by-path/a', BaudRate: 9600 },
      bar: { port: '/dev/serial/by-path/b', baudRate: '19200' },
      hot: '/dev/ttyACM0',
    })).toEqual({
      kitchen: { Port: '/dev/serial/by-path/a', BaudRate: 9600 },
      bar: { Port: '/dev/serial/by-path/b', BaudRate: 19200 },
      hot: { Port: '/dev/ttyACM0', BaudRate: 115200 },
    });
  });

  it('skips entries without a port and ids that would not survive a URL', () => {
    expect(normalizeEscPosPrinters({
      ok: { Port: '/dev/x' },
      noport: { BaudRate: 9600 },
      'bad id/../x': { Port: '/dev/y' },
      blank: { Port: '  ' },
    })).toEqual({ ok: { Port: '/dev/x', BaudRate: 115200 } });
  });

  it('returns an empty map for missing or malformed blocks', () => {
    expect(normalizeEscPosPrinters(undefined)).toEqual({});
    expect(normalizeEscPosPrinters([])).toEqual({});
    expect(normalizeEscPosPrinters('x')).toEqual({});
  });
});

describe('escPosPortsToExclude', () => {
  it('returns the configured link and the device it points to now', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'escpos-'));
    const dev = path.join(dir, 'ttyACM0');
    const link = path.join(dir, 'by-path-link');
    fs.writeFileSync(dev, '');
    fs.symlinkSync(dev, link);
    try {
      const ports = escPosPortsToExclude({ ep: { Port: link, BaudRate: 115200 } });
      expect(ports).toContain(link);
      expect(ports).toContain(fs.realpathSync(dev));
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });

  it('still excludes the configured path when the printer is unplugged', () => {
    expect(escPosPortsToExclude({ ep: { Port: '/dev/serial/by-path/not-there' } }))
      .toEqual(['/dev/serial/by-path/not-there']);
  });
});

describe('fiscal detection never probes an ESC/POS port', () => {
  it('adds ESC/POS ports to the exclusion list handed to the provider', async () => {
    const opts = Object.assign(new ServiceOptions(), {
      ExcludePortList: ['/dev/ttyS0'],
      EscPosPrinters: { ep: { Port: '/dev/serial/by-path/ep', BaudRate: 115200 } },
    });
    const controller = new ServiceController(opts);
    const detectAvailablePrinters = vi.fn().mockResolvedValue({});
    controller._provider = { detectAvailablePrinters };
    await controller.detect();
    const excluded = detectAvailablePrinters.mock.calls[0][0];
    expect(excluded).toContain('/dev/ttyS0');
    expect(excluded).toContain('/dev/serial/by-path/ep');
  });
});

describe('decodeEscPosStatus', () => {
  it('reads 0x00 as ready', () => {
    expect(decodeEscPosStatus(0x00)).toMatchObject({ ready: true, message: 'ready' });
  });

  it('treats paper near end as a warning, not a stop', () => {
    const s = decodeEscPosStatus(0x40);
    expect(s.ready).toBe(true);
    expect(s.flags.paperNearEnd).toBe(true);
    expect(s.message).toBe('paper near end');
  });

  it('treats paper out, a hot head and a blocked cutter as not ready', () => {
    expect(decodeEscPosStatus(0x04).ready).toBe(false);
    expect(decodeEscPosStatus(0x08).ready).toBe(false);
    expect(decodeEscPosStatus(0x20).ready).toBe(false);
    expect(decodeEscPosStatus(0x24).message).toBe('no paper or cover open, auto-cutter blocked');
  });
});

describe('EscPosPrinter', () => {
  afterEach(() => vi.useRealTimers());

  it('sends the job followed by ESC v and reports the answer', async () => {
    const { printer, ports } = printerWith({ onWrite: (_d, p) => p.answer(0x40) });
    const status = await printer.print(Buffer.from('hello\n'));
    expect(status).toMatchObject({ byte: 0x40, ready: true });
    expect([...ports[0].written[0]]).toEqual([...Buffer.from('hello\n'), ...ESC_V]);
    expect(ports[0].closed).toBe(true);
    expect(ports[0].flushed).toBe(0);
  });

  it('takes the last answer when the job asked for status itself', async () => {
    const { printer } = printerWith({
      onWrite: (_d, p) => { p.answer(0x04); setTimeout(() => p.answer(0x00), 2); },
    });
    expect((await printer.print(Buffer.from([...ESC_V, 0x0a]))).byte).toBe(0x00);
  });

  it('reports a printer that holds the line, flushes the queue and closes', async () => {
    const { printer, ports } = printerWith({ holdWrite: true });
    const err = await printer.print(Buffer.from('x')).catch((e) => e);
    expect(err.message).toMatch(/did not take the data/);
    expect(err.delivered).toBe(false);
    expect(ports[0].flushed).toBe(1);
    expect(ports[0].closed).toBe(true);
  });

  it('says so when the data left but the printer never answered', async () => {
    const { printer, ports } = printerWith({});
    const err = await printer.print(Buffer.from('x')).catch((e) => e);
    expect(err.message).toMatch(/no answer/);
    expect(err.delivered).toBe(true);
    expect(ports[0].closed).toBe(true);
  });

  it('explains a missing device', async () => {
    const printer = new EscPosPrinter('ep', { Port: '/dev/gone', BaudRate: 115200 }, {
      openPort: async () => { throw new Error('Error: No such file or directory, cannot open /dev/gone'); },
    });
    await expect(printer.status()).rejects.toThrow(/does not exist: printer unplugged or switched off/);
  });

  it('runs one exchange at a time', async () => {
    const events = [];
    const printer = new EscPosPrinter('ep', { Port: '/dev/fake-ep', BaudRate: 115200 }, {
      quietMs: 10,
      openPort: async () => {
        events.push('open');
        const p = new FakePort({
          onWrite: (d, port) => { events.push(`write ${d.length}`); setTimeout(() => port.answer(0x00), 5); },
        });
        const close = p.close.bind(p);
        p.close = (cb) => { events.push('close'); close(cb); };
        return p;
      },
    });
    await Promise.all([printer.print(Buffer.from('aaaa')), printer.status(), printer.print(Buffer.from('bb'))]);
    expect(events).toEqual([
      'open', 'write 6', 'close',
      'open', 'write 2', 'close',
      'open', 'write 4', 'close',
    ]);
  });

  it('keeps serving after a failed job', async () => {
    let first = true;
    const { printer } = printerWith({
      onWrite: (_d, p) => { if (!first) p.answer(0x00); first = false; },
    });
    await expect(printer.print(Buffer.from('x'))).rejects.toThrow();
    await expect(printer.print(Buffer.from('y'))).resolves.toMatchObject({ byte: 0x00 });
  });

  it('refuses an empty job without touching the port', async () => {
    const { printer, openPort } = printerWith({});
    await expect(printer.print(Buffer.alloc(0))).rejects.toThrow(/empty job/);
    expect(openPort).not.toHaveBeenCalled();
  });
});

describe('/escpos routes', () => {
  function appWith(script) {
    const ports = [];
    const escpos = new EscPosService(
      { Kitchen: { Port: '/dev/fake-kitchen' }, ep: { Port: '/dev/fake-ep', BaudRate: 9600 } },
      {
        openPort: async () => { const p = new FakePort(script); ports.push(p); return p; },
        statusTimeoutMs: 200, jobTimeoutMs: 300, quietMs: 10,
      },
    );
    const app = express();
    app.use(express.json({ limit: '500kb' }));
    // Same response middleware as src/index.js.
    app.use((req, res, next) => {
      const orig = res.json.bind(res);
      res.json = (data) => orig(toCamelCase(data));
      next();
    });
    app.locals.escpos = escpos;
    app.use('/escpos', escposRouter);
    return { app, ports };
  }

  it('lists printers as an array so ids keep their case', async () => {
    const { app } = appWith({});
    const res = await request(app).get('/escpos');
    expect(res.status).toBe(200);
    expect(res.body.map((p) => p.id)).toEqual(['Kitchen', 'ep']);
    expect(res.body[1]).toMatchObject({ port: '/dev/fake-ep', baudRate: 9600, present: false });
  });

  it('prints a raw body and returns the status', async () => {
    const { app, ports } = appWith({ onWrite: (_d, p) => p.answer(0x40) });
    const res = await request(app).post('/escpos/Kitchen/print')
      .set('Content-Type', 'application/octet-stream').send(Buffer.from([0x1b, 0x40, 0x41, 0x0a]));
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, bytes: 4, status: { byte: 0x40, ready: true, message: 'paper near end' } });
    expect([...ports[0].written[0]]).toEqual([0x1b, 0x40, 0x41, 0x0a, ...ESC_V]);
  });

  it('prints a base64 JSON body', async () => {
    const { app, ports } = appWith({ onWrite: (_d, p) => p.answer(0x00) });
    const res = await request(app).post('/escpos/ep/print').send({ data: Buffer.from('AB\n').toString('base64') });
    expect(res.status).toBe(200);
    expect(res.body.bytes).toBe(3);
    expect(ports[0].written[0].subarray(0, 3).toString()).toBe('AB\n');
  });

  it('rejects an empty job', async () => {
    const { app, ports } = appWith({});
    const res = await request(app).post('/escpos/ep/print').set('Content-Type', 'application/octet-stream').send(Buffer.alloc(0));
    expect(res.status).toBe(400);
    expect(res.body.ok).toBe(false);
    expect(ports).toHaveLength(0);
  });

  it('answers 404 for an unknown printer', async () => {
    const { app } = appWith({});
    const res = await request(app).get('/escpos/nope/status');
    expect(res.status).toBe(404);
    expect(res.body.ok).toBe(false);
  });

  it('answers 503 with the reason when the printer fails', async () => {
    const { app } = appWith({ holdWrite: true });
    const res = await request(app).post('/escpos/ep/print').set('Content-Type', 'application/octet-stream').send(Buffer.from('x'));
    expect(res.status).toBe(503);
    expect(res.body).toMatchObject({ ok: false, delivered: false });
    expect(res.body.error).toMatch(/XOFF/);
  });

  it('answers 413 in JSON for an oversize job', async () => {
    const { app, ports } = appWith({});
    const res = await request(app).post('/escpos/ep/print').set('Content-Type', 'application/octet-stream')
      .send(Buffer.alloc(MAX_ESCPOS_JOB_BYTES + 1, 0x41));
    expect(res.status).toBe(413);
    expect(res.body.ok).toBe(false);
    expect(ports).toHaveLength(0);
  });

  it('reads the status', async () => {
    const { app, ports } = appWith({ onWrite: (_d, p) => p.answer(0x00) });
    const res = await request(app).get('/escpos/ep/status');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ ok: true, status: { byte: 0, ready: true } });
    expect([...ports[0].written[0]]).toEqual(ESC_V);
  });
});
