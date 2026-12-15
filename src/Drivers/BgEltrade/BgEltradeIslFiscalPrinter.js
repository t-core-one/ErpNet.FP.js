import iconv from 'iconv-lite';
import logger from '../../logger.js';
import { BgIslFiscalPrinter, CMD } from '../BgIslFiscalPrinter.js';
import { DeviceInfo } from '../../Core/DeviceInfo.js';
import { FiscalPrinterDriver } from '../../Core/FiscalPrinterDriver.js';
import {
  DeviceStatusWithCashAmount,
  DeviceStatusWithDateTime,
  DeviceStatusWithReceiptInfo,
} from '../../Core/DeviceStatus.js';
import { ItemType, PriceModifierType, TaxGroup } from '../../Core/Item.js';
import { PaymentType } from '../../Core/Payment.js';
import { ReversalReason } from '../../Core/ReversalReceipt.js';
import { InvalidDeviceInfoException } from '../../Exceptions/InvalidDeviceInfoException.js';
import { InvalidResponseException } from '../../Exceptions/InvalidResponseException.js';
import { StandardizedStatusMessageException } from '../../Exceptions/StandardizedStatusMessageException.js';
import { formatQuantity, toDate, withMaxLength } from '../../Helpers/Helpers.js';

/*
 * Eltrade fiscal printers (bg.ed.isl), ported from ErpNet.FP's
 * BgEltradeIslFiscalPrinter, which is what runs at the shops today. Where this
 * file departs from that driver, the reason is written next to the code.
 *
 * Eltrade speaks the common ISL framing but not the Datecs command dialect the
 * shared base was written for: a receipt opens with its own command 0x90 and
 * the operator's NAME, a storno is the same command with an "S" record, cash
 * in/out is a bare signed amount, and the status bytes have their own meaning.
 * Everything Eltrade-specific is an override here, so no other driver changes.
 *
 * Protocol: ErpNet.FP Drivers/BgEltrade/Docs ("Protocol for communication").
 */

export const DRIVER_NAME = 'bg.ed.isl';
const SERIAL_NUMBER_PREFIX = 'ED';

// Device limits, fixed by the protocol rather than reported by the device.
const ITEM_TEXT_MAX_LENGTH = 30;       // 0x31 L1
const COMMENT_TEXT_MAX_LENGTH = 46;    // 0x36
const OPERATOR_PASSWORD_MAX_LENGTH = 8;

const CMD_OPEN_FISCAL_RECEIPT = 0x90;  // receipt, invoice and storno (Н-18/2018)

// ─── Framing ────────────────────────────────────────────────────────────────
const PREAMBLE = 0x01;
const TERMINATOR = 0x03;
const SEPARATOR = 0x04;
const POSTAMBLE = 0x05;
const NAK = 0x15;
const SYN = 0x16;
const STATUS_LENGTH = 6;

// Writes of one request before giving up; ErpNet.FP's MaxWriteRetries. Safe
// because every repeat carries the SAME sequence number, and the protocol has
// the device answer a repeated sequence number with its previous answer
// instead of carrying the command out again.
const MAX_WRITES = 6;
// The device answers within 60 ms, or sends SYN every 60 ms while it works.
// Each SYN renews the wait by this much...
const SYN_GRACE_MS = 2000;
// ...but never beyond this per write, so a device stuck "busy" still fails.
const MAX_BUSY_MS = 60000;
const ANSWER_TIMEOUT_MS = 5000;

/**
 * Eltrade status bits as [byte, bit, code, text, type], from ErpNet.FP's
 * StatusBitsStrings. Bit 7 of every byte is always 1; byte 3 holds the
 * configuration switches and means nothing here.
 *
 * Unlike the deliberately narrow table in BgIslFiscalPrinter, every bit
 * ErpNet.FP calls an error is one here. That is what makes a refusal visible at
 * all: the device answers a command it did not carry out with a normal frame
 * and these bits, and nothing else.
 */
