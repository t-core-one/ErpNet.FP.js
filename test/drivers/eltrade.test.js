import { describe, it, expect, beforeEach } from 'vitest';
import iconv from 'iconv-lite';
import {
  BgEltradeIslFiscalPrinter,
  BgEltradeIslFiscalPrinterDriver,
  ELTRADE_STATUS_BITS,
  eltradeStatusMessages,
  parseEltradeAnswer,
  parseEltradeDeviceInfo,
} from '../../src/Drivers/BgEltrade/BgEltradeIslFiscalPrinter.js';
import { BgIslFiscalPrinter } from '../../src/Drivers/BgIslFiscalPrinter.js';
import { ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { InvalidDeviceInfoException } from '../../src/Exceptions/InvalidDeviceInfoException.js';
import { InvalidResponseException } from '../../src/Exceptions/InvalidResponseException.js';
import { ItemType, PriceModifierType, TaxGroup } from '../../src/Core/Item.js';
import { PaymentType } from '../../src/Core/Payment.js';
import { ReversalReason } from '../../src/Core/ReversalReceipt.js';
import { EltradeDevice } from '../../tools/eltrade-emulator.js';

// Wire-level tests of the Eltrade driver, from the Eltrade ISL protocol
// document and ErpNet.FP's BgEltradeIslFiscalPrinter (the .NET driver at the
// shops). The device side is the emulator's EltradeDevice, in memory, or a
// scripted byte stream where the link layer itself is under test.

const SERIAL = 'ED999999';
const FM = '44999999';
const USN = (n) => `${SERIAL}-0001-${String(n).padStart(7, '0')}`;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let channelNo = 0;
/** A channel wired straight to an in-memory device. */
function deviceChannel(device) {
  const ch = {
    descriptor: `mem://eltrade-${++channelNo}`, // the device-info cache is keyed on this
    out: [],
    writes: [],
    async write(buf) {
      ch.writes.push(Buffer.from(buf));
      ch.out.push(...device.receive(Buffer.from(buf)));
    },
    async read() { return ch.out.shift() || Buffer.alloc(0); },
  };
  return ch;
}

/**
 * A channel whose answers are scripted: script(frame, writeIndex) returns
 * [{ at: ms after the write, bytes }].
 */
function scriptedChannel(script) {
  const ch = {
    descriptor: `scripted://${++channelNo}`,
    writes: [],
    queue: [],
    async write(buf) {
      const t0 = Date.now();
      for (const { at, bytes } of script(Buffer.from(buf), ch.writes.length)) {
        ch.queue.push({ due: t0 + (at || 0), bytes });
      }
      ch.writes.push(Buffer.from(buf));
    },
    async read() {
      const now = Date.now();
      if (ch.queue.length && ch.queue[0].due <= now) return ch.queue.shift().bytes;
      await sleep(5);
      return Buffer.alloc(0);
    },
  };
  return ch;
}

/** An answer frame: 01 LEN SEQ CMD DATA 04 STATUS 05 BCC 03. */
function answer(seq, cmd, text = '', status = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80]) {
  const data = iconv.encode(text, 'cp1251');
  const body = [0x20 + 11 + data.length, seq, cmd, ...data, 0x04, ...status, 0x05];
  let sum = 0;
  for (const b of body) sum += b;
  const bcc = [(sum >> 12) & 15, (sum >> 8) & 15, (sum >> 4) & 15, sum & 15].map((x) => x + 0x30);
  return Buffer.from([0x01, ...body, ...bcc, 0x03]);
}

async function connect(device, serviceOptions = new ServiceOptions(), autoDetect = true) {
  const ch = deviceChannel(device);
  const printer = await new BgEltradeIslFiscalPrinterDriver().connect(ch, serviceOptions, autoDetect);
  return { printer, ch };
}

/** What the device was sent, as [cmd, data] — the wire contract. */
const sent = (device) => device.commands.map((c) => [c.cmd, c.data]);

function sale(text, price, qty = 1, extra = {}) {
  return { Type: ItemType.Sale, Text: text, UnitPrice: price, Quantity: qty, TaxGroup: TaxGroup.TaxGroup2, ...extra };
}

