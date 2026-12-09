import { readFileSync } from 'fs';
import { v4 as uuidv4 } from 'uuid';
import logger from '../logger.js';

const { version: SERVER_VERSION } = JSON.parse(
  readFileSync(new URL('../../package.json', import.meta.url), 'utf8')
);
import { Provider } from '../Provider/Provider.js';
import { TaskStatus } from './TaskStatus.js';
import { DEFAULT_TIMEOUT } from './PrintJob.js';
import { ServiceOptions, normalizeWebAccess } from '../Configuration/ServiceOptions.js';
import { UsnRegister } from './UsnRegister.js';
import { escPosPortsToExclude } from '../EscPos/EscPosPrinter.js';

// How long a finished task's result is retained so a client that lost the poll
// response can re-issue the SAME taskId and rejoin it instead of re-printing.
// Idempotency depends on this: deleting on first read would let a lost-response
// retry re-run the job and print a duplicate fiscal document.
const TASK_RESULT_TTL_MS = 10 * 60 * 1000;

export class ServiceController {
  constructor(configOptions) {
    this._configOptions = configOptions || new ServiceOptions();
    this._printers = {};
    this._printersInfo = {};
    this._tasks = {};
    this._taskQueue = [];
    this._isReady = false;
    this._isProcessing = false;
    this._provider = null;
    this._usnRegister = null;

    this.serverId = this._ensureServerId();
  }

  get printers() { return this._printers; }
  get printersInfo() { return this._printersInfo; }
  get isReady() { return this._isReady; }
  get configOptions() { return this._configOptions; }

  // Lazily created so services that never reserve a УНП do no disk I/O.
  get usnRegister() {
    if (!this._usnRegister) {
      this._usnRegister = new UsnRegister({ statePath: this._configOptions.UsnStatePath });
    }
    return this._usnRegister;
  }

  // Allocate (or idempotently re-return) a УНП for a sale. Pure local
  // bookkeeping — no hardware I/O — so it succeeds even when the fiscal
  // device is busy and, crucially, when the internet is down.
  reserveUsn({ serialNumber, operatorCode, idempotencyKey }) {
    return this.usnRegister.reserve({ serialNumber, operatorCode, idempotencyKey });
  }

  // Initialize (fresh: startSequence 0) or reseed (recovery: recovered
  // high-water mark) a device's УНП counter. Forward-only unless allowDecrease.
  initializeUsn(serialNumber, startSequence, { force = false, allowDecrease = false } = {}) {
    return this.usnRegister.initializeDevice(serialNumber, startSequence, { force, allowDecrease });
  }

  // Read-only view of a device's counter/initialization state (monitoring).
  getUsnInfo(serialNumber) {
    return {
      serialNumber,
      initialized: this.usnRegister.isDeviceInitialized(serialNumber),
      counter: this.usnRegister.current(serialNumber),
      issuedKeys: this.usnRegister.issuedCount(serialNumber),
      statePath: this.usnRegister.statePath,
    };
  }

  // Reserve (idempotently) the next raw invoice sequence for a sale. Pure local
  // bookkeeping — offline-safe, no device or backend I/O. Odoo formats it into
  // the 10-digit invoice number and records it as account.move.name.
  reserveInvoiceNumber({ serialNumber, idempotencyKey }) {
    return this.usnRegister.reserveInvoiceNumber({ serialNumber, idempotencyKey });
  }

  // Initialize (fresh: 0) or reseed (recovery: recovered high-water mark) the
  // invoice-number counter. Forward-only unless allowDecrease.
  initializeInvoiceNumber(serialNumber, startSequence, { force = false, allowDecrease = false } = {}) {
    return this.usnRegister.initializeInvoiceDevice(serialNumber, startSequence, { force, allowDecrease });
  }

  // Read-only view of a device's invoice-number counter (monitoring).
  getInvoiceNumberInfo(serialNumber) {
    return {
      serialNumber,
      initialized: this.usnRegister.isInvoiceInitialized(serialNumber),
      counter: this.usnRegister.currentInvoice(serialNumber),
      issuedKeys: this.usnRegister.invoiceIssuedCount(serialNumber),
    };
  }