export const ELTRADE_STATUS_BITS = [
  [0, 0, 'E401', 'Incoming data has syntax error', 'error'],
  [0, 1, 'E402', 'Code of incoming command is invalid', 'error'],
  [0, 2, 'E103', 'The clock needs setting', 'error'],
  [0, 3, null, 'Not connected a customer display', 'info'],
  [0, 4, 'E303', 'Failure in printing mechanism', 'error'],
  [0, 5, 'E199', 'General error', 'error'],

  [1, 0, 'E403', 'During command some of the fields for the sums overflow', 'error'],
  [1, 1, 'E404', 'Command cannot be performed in the current fiscal mode', 'error'],
  [1, 2, 'E104', 'Operational memory was cleared', 'error'],
  [1, 3, 'E102', 'Low battery (the clock is in reset state)', 'error'],
  [1, 4, 'E105', 'RAM failure after switch ON', 'error'],
  [1, 5, 'E302', 'Paper cover is open', 'error'],
  [1, 6, 'E599', 'The internal terminal is not working', 'error'],

  [2, 0, 'E301', 'No paper', 'error'],
  [2, 1, 'W301', 'Not enough paper', 'warning'],
  [2, 2, 'E206', 'End of KLEN (under 1MB free)', 'error'],
  [2, 3, null, 'A fiscal receipt is opened', 'info'],
  [2, 4, 'W202', 'Coming end of KLEN (10MB free)', 'warning'],
  [2, 5, null, 'A non-fiscal receipt is opened', 'info'],

  [4, 0, 'E202', 'Error during writing to the fiscal memory', 'error'],
  [4, 1, null, 'EIK is entered', 'info'],
  [4, 2, null, 'FM number has been set', 'info'],
  [4, 3, 'W201', 'There is space for not more than 50 entries in the FM', 'warning'],
  [4, 4, 'E201', 'Fiscal memory is fully engaged', 'error'],
  [4, 5, 'E299', 'FM general error', 'error'],

  [5, 0, 'E204', "The fiscal memory is in the 'read-only' mode", 'error'],
  [5, 1, null, 'The fiscal memory is formatted', 'info'],
  [5, 2, 'E202', 'The last record in the fiscal memory is not successful', 'error'],
  [5, 3, null, 'The printer is in a fiscal mode', 'info'],
  [5, 4, null, 'Tax rates have been entered at least once', 'info'],
  [5, 5, 'E203', 'Fiscal memory read error', 'error'],
];