function printerOnly() {
  const p = new BgEltradeIslFiscalPrinter({ descriptor: 'none', write: async () => {}, read: async () => Buffer.alloc(0) }, null);
  p.info = parseEltradeDeviceInfo(`A3,1.00BG,04Feb19 1200,A1B2,0000,${SERIAL},${FM}`, true);
  return p;
}

// ─── Framing ─────────────────────────────────────────────────────────────────

describe('Eltrade framing', () => {
  it('builds the host frame 01 LEN SEQ CMD DATA 05 BCC 03', () => {
    const p = printerOnly();
    // LEN 0x20+4+1, SEQ 0x21, CMD 0x90, 'A', 05; sum 0x11C -> '0' '1' '1' '<'
    expect([...p._buildHostFrame(0x21, 0x90, Buffer.from('A'))])
      .toEqual([0x01, 0x25, 0x21, 0x90, 0x41, 0x05, 0x30, 0x31, 0x31, 0x3c, 0x03]);
  });

  it('reads data and status from an answer frame', () => {
    const a = parseEltradeAnswer(answer(0x21, 0x71, '0000123'));
    expect(a.seq).toBe(0x21);
    expect(a.cmd).toBe(0x71);
    expect(a.data.toString()).toBe('0000123');
    expect([...a.status]).toEqual([0x80, 0x80, 0x80, 0x80, 0x80, 0x80]);
  });

  it('refuses an answer whose checksum does not match', () => {
    const bad = answer(0x21, 0x71, '0000123');
    bad[bad.length - 2] ^= 1;
    expect(parseEltradeAnswer(bad).error).toMatch(/checksum/);
  });

  it('refuses an answer with a status field of the wrong width', () => {
    const frame = answer(0x21, 0x71, 'x', [0x80, 0x80, 0x80, 0x80, 0x80]);
    expect(parseEltradeAnswer(frame).error).toMatch(/malformed/);
  });
});

// ─── Link layer ──────────────────────────────────────────────────────────────

describe('Eltrade link layer (SYN, NAK, checksum, sequence)', () => {
  it('keeps waiting while the device sends SYN, without writing again', async () => {
    const ch = scriptedChannel((frame) => {
      const out = [];
      for (let t = 30; t <= 330; t += 30) out.push({ at: t, bytes: Buffer.from([0x16]) });
      out.push({ at: 360, bytes: answer(frame[2], frame[3], '15-12-26 10:20:30') });
      return out;
    });
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    // 100 ms would time out long before the answer without the SYNs.
    const data = await p._sendCommand(0x3e, null, 6, 100);
    expect(data.toString()).toBe('15-12-26 10:20:30');
    expect(ch.writes).toHaveLength(1);
  });

  it('writes the same frame again at once on NAK', async () => {
    const ch = scriptedChannel((frame, n) => (n === 0
      ? [{ at: 1, bytes: Buffer.from([0x15]) }]
      : [{ at: 1, bytes: answer(frame[2], frame[3], '0000007') }]));
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    const started = Date.now();
    expect((await p._sendCommand(0x71, null)).toString()).toBe('0000007');
    expect(ch.writes).toHaveLength(2);
    expect(ch.writes[1].equals(ch.writes[0])).toBe(true); // same SEQ
    expect(Date.now() - started).toBeLessThan(1000);      // no timeout waited out
  });

  it('asks again for an answer with a bad checksum', async () => {
    const ch = scriptedChannel((frame, n) => {
      const a = answer(frame[2], frame[3], '0000007');
      if (n === 0) a[a.length - 2] ^= 1;
      return [{ at: 1, bytes: a }];
    });
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    expect((await p._sendCommand(0x71, null)).toString()).toBe('0000007');
    expect(ch.writes).toHaveLength(2);
    expect(ch.writes[1].equals(ch.writes[0])).toBe(true);
  });

  it('skips a late answer to an earlier request', async () => {
    const ch = scriptedChannel((frame) => [
      { at: 1, bytes: answer(frame[2] - 1, 0x31, '') },          // late, other request
      { at: 5, bytes: answer(frame[2], frame[3], '0000042') },
    ]);
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    expect((await p._sendCommand(0x71, null)).toString()).toBe('0000042');
    expect(ch.writes).toHaveLength(1);
  });

  it('gives up after the allowed writes with no answer', async () => {
    const ch = scriptedChannel(() => []);
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    await expect(p._sendCommand(0x71, null, 2, 40)).rejects.toBeInstanceOf(InvalidResponseException);
    expect(ch.writes).toHaveLength(2);
  });

  it('throws a device refusal with the device code and the answer', async () => {
    const ch = scriptedChannel((frame) => [{ at: 1, bytes: answer(frame[2], frame[3], 'x', [0x80, 0x82, 0x80, 0x80, 0x80, 0x80]) }]);
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    const err = await p._sendCommand(0x31, 'X\tБ1.00').catch((e) => e);
    expect(err.code).toBe('E404');
    expect(err.message).toMatch(/0x31.*E404/);
    expect(err.statusErrors.map((e) => e.code)).toEqual(['E404']);
    expect(err.responseData.toString()).toBe('x');
    expect(ch.writes).toHaveLength(1); // a refusal is not retried
  });

  it('a repeated sequence number is answered, not executed, by the device', async () => {
    const device = new EltradeDevice({ startCash: 100 });
    device.inject.drop = 1; // carried out, answer lost
    const ch = deviceChannel(device);
    const p = new BgEltradeIslFiscalPrinter(ch, null);
    await p._sendCommand(0x46, '10.00', 6, 50);
    expect(ch.writes).toHaveLength(2);
    expect(device.cash).toBe(110); // once, not twice
  });

  it('is Eltrade-only: the shared ISL driver keeps its own send path', () => {
    expect(BgEltradeIslFiscalPrinter.prototype._sendCommand)
      .not.toBe(BgIslFiscalPrinter.prototype._sendCommand);
    expect(BgIslFiscalPrinter.prototype.describeStatusErrors.call({}, Buffer.from([0x84, 0x80, 0x80, 0x80, 0x80, 0x80])))
      .toEqual([]); // E103 is not an error for the other ISL drivers
  });
});