  // Reserve (idempotently) the next ПКО/РКО cash-voucher number. Pure local
  // bookkeeping — offline-safe, no device or backend I/O.
  reserveVoucherNumber({ serialNumber, type, idempotencyKey }) {
    return this.usnRegister.reserveVoucherNumber({ serialNumber, type, idempotencyKey });
  }

  // Initialize (new book: 0) or reseed (recovery: last number used, from Odoo)
  // one voucher series. Forward-only unless allowDecrease.
  initializeVoucherNumber(serialNumber, type, startSequence, {
    prefix = '', width, force = false, allowDecrease = false,
  } = {}) {
    return this.usnRegister.initializeVoucherSeries(serialNumber, type, startSequence, {
      prefix, width, force, allowDecrease,
    });
  }

  // Read-only view of a device's two voucher series (monitoring).
  getVoucherNumberInfo(serialNumber) {
    return { serialNumber, ...this.usnRegister.voucherInfo(serialNumber) };
  }

  _ensureServerId() {
    if (this._configOptions.ServerId) return this._configOptions.ServerId;
    const id = uuidv4().replace(/-/g, '').substring(0, 22);
    this._configOptions.ServerId = id;
    return id;
  }

  setupProvider() {
    throw new Error('setupProvider must be implemented');
  }

  async setup() {
    this.setupProvider();

    // Additive: always connect explicitly-configured printers (HTTP/SIS devices
    // are never auto-detected, so this is the only way they come up), THEN also
    // scan for hardware when AutoDetect is on. A configured device (e.g. a SIS
    // emulator) stays available alongside any auto-detected real printers.
    await this._connectConfiguredPrinters();
    if (this._configOptions.AutoDetect) {
      await this.detect();
    }

    this._isReady = true;
    this._startTaskProcessor();
  }

  async _connectConfiguredPrinters() {
    for (const [id, printerConfig] of Object.entries(this._configOptions.Printers || {})) {
      try {
        const printer = await this._provider.connect(printerConfig.Uri);
        if (printer) {
          this._printers[id] = printer;
          this._printersInfo[id] = printer.info;
        }
      } catch (e) {
        logger.error(`Failed to connect configured printer ${id}: ${e.message}`);
      }
    }
  }

  async detect() {
    // ESC/POS printers are never probed: detection's ISL frames would come out
    // of them as garbage. This also covers a detection started by hand from the
    // web UI while AutoDetect is off.
    const excludePorts = [
      ...(this._configOptions.ExcludePortList || []),
      ...escPosPortsToExclude(this._configOptions.EscPosPrinters),
    ];
    try {
      const detected = await this._provider.detectAvailablePrinters(excludePorts);
      for (const [uri, printer] of Object.entries(detected)) {
        const existing = Object.entries(this._printers).find(([, p]) =>
          p.info && p.info.SerialNumber === printer.info.SerialNumber
        );
        if (!existing) {
          const id = printer.info.SerialNumber || uri;
          this._printers[id] = printer;
          this._printersInfo[id] = printer.info;
        }
      }
    } catch (e) {
      logger.error(`Detection failed: ${e.message}`);
    }
    return this._printersInfo;
  }

  getTaskInfo(taskId) {
    this._sweepExpiredTasks();
    const task = this._tasks[taskId];
    if (!task) return { taskStatus: TaskStatus.Unknown, result: null };
    // Do NOT delete a finished task on read: a retry that lost the response must
    // be able to re-issue the same taskId and get this cached result rather than
    // re-run the job (which would print a duplicate). Finished tasks are swept
    // after TASK_RESULT_TTL_MS.
    return { taskStatus: task.status, result: task.result };
  }

  _sweepExpiredTasks() {
    const now = Date.now();
    for (const [id, t] of Object.entries(this._tasks)) {
      if (t.status === TaskStatus.Finished && t.finishedAt && now - t.finishedAt > TASK_RESULT_TTL_MS) {
        delete this._tasks[id];
      }
    }
  }