/** Every flag set in an Eltrade status field, as { code, text, type }. */
export function eltradeStatusMessages(statusBytes) {
  const messages = [];
  if (!statusBytes) return messages;
  for (const [byte, bit, code, text, type] of ELTRADE_STATUS_BITS) {
    if (byte < statusBytes.length && (statusBytes[byte] & 0x7f) & (1 << bit)) {
      messages.push({ code, text, type });
    }
  }
  return messages;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const pad2 = (n) => String(n).padStart(2, '0');

function bccOf(sum) {
  return [(sum >> 12) & 0x0f, (sum >> 8) & 0x0f, (sum >> 4) & 0x0f, sum & 0x0f].map((n) => n + 0x30);
}

/**
 * Split one answer frame, PREAMBLE … TERMINATOR, into its fields:
 *
 *   01 LEN SEQ CMD DATA 04 STATUS[6] 05 BCC[4] 03
 *
 * The checksum is verified, as ErpNet.FP does: a damaged answer is asked for
 * again rather than read.
 */
export function parseEltradeAnswer(frame) {
  const sep = frame.indexOf(SEPARATOR, 4);
  const post = sep >= 4 ? sep + 1 + STATUS_LENGTH : -1;
  if (sep < 4 || frame[post] !== POSTAMBLE || frame.length !== post + 6
      || frame[0] !== PREAMBLE || frame[frame.length - 1] !== TERMINATOR) {
    return { error: 'malformed answer frame' };
  }
  let sum = 0;
  for (let i = 1; i <= post; i++) sum += frame[i];
  const expected = bccOf(sum);
  for (let i = 0; i < 4; i++) {
    if (frame[post + 1 + i] !== expected[i]) return { error: 'answer checksum does not match' };
  }
  return {
    seq: frame[2],
    cmd: frame[3],
    data: Buffer.from(frame.subarray(4, sep)),
    status: Buffer.from(frame.subarray(sep + 1, post)),
  };
}

/** "DD-MM-YY HH:MM:SS" (0x3E) as a local Date, or null. */
function parseDeviceDateTime(text) {
  const m = (text || '').match(/(\d{2})[-.](\d{2})[-.](\d{2,4})\s+(\d{2}):(\d{2})(?::(\d{2}))?/);
  if (!m) return null;
  const year = m[3].length === 2 ? 2000 + parseInt(m[3], 10) : parseInt(m[3], 10);
  return new Date(year, parseInt(m[2], 10) - 1, parseInt(m[1], 10),
    parseInt(m[4], 10), parseInt(m[5], 10), parseInt(m[6] || '0', 10));
}

/** A signed ISL amount: "+00000300" is in stotinki, "3.00" in leva. */
function parseIslAmount(text) {
  const raw = (text || '').trim();
  if (!raw) return null;
  const sign = raw.startsWith('-') ? -1 : 1;
  const digits = raw.replace(/^[+-]/, '');
  const value = digits.includes('.') ? parseFloat(digits) : parseInt(digits, 10) / 100;
  return Number.isFinite(value) ? sign * value : null;
}

function failure(code, message) {
  return new StandardizedStatusMessageException(code, 'error', message);
}

export class BgEltradeIslFiscalPrinter extends BgIslFiscalPrinter {
  constructor(channel, serviceOptions, options = null) {
    super(channel, serviceOptions, options);
    this._options = { ...this.getDefaultOptions(), ...(options || {}) };

    this.paymentTypeMappings = {
      [PaymentType.Cash]: 'P',
      [PaymentType.Check]: 'N',
      [PaymentType.Coupons]: 'C',
      [PaymentType.ExtCoupons]: 'D',
      [PaymentType.Packaging]: 'I',
      [PaymentType.InternalUsage]: 'J',
      [PaymentType.Damage]: 'K',
      [PaymentType.Card]: 'L',
      [PaymentType.Bank]: 'M',
      [PaymentType.Reserved1]: 'Q',
      [PaymentType.Reserved2]: 'R',
    };
  }

  getDefaultOptions() {
    return {
      'Operator.ID': '1',
      'Operator.Name': 'Operator',
      'Operator.Password': '1',
      'Administrator.ID': '20',
      'Administrator.Password': '9999',
    };
  }

  // ─── Status ─────────────────────────────────────────────────────────────

  describeStatusErrors(statusBytes) {
    return eltradeStatusMessages(statusBytes)
      .filter((m) => m.type === 'error')
      .map((m) => `${m.code} ${m.text}`);
  }

  /** Warnings the device reported with its last answer (paper, KLEN, FM). */
  _addStatusWarnings(status) {
    for (const m of eltradeStatusMessages(this._lastStatusBytes)) {
      if (m.type === 'warning') status.addWarning(m.code, m.text);
    }
  }

  /**
   * Put an exception into a device status. A device refusal carries the
   * device's own codes (E301 no paper, E404 not allowed now, ...), which say
   * far more at the till than one generic code would.
   */
  _addFailure(status, e, fallbackCode, context) {
    if (e && Array.isArray(e.statusErrors) && e.statusErrors.length) {
      for (const err of e.statusErrors) status.addError(err.code, err.text);
    } else {
      const code = e && typeof e.code === 'string' && /^E\d{3}$/.test(e.code) ? e.code : fallbackCode;
      status.addError(code, (e && e.message) || String(e));
    }
    if (context) status.addInfo(null, context);
  }

  // ─── Framing ────────────────────────────────────────────────────────────

  /**
   * Send one command and return the data of its answer.
   *
   * Same contract as BgIslFiscalPrinter._sendCommand — a refusal in the status
   * bytes throws, carrying the answer — plus the parts of the ISL link layer
   * the shared version leaves out and ErpNet.FP handles:
   *
   *  - SYN (0x16): the device is busy and will answer later. The wait is
   *    renewed instead of the request being written again.
   *  - NAK (0x15): the device received a damaged request. It is written
   *    again at once, with the same sequence number.
   *  - The answer's checksum is verified; a damaged answer is asked for again.
   *  - An answer with another sequence number or command is a late answer to
   *    an earlier request, and is skipped rather than taken for this one.
   *
   * Kept to this driver, so the other ISL drivers behave exactly as before.
   */
  async _sendCommand(cmd, data, retries = MAX_WRITES, timeoutMs = ANSWER_TIMEOUT_MS) {
    const seq = this._nextSeq();
    const payload = data instanceof Buffer ? data : (data ? iconv.encode(data, 'cp1251') : null);
    const frame = this._buildHostFrame(seq, cmd, payload);
    const name = `0x${cmd.toString(16)}`;
    const writes = Math.max(1, retries);

    let problem = 'no answer';
    for (let attempt = 1; attempt <= writes; attempt++) {
      await this._channel.write(frame);
      const outcome = await this._readAnswer(seq, cmd, timeoutMs);
      if (outcome.answer) return this._acceptAnswer(cmd, outcome.answer);
      problem = outcome.problem;
      logger.warn(`Eltrade cmd ${name}: ${problem} (write ${attempt} of ${writes})`);
    }
    throw new InvalidResponseException(`No valid answer from the device to command ${name}: ${problem}`);
  }

  async _readAnswer(seq, cmd, timeoutMs) {
    const started = Date.now();
    const busyLimit = started + Math.max(timeoutMs, MAX_BUSY_MS);
    let deadline = started + timeoutMs;
    let pending = Buffer.alloc(0);

    while (Date.now() < deadline) {
      const chunk = await this._channel.read();
      if (!chunk || chunk.length === 0) {
        await sleep(10);
        continue;
      }
      pending = Buffer.concat([pending, chunk]);

      // Only the last control byte outside a frame counts, as in ErpNet.FP.
      let control = null;
      let i = 0;
      while (i < pending.length) {
        const b = pending[i];
        if (b === PREAMBLE) {
          const end = pending.indexOf(TERMINATOR, i + 1);
          if (end < 0) break; // the rest of this frame has not arrived yet
          const answer = parseEltradeAnswer(pending.subarray(i, end + 1));
          i = end + 1;
          if (answer.error) return { problem: answer.error };
          if (answer.seq !== seq || answer.cmd !== cmd) {
            logger.warn(`Eltrade: skipped a late answer (seq 0x${answer.seq.toString(16)}, `
              + `cmd 0x${answer.cmd.toString(16)}) while waiting for seq 0x${seq.toString(16)}`);
            continue;
          }
          return { answer };
        }
        if (b === SYN) control = SYN;
        else if (b === NAK) control = NAK;
        i++;
      }
      pending = pending.subarray(i);

      if (control === NAK) return { problem: 'the device answered NAK' };
      if (control === SYN) {
        deadline = Math.min(busyLimit, Math.max(deadline, Date.now() + SYN_GRACE_MS));
      }
    }
    return { problem: Date.now() >= busyLimit ? 'the device stayed busy' : 'no answer' };
  }

  _acceptAnswer(cmd, answer) {
    this._lastStatusBytes = answer.status;
    logger.debug(`Eltrade cmd 0x${cmd.toString(16)} status=${answer.status.toString('hex')} `
      + `data=${JSON.stringify(iconv.decode(answer.data, 'cp1251').slice(0, 120))}`);
    const errors = eltradeStatusMessages(answer.status).filter((m) => m.type === 'error');
    if (errors.length) {
      const rejection = failure(errors[0].code,
        `Device rejected command 0x${cmd.toString(16)}: ${errors.map((m) => `${m.code} ${m.text}`).join('; ')}`);
      rejection.statusErrors = errors;
      rejection.responseData = answer.data;
      rejection.command = cmd;
      throw rejection;
    }
    return answer.data;
  }

  async _request(cmd, data = null) {
    const resp = await this._sendCommand(cmd, data);
    return iconv.decode(resp || Buffer.alloc(0), 'cp1251').trim();
  }

  // ─── Device information ─────────────────────────────────────────────────

  async getTaxIdentificationNumber() {
    const text = await this._request(CMD.GetTaxIdentificationNumber);
    return text.split(',')[0].trim(); // "Text,Name": the number, then its caption
  }

  async checkStatus() {
    const status = new DeviceStatusWithDateTime();
    try {
      status.DeviceDateTime = parseDeviceDateTime(await this._request(CMD.GetDateTime));
      if (!status.DeviceDateTime) {
        status.addError('E409', 'Cannot read current date and time');
      }
    } catch (e) {
      this._addFailure(status, e, 'E001', 'Error occurred while reading current status');
    }
    this._addStatusWarnings(status);
    return status;
  }

  // ─── Receipts ───────────────────────────────────────────────────────────

  _operatorName(doc) {
    // The receipt prints the operator's NAME. ErpNet.FP takes the request's
    // operator as is and otherwise the Operator.Name option. A comma would end
    // the field early and turn the header into a syntax error.
    const name = (doc && doc.Operator) || this._options['Operator.Name'] || 'Operator';
    return String(name).replace(/,/g, ' ');
  }

  /** 0x90 <OperName>,<UNP> */
  _formatOpenReceipt(receipt) {
    const op = this._operatorName(receipt);
    return receipt.UniqueSaleNumber ? `${op},${receipt.UniqueSaleNumber}` : op;
  }

  getReversalReasonText(reason) {
    switch (reason) {
      case ReversalReason.Refund: return 'R';
      case ReversalReason.TaxBaseReduction: return 'T';
      case 'taxbase-reduction': return 'T'; // older clients
      case ReversalReason.OperatorError:
      default: return 'O';
    }
  }

  /**
   * The original receipt's time as the storno header wants it,
   * YYYY-MM-DDThh:mm:ss, or null when there is none.
   *
   * A time without a zone is the device's own wall-clock time, as printed on
   * the original receipt, and is used exactly as given. A time with a zone (a
   * JSON Date is UTC) is converted to this machine's local time, so the box
   * must run on the shop's time zone, as it must for the clock check anyway.
   */
  _reversalDateTimeText(value) {
    if (value === null || value === undefined || value === '') return null;
    if (typeof value === 'string') {
      const naive = value.trim().match(/^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2})(?::(\d{2}))?(?:\.\d+)?$/);
      if (naive) return `${naive[1]}-${naive[2]}-${naive[3]}T${naive[4]}:${naive[5]}:${naive[6] || '00'}`;
    }
    const invalid = new Date(Number.NaN);
    const d = toDate(value, invalid);
    if (d === invalid) return null;
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`
      + `T${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
  }

  /** 0x90 <OperName>,<UNP>,S,<FMIN>,<Reason>,<num>,<time> */
  _formatOpenReversalReceipt(rr) {
    return [
      this._operatorName(rr),
      rr.UniqueSaleNumber || '',
      'S',
      rr.FiscalMemorySerialNumber || '',
      this.getReversalReasonText(rr.Reason),
      rr.ReceiptNumber || '',
      this._reversalDateTimeText(rr.ReceiptDateTime) || '',
    ].join(',');
  }

  async _openReceipt(receipt) {
    await this._sendCommand(CMD_OPEN_FISCAL_RECEIPT, this._formatOpenReceipt(receipt));
  }

  async _openReversalReceipt(reversalReceipt) {
    await this._sendCommand(CMD_OPEN_FISCAL_RECEIPT, this._formatOpenReversalReceipt(reversalReceipt));
  }

  /** 0x31 <L1><Tab><TaxCd><Price>[*<Qwan>][,Perc|;Abs] */
  _formatSale(item) {
    const text = withMaxLength(item.Text || '', this.info.ItemTextMaxLength || ITEM_TEXT_MAX_LENGTH);
    const price = Number(item.UnitPrice || 0).toFixed(2);
    const dept = item.Department || 0;
    let data = dept > 0
      ? `${text}\t${dept}\t${price}`
      : `${text}\t${this.getTaxGroupText(item.TaxGroup || TaxGroup.TaxGroup1)}${price}`;
    const qty = Number(item.Quantity || 0);
    // At most three decimals, which is what the device takes; ErpNet.FP sends
    // the raw decimal.
    if (qty !== 0) data += `*${formatQuantity(qty)}`;
    const value = Number(item.PriceModifierValue || 0);
    switch (item.PriceModifierType) {
      case PriceModifierType.DiscountPercent: data += `,${(-value).toFixed(2)}`; break;
      case PriceModifierType.SurchargePercent: data += `,${value.toFixed(2)}`; break;
      // ';' as the Eltrade protocol defines for a sale. ErpNet.FP inherits '$'
      // from the Datecs dialect, which this protocol does not have.
      case PriceModifierType.DiscountAmount: data += `;${(-value).toFixed(2)}`; break;
      case PriceModifierType.SurchargeAmount: data += `;${value.toFixed(2)}`; break;
      default: break;
    }
    return data;
  }

  async _addSale(item) {
    await this._sendCommand(CMD.FiscalReceiptSale, this._formatSale(item));
  }

  /**
   * One line, cut at 46 characters as the device itself would; ErpNet.FP does
   * the same. (The shared driver wraps long comments over several lines.)
   */
  async _addComment(text) {
    await this._sendCommand(CMD.FiscalReceiptComment,
      withMaxLength(text || '', this.info.CommentTextMaxLength || COMMENT_TEXT_MAX_LENGTH));
  }

  /** 0x4C T: Open,Items,Amount,Tender of the current (or last) receipt. */
  async _readReceiptStatus() {
    const text = await this._request(CMD.GetReceiptStatus, 'T');
    const fields = text.split(',');
    if (fields.length < 3) {
      throw failure('E409', `Wrong format of receipt status: "${text}"`);
    }
    return {
      open: fields[0].trim() === '1',
      items: parseInt(fields[1], 10) || 0,
      amount: parseIslAmount(fields[2]),
      tender: fields.length > 3 ? parseIslAmount(fields[3]) : null,
    };
  }

  async _getReceiptAmount() {
    try {
      const { amount } = await this._readReceiptStatus();
      return amount == null ? 0 : amount;
    } catch (_) {
      return 0;
    }
  }

  /**
   * ErpNet.FP reads 0x5A again for every receipt and takes its last field.
   * That number is already known from connecting, so 0x5A is sent only when
   * it is not.
   */
  async _readFiscalMemorySerialNumber() {
    if (this.info.FiscalMemorySerialNumber) return this.info.FiscalMemorySerialNumber;
    const fields = (await this.getRawDeviceInfo()).split(',');
    const fm = (fields[fields.length - 1] || '').trim();
    if (!fm) throw failure('E409', 'Cannot read the fiscal memory number');
    return fm;
  }

  /**
   * Pay, and make sure the receipt is paid in full.
   *
   * 0x35 answers <PaidCode><Amount>: D = still short by Amount, R = paid with
   * Amount change, F/E/I = refused. A short receipt cannot be closed, and on
   * this device it cannot be cancelled either once a payment is registered.
   */
  async _pay(payments, status) {
    const payable = this._payableOnly(payments);
    if (payable.length === 0) {
      // Tab alone: the device takes whatever is due, in cash.
      await this._sendCommand(CMD.FiscalReceiptTotal, '\t');
      return;
    }
    for (let i = 0; i < payable.length; i++) {
      const payment = payable[i];
      const type = this.getPaymentTypeText(payment.PaymentType);
      const amount = Number(payment.Amount || 0).toFixed(2);
      const answer = await this._request(CMD.FiscalReceiptTotal, `\t${type}${amount}`);
      const code = answer.charAt(0);
      const rest = parseIslAmount(answer.slice(1));
      if (code === 'F') throw failure('E403', `The device refused payment ${i + 1} (${answer})`);
      if (code === 'E') throw failure('E403', `The receipt total is negative (${answer})`);
      if (code === 'I') throw failure('E403', `A tax group total is negative (${answer})`);
      if (code === 'D' && i === payable.length - 1) {
        throw failure('E403', `The receipt is underpaid by ${rest == null ? '?' : Math.abs(rest).toFixed(2)}`);
      }
      if (code === 'R' && i < payable.length - 1) {
        // Paid in full. The device refuses any further payment and, a payment
        // being registered, can no longer cancel: sending the rest would leave
        // a paid receipt open on the device and block every later one.
        const skipped = payable.slice(i + 1)
          .map((p) => `${this.getPaymentTypeText(p.PaymentType)}${Number(p.Amount).toFixed(2)}`).join(', ');
        if (status) status.addWarning('W303', `Payments not sent, the receipt was already paid in full: ${skipped}`);
        return;
      }
    }
  }

  /**
   * As the shared driver, without zero amounts. Odoo adds a 0.00 line when a
   * payment method is tapped on an order that is already paid; sent after the
   * receipt is settled, the device refuses it and keeps the paid receipt open.
   */
  _payableOnly(payments) {
    return super._payableOnly(payments).filter((p) => Math.round((Number(p.Amount) || 0) * 100) !== 0);
  }

  /**
   * Refuse to pay a receipt the payments do not cover, while it can still be
   * cancelled.
   *
   * BgIslFiscalPrinter checks this after the payments. On an Eltrade that is
   * too late: once 0x35 has registered a payment the device no longer accepts
   * 0x3C, so a short receipt would stay open until someone finished it from
   * the device. Checked before the first payment, it is simply cancelled.
   */
  _assertCovered(deviceAmount, payments) {
    const payable = this._payableOnly(payments);
    if (payable.length === 0 || deviceAmount == null || !Number.isFinite(deviceAmount) || deviceAmount <= 0) return;
    const tendered = payable.reduce((sum, p) => sum + (Number(p.Amount) || 0), 0);
    const short = Math.round((deviceAmount - tendered) * 100) / 100;
    if (short >= 0.01) {
      throw failure('E403', `Receipt underpaid: the device computed ${deviceAmount.toFixed(2)} but only `
        + `${tendered.toFixed(2)} was tendered (short by ${short.toFixed(2)}). The receipt was cancelled.`);
    }
  }

  /**
   * One fiscal receipt or storno, in ErpNet.FP's order: cancel whatever an
   * interrupted job left open, open, items, payments, footer comments, close,
   * receipt number.
   *
   * Two reads move earlier than in ErpNet.FP: the amount and the device time
   * are taken before the payments instead of after. Neither can change between
   * the last item and the close, and a failure before the payments still
   * cancels the receipt, where a failure after them leaves it open.
   *
   * The early amount is trusted only when 0x4C reports this receipt — open,
   * with exactly the sales just sent. The protocol calls its Amount "the sum
   * from the last fiscal receipt", and comparing the payments with another
   * receipt's total would cancel a good sale. Otherwise the payments are not
   * checked in advance (the device's own answer to the last payment still
   * is), and the amount is read after them, where ErpNet.FP reads it.
   */
  async _printFiscalDocument(doc, open, failCode) {
    const status = new DeviceStatusWithReceiptInfo();
    let stage = 'opening the receipt';
    let paying = false;
    let closed = false;
    try {
      await this._sendCommand(CMD.AbortFiscalReceipt, null);
    } catch (_) {
      // Nothing was open, or a paid receipt is: opening reports that.
    }
    try {
      await open();
      stage = 'reading the fiscal memory number';
      status.FiscalMemorySerialNumber = await this._readFiscalMemorySerialNumber();

      const items = doc.Items || [];
      let salesSent = 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        stage = `printing item ${i + 1}`;
        switch (item.Type) {
          case ItemType.Comment: await this._addComment(item.Text); break;
          case ItemType.FooterComment: break; // after the payments
          case ItemType.SurchargeAmount: await this._addSubtotalChangeAmount(Number(item.Amount) || 0); break;
          case ItemType.DiscountAmount: await this._addSubtotalChangeAmount(-(Number(item.Amount) || 0)); break;
          default: await this._addSale(item); salesSent += 1; break;
        }
      }

      stage = 'reading the receipt amount';
      const receiptStatus = await this._readReceiptStatus();
      const amountKnown = receiptStatus.open && receiptStatus.items === salesSent;
      if (amountKnown) {
        status.ReceiptAmount = receiptStatus.amount == null ? 0 : receiptStatus.amount;
        stage = 'checking that the payments cover the receipt';
        this._assertCovered(receiptStatus.amount, doc.Payments);
      } else {
        logger.warn(`Eltrade: 0x4C does not describe this receipt (open=${receiptStatus.open}, `
          + `items=${receiptStatus.items}, sent ${salesSent}); payments not checked in advance`);
      }

      stage = 'reading the date and time';
      status.ReceiptDateTime = parseDeviceDateTime(await this._request(CMD.GetDateTime));
      if (!status.ReceiptDateTime) throw failure('E409', 'Cannot read current date and time');

      stage = 'paying';
      paying = true;
      await this._pay(doc.Payments, status);

      for (const item of items) {
        if (item.Type !== ItemType.FooterComment) continue;
        try {
          await this._addComment(item.Text);
        } catch (e) {
          // A paid receipt can no longer be cancelled: losing a footer line is
          // better than leaving the receipt open on the device.
          status.addWarning('W409', `Footer comment not printed: ${e.message}`);
        }
      }

      if (!amountKnown) status.ReceiptAmount = await this._getReceiptAmount(); // 0 when unreadable

      stage = 'closing the receipt';
      await this._closeReceipt();
      closed = true;

      stage = 'reading the receipt number';
      status.ReceiptNumber = await this._getLastDocumentNumber();
      if (!status.ReceiptNumber) throw failure('E409', 'Last receipt number is empty');
    } catch (e) {
      let context = `Error occurred while ${stage}`;
      if (closed) {
        context += '. The receipt WAS printed and closed; do not print it again';
      } else {
        try { await this._sendCommand(CMD.AbortFiscalReceipt, null); } catch (_) { /* reported below */ }
        if (paying) {
          context += '. A payment was registered, so the device keeps the receipt open; '
            + 'Reset finishes it (any unpaid rest in cash)';
        } else if (stage === 'opening the receipt') {
          context += await this._openRefusalHint();
        }
      }
      this._addFailure(status, e, failCode, context);
    }
    this._addStatusWarnings(status);
    return status;
  }

  /** Why the device may have refused to open a receipt. */
  async _openRefusalHint() {
    try {
      const { open } = await this._readReceiptStatus();
      if (open) {
        return '. A receipt left open by an earlier job is in payment and can no longer be cancelled; '
          + 'Reset finishes it';
      }
    } catch (_) { /* no hint then */ }
    return '';
  }

  async printReceipt(receipt) {
    const validation = this.validateReceipt(receipt);
    if (!validation.Ok) return validation;
    return this._printFiscalDocument(receipt, () => this._openReceipt(receipt), 'E100');
  }

  /**
   * As ErpNet.FP: the original receipt must be identified, and a storno is
   * refunded in cash — any payments in the request are dropped with W302.
   */
  validateReversalReceipt(reversalReceipt) {
    const status = super.validateReversalReceipt(reversalReceipt);
    if (!status.Ok) return status;
    if (!reversalReceipt.Items || reversalReceipt.Items.length === 0) {
      status.addError('E103', 'Receipt must have at least one item');
      return status;
    }
    if (reversalReceipt.Payments && reversalReceipt.Payments.length > 0) {
      status.addWarning('W302', 'Reversal receipt payments array should be empty. It will be ignored.');
    }
    if (!reversalReceipt.ReceiptNumber) {
      status.addError('E405', 'ReceiptNumber of the original receipt is empty');
    } else if (!reversalReceipt.FiscalMemorySerialNumber) {
      status.addError('E405', 'FiscalMemorySerialNumber of the original receipt is empty');
    } else if (!this._reversalDateTimeText(reversalReceipt.ReceiptDateTime)) {
      status.addError('E405', 'ReceiptDateTime of the original receipt is empty or not a date');
    }
    return status;
  }

  async printReversalReceipt(reversalReceipt) {
    const validation = this.validateReversalReceipt(reversalReceipt);
    if (!validation.Ok) return validation;
    const doc = { ...reversalReceipt, Payments: [] };
    const status = await this._printFiscalDocument(doc, () => this._openReversalReceipt(doc), 'E200');
    for (const m of validation.Messages) status.addMessage(m);
    return status;
  }

  // ─── Cash in / out ──────────────────────────────────────────────────────

  /**
   * 0x46 <Amount>: a bare signed amount, positive in, negative out — what
   * ErpNet.FP sends. Answers ExitCode,CashSum,ServIn,ServOut; ExitCode F means
   * not done (not enough cash, or a receipt is open), which ErpNet.FP does not
   * check and this driver reports as an error.
   */
  async _moneyTransfer(transferAmount, sign, failCode) {
    const validation = this.validateTransferAmount(transferAmount);
    if (!validation.Ok) return validation;
    if (!(transferAmount.Amount > 0)) {
      validation.addError('E403', 'Amount should be positive number');
      return validation;
    }
    const status = new DeviceStatusWithCashAmount();
    try {
      const answer = await this._request(CMD.MoneyTransfer, (sign * transferAmount.Amount).toFixed(2));
      if (answer.split(',')[0] === 'F') {
        status.addError(failCode, sign > 0
          ? `Deposit refused by the device (${answer}); is a receipt open?`
          : `Withdrawal refused by the device (${answer}): not enough cash, or a receipt is open`);
      } else {
        status.Amount = transferAmount.Amount;
      }
    } catch (e) {
      this._addFailure(status, e, failCode);
    }
    return status;
  }

  async printMoneyDeposit(transferAmount) {
    return this._moneyTransfer(transferAmount, 1, 'E300');
  }

  async printMoneyWithdraw(transferAmount) {
    return this._moneyTransfer(transferAmount, -1, 'E301');
  }

  // ─── Reset ──────────────────────────────────────────────────────────────

  /**
   * ErpNet.FP's reset: cancel, pay in full, close, then report the status.
   *
   * An unpaid receipt is cancelled by the first step and the other two are
   * refused. A receipt whose payment has started cannot be cancelled, so it is
   * paid up in cash and closed — the only way to free the device. Each step
   * is expected to be refused when there is nothing for it to do.
   */
  async reset(_credentials) {
    for (const [cmd, data] of [
      [CMD.AbortFiscalReceipt, null],
      [CMD.FiscalReceiptTotal, '\t'],
      [CMD.CloseFiscalReceipt, null],
    ]) {
      try {
        await this._sendCommand(cmd, data);
      } catch (_) { /* nothing to do at this step */ }
    }
    return this.checkStatus();
  }
}