// ─── Status bytes ────────────────────────────────────────────────────────────

describe('Eltrade status bytes', () => {
  it('a healthy device in fiscal mode reports no error', () => {
    // display missing, EIK, FM set, formatted, fiscal mode, tax rates
    const healthy = Buffer.from([0x88, 0x80, 0x80, 0x80, 0x86, 0x9a]);
    const messages = eltradeStatusMessages(healthy);
    expect(messages.filter((m) => m.type === 'error')).toEqual([]);
    expect(printerOnly().describeStatusErrors(healthy)).toEqual([]);
  });

  it.each(ELTRADE_STATUS_BITS.filter((b) => b[4] === 'error'))(
    'byte %i bit %i is error %s', (byte, bit, code) => {
      const status = [0x80, 0x80, 0x80, 0x80, 0x80, 0x80];
      status[byte] |= 1 << bit;
      expect(printerOnly().describeStatusErrors(Buffer.from(status))[0]).toMatch(new RegExp(`^${code} `));
    });

  it('paper low, KLEN near end and FM nearly full are warnings', () => {
    const status = Buffer.from([0x80, 0x80, 0x80 | 0x02 | 0x10, 0x80, 0x80 | 0x08, 0x80]);
    expect(printerOnly().describeStatusErrors(status)).toEqual([]);
    expect(eltradeStatusMessages(status).filter((m) => m.type === 'warning').map((m) => m.code))
      .toEqual(['W301', 'W202', 'W201']);
  });

  it('ignores bit 7 and the switches in byte 3', () => {
    expect(printerOnly().describeStatusErrors(Buffer.from([0x80, 0x80, 0x80, 0xff, 0x80, 0x80]))).toEqual([]);
  });
});

// ─── Device information ─────────────────────────────────────────────────────

