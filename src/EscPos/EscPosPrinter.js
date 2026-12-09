import fs from 'fs';
import { SerialPort } from 'serialport';
import logger from '../logger.js';

/**
 * Pass-through for plain ESC/POS receipt printers (e.g. Datecs EP-2000) attached
 * to this box: kitchen tickets and pre-bills, never fiscal documents.
 *
 * The service does not build ESC/POS itself. A client sends the finished bytes
 * and this writes them to the configured port, one job at a time per printer.
 *
 * Every job is followed by ESC v (transmit status, one byte). The printer handles
 * commands in order, so its answer arrives only after it has taken everything in
 * front of it: that byte is the delivery receipt. It also replaces tcdrain(),
 * which blocks a libuv worker thread for as long as the printer holds the line
 * with XOFF (paper out, cover open) and cannot be cancelled.
 */

export const DEFAULT_ESCPOS_BAUD_RATE = 115200;
export const MAX_ESCPOS_JOB_BYTES = 256 * 1024;

const ESC_V = Buffer.from([0x1b, 0x76]);
const ID_PATTERN = /^[A-Za-z0-9_.-]{1,64}$/;

/**
 * Read the EscPosPrinters block whatever casing it arrives in:
 *   { "kitchen": { "Port": "/dev/serial/by-path/...", "BaudRate": 115200 } }
 * A bare string is taken as the port. Unusable entries are skipped with a warning
 * rather than failing start-up: the fiscal printers must come up regardless.
 */
export function normalizeEscPosPrinters(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [id, cfg] of Object.entries(raw)) {
    if (!ID_PATTERN.test(id)) {
      logger.warn(`EscPosPrinters: skipping "${id}": ids may use letters, digits, "-", "_" and "." only`);
      continue;
    }
    const entry = typeof cfg === 'string' ? { Port: cfg } : cfg;
    const port = entry && typeof entry === 'object'
      ? [entry.Port, entry.port].find((v) => typeof v === 'string' && v.trim())
      : undefined;
    if (!port) {
      logger.warn(`EscPosPrinters: skipping "${id}": no Port`);
      continue;
    }
    const baud = Number(entry.BaudRate ?? entry.baudRate);
    out[id] = {
      Port: port.trim(),
      BaudRate: Number.isInteger(baud) && baud > 0 ? baud : DEFAULT_ESCPOS_BAUD_RATE,
    };
  }
  return out;
}

/**
 * Ports fiscal-printer detection must never probe. Detection writes ISL frames,
 * which an ESC/POS printer prints as garbage. Configs name stable
 * /dev/serial/by-path links while detection sees /dev/ttyACM0 and the like, so
 * both spellings are returned; the link is resolved at call time because the
 * kernel name changes with plug order.
 */
export function escPosPortsToExclude(printers) {
  const ports = new Set();
  for (const { Port } of Object.values(printers || {})) {
    ports.add(Port);
    try {
      ports.add(fs.realpathSync(Port));
    } catch {
      // Not plugged in right now; nothing to resolve.
    }
  }
  return [...ports];
}

/** The ESC v byte, as documented for the Datecs EP-700/EP-2000. */
export function decodeEscPosStatus(byte) {
  const flags = {
    noPaperInPresenter: Boolean(byte & 0x02),
    paperOutOrCoverOpen: Boolean(byte & 0x04),
    headOverheated: Boolean(byte & 0x08),
    cutterBlocked: Boolean(byte & 0x20),
    paperNearEnd: Boolean(byte & 0x40),
  };
  const words = [];
  if (flags.paperOutOrCoverOpen) words.push('no paper or cover open');
  if (flags.headOverheated) words.push('print head overheated');
  if (flags.cutterBlocked) words.push('auto-cutter blocked');
  if (flags.paperNearEnd) words.push('paper near end');
  if (flags.noPaperInPresenter) words.push('no paper in presenter');
  return {
    byte,
    // Near end and presenter are warnings: the printer keeps printing.
    ready: (byte & 0x2c) === 0,
    message: words.length ? words.join(', ') : 'ready',
    flags,
  };
}

export class EscPosError extends Error {
  constructor(message, { delivered = false } = {}) {
    super(message);
    this.name = 'EscPosError';
    // True when the bytes left this box but the printer never confirmed them:
    // they may still print once the printer recovers.
    this.delivered = delivered;
  }
}

function openSerialPort(path, baudRate) {
  // xon: the printer's default flow control is Xon/Xoff, and IXON makes the
  // kernel pause our output on its XOFF. Nothing else on the line uses 0x11/0x13:
  // the status byte has bits 0 and 4 permanently clear.
  const port = new SerialPort({ path, baudRate, autoOpen: false, xon: true, xoff: false, rtscts: false });
  return new Promise((resolve, reject) => port.open((err) => (err ? reject(err) : resolve(port))));
}