/**
 * The 0x5A answer.
 *
 * ErpNet.FP accepts exactly seven fields — model 0, firmware 2, serial 5,
 * FM 6 — which is what the devices at the shops answer. The protocol document
 * shows six (Name, FwRev FwDate FwTime, Chk, Sw, Ser, FM). Both are read: the
 * serial and the FM number are the last two fields either way.
 */
export function parseEltradeDeviceInfo(rawDeviceInfo, autoDetect) {
  const fields = (rawDeviceInfo || '').split(',');
  if (fields.length !== 7 && fields.length !== 6) {
    throw new InvalidDeviceInfoException(
      `rawDeviceInfo must contain 7 comma-separated items for '${DRIVER_NAME}': ${rawDeviceInfo}`);
  }
  const n = fields.length;
  const serialNumber = fields[n - 2].trim();
  if (autoDetect && (serialNumber.length !== 8 || !serialNumber.startsWith(SERIAL_NUMBER_PREFIX))) {
    throw new InvalidDeviceInfoException(
      `serial number must begin with ${SERIAL_NUMBER_PREFIX} and be with length 8 characters for '${DRIVER_NAME}'`);
  }
  const info = new DeviceInfo();
  info.SerialNumber = serialNumber;
  info.FiscalMemorySerialNumber = fields[n - 1].trim();
  info.Model = fields[0].trim();
  info.FirmwareVersion = fields[n === 7 ? 2 : 1].trim();
  info.Manufacturer = 'Eltrade';
  info.ItemTextMaxLength = ITEM_TEXT_MAX_LENGTH;
  info.CommentTextMaxLength = COMMENT_TEXT_MAX_LENGTH;
  info.OperatorPasswordMaxLength = OPERATOR_PASSWORD_MAX_LENGTH;
  info.SupportsPeriodReport = true;
  return info;
}