describe('0x5A device information', () => {
  it('reads the seven fields as ErpNet.FP does: model 0, firmware 2, serial 5, FM 6', () => {
    const info = parseEltradeDeviceInfo('ELTRADE A3,1.00BG,04Feb19 1200,A1B2,0000,ED342268,44123456', true);
    expect(info).toMatchObject({
      Model: 'ELTRADE A3', FirmwareVersion: '04Feb19 1200', SerialNumber: 'ED342268',
      FiscalMemorySerialNumber: '44123456', Manufacturer: 'Eltrade',
      ItemTextMaxLength: 30, CommentTextMaxLength: 46, OperatorPasswordMaxLength: 8,
    });
  });

  it('also reads the six fields of the protocol document', () => {
    const info = parseEltradeDeviceInfo('ELTRADE A3,1.00BG 04Feb19 1200,A1B2,0000,ED342897,44654321', true);
    expect(info.SerialNumber).toBe('ED342897');
    expect(info.FiscalMemorySerialNumber).toBe('44654321');
    expect(info.FirmwareVersion).toBe('1.00BG 04Feb19 1200');
  });

  it('auto-detection takes only an 8-character ED serial', () => {
    expect(() => parseEltradeDeviceInfo('FP-700,x,x,x,x,DT970048,02000000', true)).toThrow(InvalidDeviceInfoException);
    expect(() => parseEltradeDeviceInfo('A3,x,x,x,x,ED12345,44000000', true)).toThrow(InvalidDeviceInfoException);
    expect(parseEltradeDeviceInfo('A3,x,x,x,x,XX000001,44000000', false).SerialNumber).toBe('XX000001');
  });

  it('refuses any other field count', () => {
    expect(() => parseEltradeDeviceInfo('a,b,c,d,e', false)).toThrow(InvalidDeviceInfoException);
  });

  it('connects: 0x5A "1", then the tax number from 0x63', async () => {
    const device = new EltradeDevice({ serial: 'ED342268', fm: '44123456', taxNumber: '123456789' });
    const { printer } = await connect(device);
    expect(sent(device)).toEqual([['0x5a', '1'], ['0x63', '']]);
    expect(printer.info.SerialNumber).toBe('ED342268');
    expect(printer.info.TaxIdentificationNumber).toBe('123456789');
    expect(printer.info.SupportsSubTotalAmountModifiers).toBe(true);
    expect(printer.info.SupportedPaymentTypes).toContain(PaymentType.Card);
  });

  it('connects to a device answering the six-field layout', async () => {
    const { printer } = await connect(new EltradeDevice({ infoFields: 6 }));
    expect(printer.info.SerialNumber).toBe(SERIAL);
    expect(printer.info.FiscalMemorySerialNumber).toBe(FM);
  });

  it('takes payment mappings and options per serial from PrintersProperties', async () => {
    const options = new ServiceOptions();
    options.PrintersProperties = {
      [SERIAL]: {
        PaymentTypeMappings: { [PaymentType.Card]: 'C' },
        PrinterOptions: { 'Operator.Name': 'Каса 1' },
      },
    };
    const { printer } = await connect(new EltradeDevice(), options);
    expect(printer.getPaymentTypeText(PaymentType.Card)).toBe('C');
    expect(printer._formatOpenReceipt({ UniqueSaleNumber: USN(1) })).toBe(`Каса 1,${USN(1)}`);
  });
});

// ─── Command formats ─────────────────────────────────────────────────────────

