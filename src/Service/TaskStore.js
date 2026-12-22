import fs from 'fs';
import path from 'path';
import logger from '../logger.js';
import { writeFileDurable } from '../Helpers/durableWrite.js';
import { defaultStatePath as defaultUsnStatePath } from './UsnRegister.js';
import { TaskStatus } from './TaskStatus.js';

const STATE_VERSION = 1;

// A task the process died in the middle of. Whether its document reached paper
// cannot be known from here, so it is answered as an AMBIGUOUS failure (a task
// error, not a device rejection): the till keeps the same task id and is shown
// the message again on every retry, instead of printing a second copy.
export const INTERRUPTED_CODE = 'E802';

// Where finished document tasks are kept: next to the УНП state, outside the
// app/deploy dir so a redeploy cannot wipe it. Precedence: explicit config
// (TaskStatePath) > TASK_STATE_PATH env > the УНП state's directory.
export function defaultTaskStatePath(usnStatePath) {
  if (process.env.TASK_STATE_PATH) return process.env.TASK_STATE_PATH;
  return path.join(path.dirname(usnStatePath || defaultUsnStatePath()), 'task-results.json');
}

function hhmmss(ms) {
  const d = new Date(ms);
  return [d.getHours(), d.getMinutes(), d.getSeconds()].map((n) => String(n).padStart(2, '0')).join(':');
}

/**
 * Durable copy of the fiscal-document tasks, so `GET /printers/taskinfo` gives
 * the same answer after a restart as before it.
 *
 * Without it the task table lived only in memory: on 18.12.2026 the Мечка Pi
 * restarted after printing a receipt, the till asked about the receipt's task,
 * was told "unknown", and sent the sale again. Results are kept for the same
 * retention window as in memory (ServiceController's TASK_RESULT_TTL_MS).
 *
 * Unlike the УНП state this file is a cache: if it is unreadable the service
 * starts with an empty table (the corrupt file is kept aside for inspection)
 * rather than refusing to trade. The УНП register's printed-sale guard still
 * stops a second receipt for a sale that printed.
 */
export class TaskStore {
  constructor({ statePath, ttlMs, now = () => Date.now() } = {}) {
    this._statePath = statePath || defaultTaskStatePath();
    this._ttlMs = ttlMs;
    this._now = now;
    this._tasks = {};
  }

  get statePath() {
    return this._statePath;
  }

  /**
   * Read the file and return the tasks to put back in the in-memory table.
   * Expired results are dropped; tasks that were still running become finished
   * with an E802 error result whose retention starts now.
   */
  load() {
    let json = null;
    try {
      json = JSON.parse(fs.readFileSync(this._statePath, 'utf8'));
    } catch (e) {
      if (e.code === 'ENOENT') return {};
      const aside = `${this._statePath}.corrupt-${this._now()}`;
      try {
        fs.renameSync(this._statePath, aside);
      } catch (_) { /* keep going with an empty table */ }
      logger.error(`Task results file ${this._statePath} unreadable (${e.message}); kept as ${aside}, starting empty`);
      return {};
    }
    const now = this._now();
    const restored = {};
    let changed = false;
    for (const [taskId, t] of Object.entries((json && json.tasks) || {})) {
      if (!t || typeof t !== 'object') { changed = true; continue; }
      if (t.status === TaskStatus.Finished) {
        if (!t.finishedAt || now - t.finishedAt > this._ttlMs) { changed = true; continue; }
        restored[taskId] = t;
      } else {
        // Started before the restart and never finished.
        const what = t.kind || 'document';
        const result = {
          error: `${INTERRUPTED_CODE}: The print server restarted while this ${what} was being printed `
            + `(started ${t.startedAt ? hhmmss(t.startedAt) : 'before the restart'}). It may already be on paper: `
            + `check the last receipt on the fiscal device before printing it again. `
            + `This request is held for ${Math.round(this._ttlMs / 60000)} minutes; a retry after that prints it.`,
        };
        restored[taskId] = { ...t, status: TaskStatus.Finished, result, finishedAt: now, interrupted: true };
        logger.warn(`Task ${taskId} (${what}${t.usn ? `, УНП ${t.usn}` : ''}) was interrupted by a restart; `
          + `answering ${INTERRUPTED_CODE} until ${hhmmss(now + this._ttlMs)}`);
        changed = true;
      }
    }
    this._tasks = restored;
    if (changed) this._write();
    return Object.fromEntries(Object.entries(restored).map(([id, t]) => [id, {
      status: TaskStatus.Finished, result: t.result, finishedAt: t.finishedAt,
    }]));
  }

  /** Write-ahead: the document is about to go to the device. */
  recordRunning(taskId, meta) {
    this._tasks[taskId] = { ...meta, status: TaskStatus.Running, startedAt: this._now() };
    this._write();
  }

  /** The device answered: keep the result the client will be given. */
  recordFinished(taskId, meta, result, finishedAt) {
    const prev = this._tasks[taskId] || {};
    this._tasks[taskId] = {
      ...prev,
      ...meta,
      status: TaskStatus.Finished,
      // A plain-JSON copy: exactly what a reload will hand back.
      result: result === undefined ? null : JSON.parse(JSON.stringify(result)),
      finishedAt,
    };
    this._write();
  }

  _sweep() {
    const now = this._now();
    for (const [id, t] of Object.entries(this._tasks)) {
      if (t.status === TaskStatus.Finished && now - (t.finishedAt || 0) > this._ttlMs) {
        delete this._tasks[id];
      }
    }
  }

  _write() {
    this._sweep();
    writeFileDurable(this._statePath, JSON.stringify({ version: STATE_VERSION, tasks: this._tasks }), 'task results');
  }
}
