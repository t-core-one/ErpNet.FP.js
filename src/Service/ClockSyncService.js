import { execFile } from 'child_process';
import logger from '../logger.js';
import { PrintJob, PrintJobAction } from './PrintJob.js';
import { ClockSyncOptions } from '../Configuration/ServiceOptions.js';

/** First check after start-up: late enough for detection and NTP to settle. */
const STARTUP_DELAY_MS = 5 * 60 * 1000;
/** Long enough for a Z report to finish ahead of us in the queue. */
const JOB_TIMEOUT_MS = 120 * 1000;

/**
 * Is this machine's clock set by NTP? true / false, or null when it cannot be
 * told (no systemd, e.g. a developer's laptop or Windows).
 */
export function systemClockSynced() {
  return new Promise((resolve) => {
    execFile('timedatectl', ['show', '-p', 'NTPSynchronized', '--value'], { timeout: 5000 }, (err, stdout) => {
      if (err) return resolve(null);
      const v = String(stdout).trim();
      resolve(v === 'yes' ? true : v === 'no' ? false : null);
    });
  });
}

/** Milliseconds from `now` until the next local `HH:MM` (tomorrow if already past). */
export function msUntilNext(at, now = new Date()) {
  const [h, m] = at.split(':').map((n) => parseInt(n, 10));
  const next = new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, m, 0, 0);
  if (next <= now) next.setDate(next.getDate() + 1);
  return next - now;
}

/**
 * Keeps each fiscal printer's clock on this machine's NTP time.
 *
 * Why: Datecs P/C printers (FP-700, FP-800, FP-2000…) have no daylight-saving
 * handling, so after every switch they print receipts an hour off until
 * someone sets them by hand — at two shops that went unnoticed for six weeks.
 *
 * Safe by construction:
 * - only when this machine's clock is NTP-synchronised; an unsynchronised Pi
 *   (no RTC, booted offline) would otherwise push a wrong time into a fiscal
 *   device, and a fiscal clock set too far forward cannot be set back past the
 *   documents printed meanwhile;
 * - only differences above MaxDriftSeconds, and never above
 *   MaxCorrectionMinutes — those are reported for a person to decide;
 * - every device command goes through the job queue, so it cannot land inside
 *   a receipt;
 * - the device itself refuses a time earlier than its last document. That
 *   refusal is logged and the next check tries again; the daily check runs
 *   before opening, when the last document is the previous evening's.
 */
export class ClockSyncService {
  constructor(serviceController, options, deps = {}) {
    this._serviceController = serviceController;
    this._options = options || new ClockSyncOptions();
    this._isSynced = deps.isSynced || systemClockSynced;
    this._now = deps.now || (() => new Date());
    this._setTimeout = deps.setTimeout || setTimeout;
    this._clearTimeout = deps.clearTimeout || clearTimeout;
    this._timer = null;
    this._running = false;
  }

  start() {
    if (!this._options.Enabled || this._timer) return;
    logger.info(`ClockSync: printer clocks are checked daily at ${this._options.At}`);
    this._schedule(STARTUP_DELAY_MS);
  }

  stop() {
    if (this._timer) {
      this._clearTimeout(this._timer);
      this._timer = null;
    }
  }

  _schedule(ms) {
    this._timer = this._setTimeout(async () => {
      this._timer = null;
      try {
        await this.runOnce();
      } catch (e) {
        logger.error(`ClockSync: check failed: ${e.message}`);
      }
      this._schedule(msUntilNext(this._options.At, this._now()));
    }, ms);
    if (this._timer && typeof this._timer.unref === 'function') this._timer.unref();
  }

  /** Check every printer once. Returns one outcome per printer id (for tests and logs). */
  async runOnce() {
    if (this._running || !this._serviceController.isReady) return {};
    this._running = true;
    try {
      const printers = Object.entries(this._serviceController.printers || {});
      if (printers.length === 0) return {};
      const synced = await this._isSynced();
      if (synced !== true) {
        logger.warn(`ClockSync: this machine's clock is ${synced === false ? 'not NTP-synchronised' : 'of unknown accuracy (no timedatectl)'}; printer clocks left as they are`);
        return Object.fromEntries(printers.map(([id]) => [id, 'skipped: system clock not synchronised']));
      }
      const outcomes = {};
      for (const [id, printer] of printers) {
        outcomes[id] = await this._checkPrinter(id, printer);
      }
      return outcomes;
    } finally {
      this._running = false;
    }
  }

  async _checkPrinter(id, printer) {
    const status = await this._serviceController.runAsync(new PrintJob({
      printer, action: PrintJobAction.Status, document: null, asyncTimeout: JOB_TIMEOUT_MS,
    }));
    const raw = status && (status.DeviceDateTime ?? status.deviceDateTime);
    const deviceTime = raw ? new Date(raw) : null;
    if (!deviceTime || Number.isNaN(deviceTime.getTime())) {
      return 'skipped: the printer did not report its time';
    }
    const driftS = Math.round((deviceTime - this._now()) / 1000);
    if (Math.abs(driftS) <= this._options.MaxDriftSeconds) {
      logger.info(`ClockSync: printer ${id} clock ok (${fmtDrift(driftS)})`);
      return `ok (${fmtDrift(driftS)})`;
    }
    if (Math.abs(driftS) > this._options.MaxCorrectionMinutes * 60) {
      logger.error(`ClockSync: printer ${id} clock is ${fmtDrift(driftS)} off — too far to correct automatically. `
        + 'Check this machine\'s time and the printer\'s, then set the printer by hand (POST /printers/{id}/datetime).');
      return `not corrected: ${fmtDrift(driftS)} exceeds ${this._options.MaxCorrectionMinutes} min`;
    }

    const result = await this._serviceController.runAsync(new PrintJob({
      printer, action: PrintJobAction.SetDateTime, document: {}, asyncTimeout: JOB_TIMEOUT_MS,
    }));
    const ok = result && (result.Ok ?? result.ok);
    if (ok === true) {
      logger.info(`ClockSync: printer ${id} clock was ${fmtDrift(driftS)} off; set to this machine's time`);
      return `corrected (${fmtDrift(driftS)})`;
    }
    const why = describeFailure(result);
    logger.warn(`ClockSync: printer ${id} clock is ${fmtDrift(driftS)} off and the printer refused the new time (${why}). `
      + 'A printer will not go back past its last document; the next check tries again.');
    return `refused (${fmtDrift(driftS)}): ${why}`;
  }
}

function fmtDrift(s) {
  const sign = s < 0 ? '-' : '+';
  const a = Math.abs(s);
  const h = Math.floor(a / 3600);
  const m = Math.floor((a % 3600) / 60);
  const sec = a % 60;
  return `${sign}${h ? `${h}h` : ''}${h || m ? `${m}m` : ''}${sec}s`;
}

function describeFailure(result) {
  if (!result) return 'no result';
  if (result.error) return result.error;
  if (result.taskId && result.Ok === undefined && result.ok === undefined) return 'did not complete in time';
  const messages = (result.Messages || result.messages || [])
    .filter((m) => m && (m.Type || m.type) === 'error')
    .map((m) => `${m.Code || m.code || ''} ${m.Text || m.text || ''}`.trim());
  return messages.join('; ') || 'device reported a failure';
}
