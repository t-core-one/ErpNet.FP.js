import { describe, it, expect } from 'vitest';
import iconv from 'iconv-lite';
import { BgDatecsPIslFiscalPrinter } from '../../src/Drivers/BgDatecs/BgDatecsPIslFiscalPrinter.js';
import { BgDatecsCIslFiscalPrinter } from '../../src/Drivers/BgDatecs/BgDatecsCIslFiscalPrinter.js';
import { BgDatecsXIslFiscalPrinter } from '../../src/Drivers/BgDatecs/BgDatecsXIslFiscalPrinter.js';

/**
 * Duplicate of the last receipt (command 0x6D).
 *
 * C and P require Count = 1 ("accepts only 1 as a value!"); X takes no
 * parameters. Getting this wrong is silent until someone at the till needs a
 * duplicate: the device answers with a refusal and nothing prints.
 */

const DUPLICATE = 0x6d;
const PROGRAMMING = 0xff;

function device(cls, script = () => Buffer.alloc(0)) {
  const p = Object.create(cls.prototype);
  p.info = {};
  const sent = [];
  p._sendCommand = async (cmd, data) => {
    sent.push({ cmd, data });
    return script(cmd, data);
  };
  return { p, sent };
}

describe('printDuplicate', () => {
  it.each([
    ['P', BgDatecsPIslFiscalPrinter],
    ['C', BgDatecsCIslFiscalPrinter],
  ])('sends Count = 1 on Datecs %s', async (_, cls) => {
    const { p, sent } = device(cls);
    const status = await p.printDuplicate({});
    expect(status.Ok).toBe(true);
    expect(sent).toEqual([{ cmd: DUPLICATE, data: '1' }]);
  });

  it('sends no parameters on Datecs X', async () => {
    const { p, sent } = device(BgDatecsXIslFiscalPrinter);
    const status = await p.printDuplicate({});
    expect(status.Ok).toBe(true);
    expect(sent).toEqual([{ cmd: DUPLICATE, data: null }]);
  });

  it('on X, says so when duplicates are switched off in the printer settings', async () => {
    const { p, sent } = device(BgDatecsXIslFiscalPrinter, (cmd) => {
      if (cmd === DUPLICATE) throw new Error('Device rejected command 0x6d with error code -111018');
      if (cmd === PROGRAMMING) return iconv.encode('0\t0\t', 'cp1251');
      return Buffer.alloc(0);
    });
    const status = await p.printDuplicate({});
    expect(status.Ok).toBe(false);
    expect(sent[1]).toEqual({ cmd: PROGRAMMING, data: 'DublReceipts\t\t\t' });
    expect(status.Messages[0].Code).toBe('E500');
    expect(status.Messages[0].Text).toMatch(/DublReceipts = 0/);
  });

  it('on X with duplicates enabled, gives the general reason', async () => {
    const { p } = device(BgDatecsXIslFiscalPrinter, (cmd) => {
      if (cmd === DUPLICATE) throw new Error('Device rejected command 0x6d with error code -111018');
      if (cmd === PROGRAMMING) return iconv.encode('0\t1\t', 'cp1251');
      return Buffer.alloc(0);
    });
    const status = await p.printDuplicate({});
    expect(status.Ok).toBe(false);
    expect(status.Messages[0].Text).toMatch(/only once/);
  });

  it('on P, a refusal says a duplicate prints only once', async () => {
    const { p, sent } = device(BgDatecsPIslFiscalPrinter, (cmd) => {
      if (cmd === DUPLICATE) throw new Error('Command is not permitted');
      return Buffer.alloc(0);
    });
    const status = await p.printDuplicate({});
    expect(status.Ok).toBe(false);
    expect(sent).toHaveLength(1);
    expect(status.Messages[0].Text).toMatch(/only once/);
  });
});