  async runAsync(printJob) {
    const asyncTimeout = typeof printJob.asyncTimeout === 'number' ? printJob.asyncTimeout : DEFAULT_TIMEOUT;

    if (printJob.taskId) {
      const existing = this._tasks[printJob.taskId];
      if (existing && existing.status === TaskStatus.Finished) {
        return { taskId: printJob.taskId };
      }
    }

    const taskId = printJob.taskId || uuidv4();
    printJob.taskId = taskId;

    this._tasks[taskId] = { status: TaskStatus.Enqueued, result: null };
    this._taskQueue.push(printJob);
    // Unawaited on purpose: runAsync polls _tasks below. The .catch is what
    // keeps a failure here from becoming an unhandled rejection, which Node 20
    // turns into a process exit -- i.e. the whole print server gone.
    this._processQueue().catch(e => logger.error(`task queue processor failed: ${e.message}`));

    const deadline = Date.now() + asyncTimeout;
    while (Date.now() < deadline) {
      const task = this._tasks[taskId];
      if (task && task.status === TaskStatus.Finished) return task.result;
      await new Promise(r => setTimeout(r, 50));
    }

    if (this._tasks[taskId]) this._tasks[taskId].status = TaskStatus.Timeout;
    return { taskId };
  }

  _startTaskProcessor() {
    this._processQueue().catch(e => logger.error(`task queue processor failed: ${e.message}`));
  }

  /**
   * Drain the job queue, one job at a time.
   *
   * `_isProcessing` is released in a `finally`, and that is load-bearing. The
   * inner try/catch covers only `job.run()`; everything else in this method --
   * the bookkeeping after it, and the loop itself -- ran unguarded, so a throw
   * from any of it left the flag stuck at true. Every later call then hit the
   * `if (this._isProcessing) return` guard and returned immediately, so the
   * queue was never drained again: the shop could not print until someone
   * restarted the service, with no error anywhere to say why.
   *
   * Nothing in here throws today, which is precisely why it was worth fixing
   * before anything else is added -- this method is the single chokepoint every
   * fiscal operation passes through, and it is the obvious place to hang new
   * work like telemetry.
   */
  async _processQueue() {
    if (this._isProcessing) return;
    this._isProcessing = true;

    try {
      while (this._taskQueue.length > 0) {
        const job = this._taskQueue.shift();
        if (!job || !job.taskId) continue;

        const task = this._tasks[job.taskId];
        if (!task) continue;

        task.status = TaskStatus.Running;
        try {
          task.result = await job.run();
        } catch (e) {
          task.result = { error: e.message };
        }
        task.status = TaskStatus.Finished;
        task.finishedAt = Date.now();
      }
    } finally {
      this._isProcessing = false;
    }
  }

  addPrinter(id, printer) {
    this._printers[id] = printer;
    this._printersInfo[id] = printer.info;
    this._writeOptions();
  }

  deletePrinter(id) {
    delete this._printers[id];
    delete this._printersInfo[id];
    if (this._configOptions.Printers) delete this._configOptions.Printers[id];
    this._writeOptions();
  }

  configurePrinter(id, printerConfig) {
    if (!this._configOptions.Printers) this._configOptions.Printers = {};
    this._configOptions.Printers[id] = printerConfig;
    this._writeOptions();
  }

  toggleAutoDetect() {
    this._configOptions.AutoDetect = !this._configOptions.AutoDetect;
    this._writeOptions();
    return this._configOptions.AutoDetect;
  }

  setExcludePorts(ports) {
    this._configOptions.ExcludePortList = ports;
    this._writeOptions();
  }

  setDetectionTimeout(timeout) {
    this._configOptions.DetectionTimeout = timeout;
    this._writeOptions();
  }

  setPrintersProperties(props) {
    this._configOptions.PrintersProperties = props;
    this._writeOptions();
  }

  setWebAccess(webAccess) {
    // The web UI POSTs camelCase and this body used to be persisted verbatim,
    // producing a file the readers could not see. Normalise before storing so
    // what is written back is always canonical.
    this._configOptions.WebAccess = normalizeWebAccess(webAccess);
    this._writeOptions();
  }

  _writeOptions() {}

  getServerVariables() {
    return {
      version: SERVER_VERSION,
      serverId: this.serverId,
      autoDetect: this._configOptions.AutoDetect,
      udpBeaconPort: this._configOptions.UdpBeaconPort || 0,
      excludePortList: this._configOptions.ExcludePortList || [],
      detectionTimeout: this._configOptions.DetectionTimeout || '30s',
      webAccess: this._configOptions.WebAccess || {},
    };
  }
}