describe('command formats', () => {
  let p;
  beforeEach(() => { p = printerOnly(); });

  it('opens with the operator NAME and the УНП: 0x90 <OperName>,<UNP>', () => {
    expect(p._formatOpenReceipt({ Operator: 'Мария', UniqueSaleNumber: USN(1) })).toBe(`Мария,${USN(1)}`);
  });

  it('without an operator uses Operator.Name, default "Operator", and sends no password', () => {
    expect(p._formatOpenReceipt({ UniqueSaleNumber: USN(1), OperatorPassword: '0000' })).toBe(`Operator,${USN(1)}`);
    const named = new BgEltradeIslFiscalPrinter(null, null, { 'Operator.Name': 'Каса' });
    expect(named._formatOpenReceipt({ UniqueSaleNumber: USN(1) })).toBe(`Каса,${USN(1)}`);
  });

  it('a comma in the operator name cannot split the header', () => {
    expect(p._formatOpenReceipt({ Operator: 'Иванов, И.', UniqueSaleNumber: USN(1) })).toBe(`Иванов  И.,${USN(1)}`);
  });

  it('maps storno reasons to O, R, T', () => {
    expect(p.getReversalReasonText(ReversalReason.OperatorError)).toBe('O');
    expect(p.getReversalReasonText(ReversalReason.Refund)).toBe('R');
    expect(p.getReversalReasonText(ReversalReason.TaxBaseReduction)).toBe('T');
    expect(p.getReversalReasonText(undefined)).toBe('O');
  });

  it('opens a storno: <OperName>,<UNP>,S,<FMIN>,<Reason>,<num>,<YYYY-MM-DDThh:mm:ss>', () => {
    expect(p._formatOpenReversalReceipt({
      Operator: 'Мария', UniqueSaleNumber: USN(2), FiscalMemorySerialNumber: FM,
      Reason: ReversalReason.Refund, ReceiptNumber: '0000123', ReceiptDateTime: '2026-12-15T10:20:30',
    })).toBe(`Мария,${USN(2)},S,${FM},R,0000123,2026-12-15T10:20:30`);
  });

  it('takes a time without a zone literally and converts a zoned time to local time', () => {
    expect(p._reversalDateTimeText('2026-12-15T10:20:30.000')).toBe('2026-12-15T10:20:30');
    expect(p._reversalDateTimeText('2026-12-15 10:20')).toBe('2026-12-15T10:20:00');
    const local = new Date(2026, 11, 15, 10, 20, 30);
    expect(p._reversalDateTimeText(local)).toBe('2026-12-15T10:20:30');
    expect(p._reversalDateTimeText(local.toISOString())).toBe('2026-12-15T10:20:30');
    expect(p._reversalDateTimeText('yesterday')).toBe(null);
    expect(p._reversalDateTimeText(null)).toBe(null);
  });

  it('sells: <text 30><Tab><tax letter><price>*<qty>', () => {
    expect(p._formatSale(sale('Кафе еспресо с мляко и захар голямо', 2.5, 2)))
      .toBe('Кафе еспресо с мляко и захар г\tБ2.50*2');
    expect(p._formatSale(sale('Кафе', 2.5, 0))).toBe('Кафе\tБ2.50');
    expect(p._formatSale(sale('Сирене', 12.4, 0.3333333))).toBe('Сирене\tБ12.40*0.333');
    expect(p._formatSale({ ...sale('Хляб', 1.2), TaxGroup: TaxGroup.TaxGroup1 })).toBe('Хляб\tА1.20*1');
  });

  it('sells by department: <text><Tab><dept><Tab><price>', () => {
    expect(p._formatSale(sale('Услуга', 10, 1, { Department: 3 }))).toBe('Услуга\t3\t10.00*1');
  });

  it('item modifiers: ",perc" and ";abs" as the Eltrade protocol defines', () => {
    const mod = (type, value) => p._formatSale(sale('X', 10, 1, { PriceModifierType: type, PriceModifierValue: value }));
    expect(mod(PriceModifierType.DiscountPercent, 10)).toBe('X\tБ10.00*1,-10.00');
    expect(mod(PriceModifierType.SurchargePercent, 5)).toBe('X\tБ10.00*1,5.00');
    expect(mod(PriceModifierType.DiscountAmount, 1)).toBe('X\tБ10.00*1;-1.00');
    expect(mod(PriceModifierType.SurchargeAmount, 2)).toBe('X\tБ10.00*1;2.00');
  });

  it('uses the Eltrade payment letters', () => {
    expect(p.getPaymentTypeText(PaymentType.Cash)).toBe('P');
    expect(p.getPaymentTypeText(PaymentType.Card)).toBe('L');
    expect(p.getPaymentTypeText(PaymentType.Bank)).toBe('M');
    expect(p.getPaymentTypeText(PaymentType.Coupons)).toBe('C');
    expect(() => p.getPaymentTypeText(PaymentType.Change)).toThrow();
  });

  it('has ErpNet.FP\'s default options', () => {
    expect(p.getDefaultOptions()).toEqual({
      'Operator.ID': '1', 'Operator.Name': 'Operator', 'Operator.Password': '1',
      'Administrator.ID': '20', 'Administrator.Password': '9999',
    });
  });
});

// ─── Receipts on the device ─────────────────────────────────────────────────

