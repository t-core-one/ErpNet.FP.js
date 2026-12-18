export class PrinterConfig {
  constructor() {
    this.Uri = '';
  }
}

export class PrinterConfigWithId extends PrinterConfig {
  constructor() {
    super();
    this.Id = '';
  }
}

export class PrinterProperties {
  constructor() {
    this.PaymentTypeMappings = {};
    this.PrinterConstants = {};
    this.PrinterOptions = {};
  }
}

export class WebAccessOptions {
  constructor() {
    this.AllowedOrigins = [];
    this.EnablePrivateNetwork = false;
  }
}

/**
 * Read a WebAccess block whatever casing it arrives in.
 *
 * The settings reach this object from two directions that disagreed on case.
 * The server's own web UI POSTs camelCase (`enablePrivateNetwork`) and that body
 * was persisted to appsettings.json verbatim, while every reader used PascalCase
 * like the rest of the options. Because the config is loaded with a shallow
 * Object.assign, a camelCase WebAccess block REPLACED this whole defaults object
 * instead of merging into it, so EnablePrivateNetwork read back as undefined:
 * the tickbox in the UI saved, reloaded ticked, and did nothing at all. On the
 * Sofia box that meant no Access-Control-Allow-Private-Network on the preflight,
 * so every POS POST to the LAN failed as "server not reachable".
 *
 * Normalising on the way in keeps exactly one casing inside the service and
 * leaves already-deployed appsettings.json files working untouched.
 */
export function normalizeWebAccess(raw) {
  const opts = new WebAccessOptions();
  if (!raw || typeof raw !== 'object') {
    return opts;
  }
  const pick = (...names) => names.map((n) => raw[n]).find((v) => v !== undefined);
  const origins = pick('AllowedOrigins', 'allowedOrigins');
  if (Array.isArray(origins)) {
    opts.AllowedOrigins = origins;
  }
  const enablePrivateNetwork = pick('EnablePrivateNetwork', 'enablePrivateNetwork');
  if (enablePrivateNetwork !== undefined) {
    opts.EnablePrivateNetwork = Boolean(enablePrivateNetwork);
  }
  return opts;
}

/**
 * Daily check of each printer's clock against this machine's (NTP) clock.
 *
 * Datecs P/C printers have no daylight-saving handling at all, so twice a year
 * they run an hour off until someone sets them; they also drift by seconds a
 * month. The check runs once a day at `At` (local time, before opening) and
 * once shortly after start-up.
 */
export class ClockSyncOptions {
  constructor() {
    this.Enabled = true;
    // Local time of the daily check, HH:MM.
    this.At = '06:30';
    // Smaller differences are left alone.
    this.MaxDriftSeconds = 60;
    // Larger differences are reported, never corrected: an hour is a missed
    // DST switch, anything much larger means one of the two clocks is wrong
    // and a person has to decide which.
    this.MaxCorrectionMinutes = 75;
  }
}

/** Read a ClockSync block whatever casing or completeness it arrives in. */
export function normalizeClockSync(raw) {
  const opts = new ClockSyncOptions();
  if (!raw || typeof raw !== 'object') {
    return opts;
  }
  const pick = (name) => {
    const camel = name[0].toLowerCase() + name.slice(1);
    return raw[name] !== undefined ? raw[name] : raw[camel];
  };
  const enabled = pick('Enabled');
  if (enabled !== undefined) opts.Enabled = Boolean(enabled);
  const at = pick('At');
  if (typeof at === 'string' && /^([01]\d|2[0-3]):[0-5]\d$/.test(at.trim())) opts.At = at.trim();
  for (const key of ['MaxDriftSeconds', 'MaxCorrectionMinutes']) {
    const n = Number(pick(key));
    if (Number.isFinite(n) && n > 0) opts[key] = n;
  }
  return opts;
}

export class ServiceOptions {
  constructor() {
    this.AutoDetect = true;
    this.ServerId = '';
    this.Printers = {};
    this.UdpBeaconPort = 0;
    this.PrintersProperties = {};
    this.ExcludePortList = [];
    this.DetectionTimeout = '30s';
    // Serial (COM) line speed used for auto-detection and for configured
    // printers that do not pin their own. Not every fiscal printer runs at
    // 115200 — an FP-800 over RS-232 is often 9600 — and a mismatch is
    // indistinguishable from "no printer found". A single device can override
    // this in its URI: bg.dt.p.isl:///dev/ttyUSB0?baud=9600
    this.BaudRate = 115200;
    this.WebAccess = new WebAccessOptions();
    // Absolute path for the durable УНП counter state. Empty => the register
    // picks a default outside the app dir (USN_STATE_PATH env, else
    // ~/.erpnet-fp/usn-state.json) so a redeploy cannot wipe it.
    this.UsnStatePath = '';
    // Absolute path for the fiscal-document task results kept across restarts.
    // Empty => TASK_STATE_PATH env, else task-results.json next to the УНП state.
    this.TaskStatePath = '';
    this.ClockSync = new ClockSyncOptions();
    // Plain ESC/POS receipt printers served by /escpos (kitchen tickets,
    // pre-bills): { "<id>": { "Port": "/dev/serial/by-path/...", "BaudRate": 115200 } }.
    // Their ports are kept out of fiscal-printer detection automatically.
    this.EscPosPrinters = {};
  }

  remapPaymentTypes(deviceInfo, paymentTypeMappings) {
    if (!paymentTypeMappings || !deviceInfo) return;
    const printerProps = this.PrintersProperties[deviceInfo.SerialNumber];
    if (printerProps && printerProps.PaymentTypeMappings) {
      Object.assign(paymentTypeMappings, printerProps.PaymentTypeMappings);
    }
  }

  reconfigurePrinterConstants(deviceInfo) {
    if (!deviceInfo) return;
    const printerProps = this.PrintersProperties[deviceInfo.SerialNumber];
    if (!printerProps || !printerProps.PrinterConstants) return;
    const constants = printerProps.PrinterConstants;
    if (constants.CommentTextMaxLength !== undefined) {
      deviceInfo.CommentTextMaxLength = parseInt(constants.CommentTextMaxLength, 10);
    }
    if (constants.ItemTextMaxLength !== undefined) {
      deviceInfo.ItemTextMaxLength = parseInt(constants.ItemTextMaxLength, 10);
    }
    if (constants.OperatorPasswordMaxLength !== undefined) {
      deviceInfo.OperatorPasswordMaxLength = parseInt(constants.OperatorPasswordMaxLength, 10);
    }
  }

  reconfigurePrinterOptions(deviceInfo, options) {
    if (!deviceInfo || !options) return;
    const printerProps = this.PrintersProperties[deviceInfo.SerialNumber];
    if (!printerProps || !printerProps.PrinterOptions) return;
    Object.assign(options, printerProps.PrinterOptions);
  }
}
