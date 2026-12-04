import { describe, it, expect, vi, beforeEach } from 'vitest';
import logger from '../../src/logger.js';
import { ClockSyncService, msUntilNext } from '../../src/Service/ClockSyncService.js';
import { ClockSyncOptions, normalizeClockSync, ServiceOptions } from '../../src/Configuration/ServiceOptions.js';
import { PrintJobAction } from '../../src/Service/PrintJob.js';

/**
 * Daily printer-clock check. The property that matters: a fiscal clock is only
 * ever set from an NTP-synchronised system clock, only for a plausible
 * difference, and only through the job queue.
 */

const NOW = new Date(2027, 2, 29, 6, 30, 0); // the morning after a DST switch

function controller({ deviceTimes = {}, setResult = { Ok: true, Messages: [] } } = {}) {
  const jobs = [];
  const printers = Object.fromEntries(Object.keys(deviceTimes).map((id) => [id, { id }]));
  return {
    jobs,
    isReady: true,
    printers,
    async runAsync(job) {
      jobs.push({ id: job.printer.id, action: job.action, document: job.document });
      if (job.action === PrintJobAction.Status) {
        const t = deviceTimes[job.printer.id];
        return { Ok: true, Messages: [], DeviceDateTime: t };
      }
      if (job.action === PrintJobAction.SetDateTime) return setResult;
      throw new Error(`unexpected job ${job.action}`);
    },
  };
}

function service(ctl, { synced = true, options } = {}) {
  return new ClockSyncService(ctl, options || new ClockSyncOptions(), {
    isSynced: async () => synced,
    now: () => NOW,
  });
}

const sets = (ctl) => ctl.jobs.filter((j) => j.action === PrintJobAction.SetDateTime);

describe('ClockSyncService.runOnce', () => {
  beforeEach(() => {
    vi.restoreAllMocks();
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    vi.spyOn(logger, 'warn').mockImplementation(() => {});
    vi.spyOn(logger, 'error').mockImplementation(() => {});
  });

  it('sets a printer that missed a DST switch (an hour behind) to the system time', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() - 3600e3) } });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toBe('corrected (-1h0m0s)');
    expect(sets(ctl)).toEqual([{ id: 'DT1', action: PrintJobAction.SetDateTime, document: {} }]);
  });

  it('also sets one an hour ahead (the autumn case)', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() + 3604e3) } });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toBe('corrected (+1h0m4s)');
    expect(sets(ctl)).toHaveLength(1);
  });

  it('leaves a small drift alone', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() + 36e3) } });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toBe('ok (+36s)');
    expect(sets(ctl)).toHaveLength(0);
  });

  it('does nothing at all when the system clock is not NTP-synchronised', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() - 3600e3) } });
    const out = await service(ctl, { synced: false }).runOnce();
    expect(out.DT1).toMatch(/skipped/);
    expect(ctl.jobs).toHaveLength(0);
    expect(logger.warn).toHaveBeenCalled();
  });

  it('does nothing when synchronisation cannot be determined', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() - 3600e3) } });
    await service(ctl, { synced: null }).runOnce();
    expect(ctl.jobs).toHaveLength(0);
  });

  it('reports, but does not correct, a difference beyond MaxCorrectionMinutes', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() - 5 * 3600e3) } });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toMatch(/^not corrected/);
    expect(sets(ctl)).toHaveLength(0);
    expect(logger.error).toHaveBeenCalled();
  });

  it('logs a refusal (time before the last document) without throwing', async () => {
    const ctl = controller({
      deviceTimes: { DT1: new Date(NOW.getTime() + 3600e3) },
      setResult: { Ok: false, Messages: [{ Type: 'error', Code: 'E002', Text: 'Command is not permitted' }] },
    });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toBe('refused (+1h0m0s): E002 Command is not permitted');
    expect(logger.warn).toHaveBeenCalled();
  });

  it('skips a printer that does not report its time', async () => {
    const ctl = controller({ deviceTimes: { DT1: undefined } });
    const out = await service(ctl).runOnce();
    expect(out.DT1).toMatch(/did not report/);
    expect(sets(ctl)).toHaveLength(0);
  });

  it('checks every printer', async () => {
    const ctl = controller({
      deviceTimes: { A: new Date(NOW.getTime() + 3600e3), B: new Date(NOW.getTime()) },
    });
    const out = await service(ctl).runOnce();
    expect(out).toEqual({ A: 'corrected (+1h0m0s)', B: 'ok (+0s)' });
  });

  it('does nothing before the service is ready', async () => {
    const ctl = controller({ deviceTimes: { DT1: new Date(NOW.getTime() + 3600e3) } });
    ctl.isReady = false;
    expect(await service(ctl).runOnce()).toEqual({});
    expect(ctl.jobs).toHaveLength(0);
  });
});

describe('ClockSyncService scheduling', () => {
  it('does not start when disabled', () => {
    const setTimeout = vi.fn();
    const opts = normalizeClockSync({ Enabled: false });
    new ClockSyncService(controller(), opts, { setTimeout }).start();
    expect(setTimeout).not.toHaveBeenCalled();
  });

  it('runs shortly after start, then daily at At', async () => {
    const timers = [];
    const svc = new ClockSyncService(controller(), new ClockSyncOptions(), {
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return { unref() {} }; },
      clearTimeout: () => {},
      now: () => NOW,
      isSynced: async () => true,
    });
    vi.spyOn(logger, 'info').mockImplementation(() => {});
    svc.start();
    expect(timers[0].ms).toBe(5 * 60 * 1000);
    await timers[0].fn();
    // NOW is exactly 06:30, so the next run is tomorrow's.
    expect(timers[1].ms).toBe(24 * 3600 * 1000);
  });
});

describe('msUntilNext', () => {
  it('is later today when the time has not passed', () => {
    expect(msUntilNext('06:30', new Date(2026, 11, 4, 6, 0, 0))).toBe(30 * 60 * 1000);
  });
  it('is tomorrow when it has', () => {
    expect(msUntilNext('06:30', new Date(2026, 11, 4, 21, 30, 0))).toBe(9 * 3600 * 1000);
  });
});

describe('normalizeClockSync', () => {
  it('defaults to on at 06:30 with 60 s / 75 min limits', () => {
    expect(new ServiceOptions().ClockSync).toEqual({
      Enabled: true, At: '06:30', MaxDriftSeconds: 60, MaxCorrectionMinutes: 75,
    });
  });
  it('merges a partial, camelCase block over the defaults', () => {
    expect(normalizeClockSync({ at: '05:45', maxDriftSeconds: 30 })).toEqual({
      Enabled: true, At: '05:45', MaxDriftSeconds: 30, MaxCorrectionMinutes: 75,
    });
  });
  it('ignores invalid values', () => {
    expect(normalizeClockSync({ At: '25:00', MaxDriftSeconds: -1, MaxCorrectionMinutes: 'x' }))
      .toEqual(new ClockSyncOptions());
  });
});