describe('fiscal receipt', () => {
  it('sends ErpNet.FP\'s sequence and returns the receipt info', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;

    const result = await printer.printReceipt({
      UniqueSaleNumber: USN(1),
      Operator: 'Мария',
      Items: [
        { Type: ItemType.Comment, Text: 'Коментар, който е по-дълъг от четиридесет и шест знака и се реже' },
        sale('Кафе', 2.5, 2),
        { Type: ItemType.FooterComment, Text: 'Благодарим!' },
        { Type: ItemType.DiscountAmount, Amount: 0.5 },
      ],
      Payments: [
        { PaymentType: PaymentType.Card, Amount: 2 },
        { PaymentType: PaymentType.Cash, Amount: 5 },
        { PaymentType: PaymentType.Change, Amount: -2.5 },
      ],
    });

    expect(result.Ok).toBe(true);
    expect(sent(device)).toEqual([
      ['0x3c', ''],                                   // cancel a leftover receipt (refused: none)
      ['0x90', `Мария,${USN(1)}`],
      ['0x36', 'Коментар, който е по-дълъг от четиридесет и ше'],
      ['0x31', 'Кафе\tБ2.50*2'],
      ['0x33', '10;-0.50'],
      ['0x4c', 'T'],
      ['0x3e', ''],
      ['0x35', '\tL2.00'],
      ['0x35', '\tP5.00'],                            // the change line is not sent
      ['0x36', 'Благодарим!'],                        // footer after the payments
      ['0x38', ''],
      ['0x71', ''],
    ]);
    expect(device.commands[0].refused).toBe('mode');
    expect(result.ReceiptNumber).toBe('0000001');
    expect(result.FiscalMemorySerialNumber).toBe(FM);
    expect(result.ReceiptAmount).toBeCloseTo(4.5, 2);
    expect(result.ReceiptDateTime).toBeInstanceOf(Date);
    expect(device.receipt).toBe(null);
    expect(device.receipts[0].change).toBeCloseTo(2.5, 2);
  });

  it('pays everything in cash when there are no payments', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    const result = await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('X', 3)] });
    expect(result.Ok).toBe(true);
    expect(sent(device)).toContainEqual(['0x35', '\t']);
    expect(device.cash).toBe(3);
  });

  it('does not send a 0.00 payment line, which would leave the paid receipt open', async () => {
    // Odoo 15 adds a 0.00 line when a payment method is tapped on a paid order.
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;
    const result = await printer.printReceipt({
      UniqueSaleNumber: USN(1), Items: [sale('Банер', 0.49)],
      Payments: [
        { PaymentType: PaymentType.Cash, Amount: 0.49 },
        { PaymentType: PaymentType.Cash, Amount: 0 },
      ],
    });
    expect(result.Ok).toBe(true);
    expect(sent(device).filter(([cmd]) => cmd === '0x35')).toEqual([['0x35', '\tP0.49']]);
    expect(device.receipt).toBe(null);
    expect(device.receipts).toHaveLength(1);
    expect(result.ReceiptNumber).toBe('0000001');
  });

  it('stops paying once the device answers R (paid in full), with W303 for the rest', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;
    const result = await printer.printReceipt({
      UniqueSaleNumber: USN(1), Items: [sale('X', 3)],
      Payments: [
        { PaymentType: PaymentType.Card, Amount: 3 },
        { PaymentType: PaymentType.Cash, Amount: 2 },
      ],
    });
    expect(result.Ok).toBe(true);
    expect(sent(device).filter(([cmd]) => cmd === '0x35')).toEqual([['0x35', '\tL3.00']]);
    expect(result.Messages).toContainEqual(expect.objectContaining({ Type: 'warning', Code: 'W303' }));
    expect(device.receipt).toBe(null);
    expect(device.cash).toBe(0);
  });

  it('cancels a short receipt before any payment, so nothing stays open', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    const result = await printer.printReceipt({
      UniqueSaleNumber: USN(1), Items: [sale('X', 3)],
      Payments: [{ PaymentType: PaymentType.Card, Amount: 2.99 }],
    });
    expect(result.Ok).toBe(false);
    expect(result.Messages[0]).toMatchObject({ Code: 'E403' });
    expect(result.Messages[0].Text).toMatch(/short by 0\.01/);
    expect(sent(device).some(([cmd]) => cmd === '0x35')).toBe(false);
    expect(sent(device).at(-1)).toEqual(['0x3c', '']);
    expect(device.receipt).toBe(null);
  });

  it('does not compare the payments with another receipt\'s total', async () => {
    // Should a device answer 0x4C with the LAST receipt's figures while one is
    // open, the early check must stand aside rather than cancel a good sale.
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('Голямо', 50)] });
    device._receiptStatus = () => ({ text: '0,0001,+00005000,+00005000' });
    device.commands.length = 0;
    const result = await printer.printReceipt({
      UniqueSaleNumber: USN(2), Items: [sale('Малко', 5)],
      Payments: [{ PaymentType: PaymentType.Card, Amount: 5 }],
    });
    expect(result.Ok).toBe(true);
    expect(sent(device)).toContainEqual(['0x35', '\tL5.00']);
    expect(device.receipts.at(-1).subtotal).toBe(5);
  });

  it('reports the device\'s own refusal code (no paper)', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.fault = { paper: true };
    const result = await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('X', 1)] });
    expect(result.Ok).toBe(false);
    expect(result.Messages.map((m) => m.Code)).toContain('E301');
    expect(device.receipt).toBe(null);
  });

  it('refuses an УНП of another device (the emulator checks the prefix)', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    const result = await printer.printReceipt({ UniqueSaleNumber: 'DT970048-0001-0000001', Items: [sale('X', 1)] });
    expect(result.Ok).toBe(false);
    expect(result.Messages.map((m) => m.Code)).toContain('E401');
  });

  it('a receipt left open after payment blocks the next one with a hint; Reset finishes it', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    // An interrupted job: opened, sold, paid in part — no longer cancellable.
    await printer._sendCommand(0x90, `Operator,${USN(1)}`);
    await printer._sendCommand(0x31, 'X\tБ5.00');
    await printer._sendCommand(0x35, '\tL2.00');

    const blocked = await printer.printReceipt({ UniqueSaleNumber: USN(2), Items: [sale('Y', 1)] });
    expect(blocked.Ok).toBe(false);
    expect(blocked.Messages.map((m) => m.Code)).toContain('E404');
    expect(blocked.Messages.map((m) => m.Text).join(' ')).toMatch(/Reset finishes it/);

    device.commands.length = 0;
    const reset = await printer.reset({});
    expect(sent(device)).toEqual([['0x3c', ''], ['0x35', '\t'], ['0x38', ''], ['0x3e', '']]);
    expect(reset.Ok).toBe(true);
    expect(device.receipt).toBe(null);
    expect(device.receipts.at(-1).payments).toEqual([{ mode: 'L', amount: 2 }, { mode: 'P', amount: 3 }]);

    const next = await printer.printReceipt({ UniqueSaleNumber: USN(2), Items: [sale('Y', 1)] });
    expect(next.Ok).toBe(true);
  });

  it('Reset cancels an unpaid open receipt', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    await printer._sendCommand(0x90, `Operator,${USN(1)}`);
    await printer._sendCommand(0x31, 'X\tБ5.00');
    const reset = await printer.reset({});
    expect(reset.Ok).toBe(true);
    expect(device.receipt).toBe(null);
    expect(device.receipts).toHaveLength(0); // cancelled, not printed as a sale
  });

  it('a failed close after payment says the receipt stays open', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    const orig = device._close.bind(device);
    device._close = () => { device.fault = { cover: true }; return orig(); };
    const result = await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('X', 1)] });
    expect(result.Ok).toBe(false);
    expect(result.Messages.map((m) => m.Code)).toContain('E302');
    expect(result.Messages.map((m) => m.Text).join(' ')).toMatch(/keeps the receipt open/);
  });
});