function describeOpenError(err, path) {
  if (err && /ENOENT|No such file/i.test(err.message)) return `${path} does not exist: printer unplugged or switched off`;
  if (err && /lock|EBUSY|EACCES|Permission/i.test(err.message)) return `${path} is in use or not accessible: ${err.message}`;
  return `cannot open ${path}: ${err ? err.message : 'unknown error'}`;
}

export class EscPosPrinter {
  /**
   * @param {string} id
   * @param {{Port: string, BaudRate: number}} config
   * @param {object} [deps] test seams: openPort(path, baud) → SerialPort-like,
   *   and the timeouts in milliseconds.
   */
  constructor(id, config, {
    openPort = openSerialPort,
    statusTimeoutMs = 1500,
    jobTimeoutMs = 20000,
    quietMs = 60,
  } = {}) {
    this.id = id;
    this.port = config.Port;
    this.baudRate = config.BaudRate || DEFAULT_ESCPOS_BAUD_RATE;
    this._openPort = openPort;
    this._statusTimeoutMs = statusTimeoutMs;
    this._jobTimeoutMs = jobTimeoutMs;
    this._quietMs = quietMs;
    this._chain = Promise.resolve();
  }

  get info() {
    return { id: this.id, port: this.port, baudRate: this.baudRate, present: fs.existsSync(this.port) };
  }

  /** Send a finished ESC/POS job; resolves with the printer's status after it. */
  print(data) {
    if (!data || !data.length) return Promise.reject(new EscPosError('empty job'));
    return this._exclusive(() => this._exchange(Buffer.concat([Buffer.from(data), ESC_V]), this._jobTimeoutMs));
  }

  status() {
    return this._exclusive(() => this._exchange(ESC_V, this._statusTimeoutMs));
  }

  // One exchange at a time per printer, so two jobs never interleave on the
  // wire and a status request never lands in the middle of a ticket.
  _exclusive(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => {});
    return run;
  }

  async _exchange(bytes, timeoutMs) {
    let port;
    try {
      port = await this._openPort(this.port, this.baudRate);
    } catch (e) {
      throw new EscPosError(describeOpenError(e, this.port));
    }
    let written = false;
    try {
      const byte = await new Promise((resolve, reject) => {
        let last = null;
        let quiet = null;
        const timer = setTimeout(() => {
          clearTimeout(quiet);
          if (last !== null) { resolve(last); return; }
          reject(new EscPosError(written
            ? `no answer within ${timeoutMs / 1000} s after the data was sent: the printer may be off, `
              + 'out of paper or open, and may still print it once that is fixed'
            : `the printer did not take the data within ${timeoutMs / 1000} s: it is holding the line `
              + '(XOFF), usually because it is out of paper or its cover is open', { delivered: written }));
        }, timeoutMs);
        // A job may contain its own status requests; ours is the last answer,
        // so wait for the line to go quiet and keep the final byte.
        port.on('data', (chunk) => {
          if (!chunk || !chunk.length) return;
          last = chunk[chunk.length - 1];
          clearTimeout(quiet);
          quiet = setTimeout(() => { clearTimeout(timer); resolve(last); }, this._quietMs);
        });
        port.on('error', (err) => { clearTimeout(timer); clearTimeout(quiet); reject(new EscPosError(err.message, { delivered: written })); });
        port.on('close', () => { clearTimeout(timer); clearTimeout(quiet); reject(new EscPosError(`${this.port} went away during the job`, { delivered: written })); });
        port.write(bytes, (err) => {
          if (err) { clearTimeout(timer); reject(new EscPosError(err.message)); return; }
          written = true;
        });
      });
      return decodeEscPosStatus(byte);
    } catch (e) {
      // Drop whatever is still queued: otherwise close() waits for the kernel to
      // drain it, which never happens while the printer says XOFF.
      await new Promise((resolve) => (port.isOpen ? port.flush(() => resolve()) : resolve()));
      throw e;
    } finally {
      port.removeAllListeners('close');
      await new Promise((resolve) => (port.isOpen ? port.close(() => resolve()) : resolve()));
    }
  }
}

export class EscPosService {
  constructor(rawConfig, deps) {
    this._printers = new Map(
      Object.entries(normalizeEscPosPrinters(rawConfig)).map(([id, cfg]) => [id, new EscPosPrinter(id, cfg, deps)]),
    );
  }

  list() {
    return [...this._printers.values()].map((p) => p.info);
  }

  get(id) {
    return this._printers.get(id);
  }

  async print(id, data) {
    const printer = this._printers.get(id);
    const t0 = Date.now();
    try {
      const status = await printer.print(data);
      logger.info(`ESC/POS ${id}: ${data.length} bytes printed in ${Date.now() - t0} ms, status 0x${status.byte.toString(16).padStart(2, '0')} (${status.message})`);
      return status;
    } catch (e) {
      logger.warn(`ESC/POS ${id}: ${data.length} bytes failed after ${Date.now() - t0} ms: ${e.message}`);
      throw e;
    }
  }
}