export class BgEltradeIslFiscalPrinterDriver extends FiscalPrinterDriver {
  get driverName() {
    return DRIVER_NAME;
  }

  async connect(channel, serviceOptions, autoDetect = true, options = null) {
    const printer = new BgEltradeIslFiscalPrinter(channel, serviceOptions, options);
    const cacheKey = `isl.${channel.descriptor}.${DRIVER_NAME}`;

    let rawDeviceInfo = this.cache.get(cacheKey);
    if (!rawDeviceInfo) {
      rawDeviceInfo = await printer.getRawDeviceInfo();
      this.cache.store(cacheKey, rawDeviceInfo, 30000);
    }
    printer.info = parseEltradeDeviceInfo(rawDeviceInfo, autoDetect);

    try {
      printer.info.TaxIdentificationNumber = await printer.getTaxIdentificationNumber();
    } catch (e) {
      logger.debug(`Eltrade ${printer.info.SerialNumber}: tax number not read (${e.message})`);
    }

    if (serviceOptions) {
      // Per-device settings from PrintersProperties.<serial>, as in ErpNet.FP.
      serviceOptions.remapPaymentTypes(printer.info, printer.paymentTypeMappings);
      serviceOptions.reconfigurePrinterOptions(printer.info, printer._options);
      serviceOptions.reconfigurePrinterConstants(printer.info);
    }
    printer.info.SupportedPaymentTypes = printer.getSupportedPaymentTypes();
    printer.info.SupportsSubTotalAmountModifiers = true;
    return printer;
  }
}