describe('storno', () => {
  const storno = (extra = {}) => ({
    UniqueSaleNumber: USN(2),
    Operator: 'Мария',
    Reason: ReversalReason.Refund,
    ReceiptNumber: '0000001',
    ReceiptDateTime: '2026-12-15T10:20:30',
    FiscalMemorySerialNumber: FM,
    Items: [sale('Кафе', 2.5)],
    Payments: [{ PaymentType: PaymentType.Card, Amount: 2.5 }],
    ...extra,
  });

  it('opens with the S record and refunds in cash, dropping the payments with W302', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;
    const result = await printer.printReversalReceipt(storno());
    expect(result.Ok).toBe(true);
    expect(sent(device)).toEqual([
      ['0x3c', ''],
      ['0x90', `Мария,${USN(2)},S,${FM},R,0000001,2026-12-15T10:20:30`],
      ['0x31', 'Кафе\tБ2.50*1'],
      ['0x4c', 'T'],
      ['0x3e', ''],
      ['0x35', '\t'],
      ['0x38', ''],
      ['0x71', ''],
    ]);
    expect(result.Messages).toContainEqual(expect.objectContaining({ Type: 'warning', Code: 'W302' }));
    expect(device.receipts[0].kind).toBe('storno');
  });

  it('does not change the caller\'s request', async () => {
    const { printer } = await connect(new EltradeDevice());
    const request = storno();
    await printer.printReversalReceipt(request);
    expect(request.Payments).toHaveLength(1);
  });

  it.each([
    ['ReceiptNumber', { ReceiptNumber: '' }],
    ['FiscalMemorySerialNumber', { FiscalMemorySerialNumber: '' }],
    ['ReceiptDateTime', { ReceiptDateTime: 'not a date' }],
  ])('needs the original %s (E405)', async (field, change) => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;
    const result = await printer.printReversalReceipt(storno(change));
    expect(result.Ok).toBe(false);
    expect(result.Messages.find((m) => m.Type === 'error')).toMatchObject({ Code: 'E405' });
    expect(result.Messages.find((m) => m.Type === 'error').Text).toContain(field);
    expect(device.commands).toHaveLength(0);
  });
});

// ─── Cash, reports, status ──────────────────────────────────────────────────

describe('cash in and out', () => {
  it('sends a bare signed amount, as ErpNet.FP\'s MoneyTransfer', async () => {
    const device = new EltradeDevice({ startCash: 30 });
    const { printer } = await connect(device);
    device.commands.length = 0;
    expect((await printer.printMoneyDeposit({ Amount: 50 })).Ok).toBe(true);
    expect((await printer.printMoneyWithdraw({ Amount: 20.5 })).Ok).toBe(true);
    expect(sent(device)).toEqual([['0x46', '50.00'], ['0x46', '-20.50']]);
    expect(device.cash).toBeCloseTo(59.5, 2);
    expect((await printer.cash()).Amount).toBeCloseTo(59.5, 2);
  });

  it('reports a refused withdrawal (F: not enough cash)', async () => {
    const device = new EltradeDevice({ startCash: 10 });
    const { printer } = await connect(device);
    const result = await printer.printMoneyWithdraw({ Amount: 20 });
    expect(result.Ok).toBe(false);
    expect(result.Messages[0].Code).toBe('E301');
    expect(device.cash).toBe(10);
  });

  it('refuses a zero or negative amount without asking the device (E403)', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.commands.length = 0;
    expect((await printer.printMoneyWithdraw({ Amount: -5 })).Messages[0].Code).toBe('E403');
    expect((await printer.printMoneyDeposit({ Amount: 0 })).Messages[0].Code).toBe('E403');
    expect(device.commands).toHaveLength(0);
  });
});

describe('reports, duplicate, status', () => {
  it('X is 0x45 "2", Z is 0x45 alone, the duplicate 0x6D "1"', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('X', 1)] });
    device.commands.length = 0;
    expect((await printer.printDuplicate({})).Ok).toBe(true);
    expect((await printer.printXReport({})).Ok).toBe(true);
    expect((await printer.printZReport({})).Ok).toBe(true);
    const cmds = sent(device);
    expect(cmds).toContainEqual(['0x6d', '1']);
    expect(cmds).toContainEqual(['0x45', '2']);
    expect(cmds.at(-1)).toEqual(['0x45', '']);
    expect(device.zNumber).toBe(1);
  });

  it('a second duplicate is refused by the device', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    await printer.printReceipt({ UniqueSaleNumber: USN(1), Items: [sale('X', 1)] });
    await printer.printDuplicate({});
    expect((await printer.printDuplicate({})).Ok).toBe(false);
  });

  it('reads the device time and passes on warnings', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.fault = { paperLow: true };
    const status = await printer.checkStatus();
    expect(status.Ok).toBe(true);
    expect(status.DeviceDateTime).toBeInstanceOf(Date);
    expect(status.Messages).toContainEqual(expect.objectContaining({ Type: 'warning', Code: 'W301' }));
  });

  it('a clock that needs setting is an error, as in ErpNet.FP', async () => {
    const device = new EltradeDevice();
    const { printer } = await connect(device);
    device.fault = { clock: true };
    const status = await printer.checkStatus();
    expect(status.Ok).toBe(false);
    expect(status.Messages.map((m) => m.Code)).toContain('E103');
    // Setting the clock clears it.
    expect((await printer.setDateTime({ DeviceDateTime: new Date() })).Ok).toBe(true);
    expect((await printer.checkStatus()).Ok).toBe(true);
  });
});
