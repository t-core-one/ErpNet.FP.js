import fs from 'fs';
import path from 'path';
import logger from '../logger.js';

/**
 * Durable atomic write: write temp -> fsync the file -> rename (atomic) -> fsync
 * the directory.
 *
 * rename alone gives atomicity but NOT durability: on a power loss (the RPi's SD
 * card) an un-fsync'd write can roll back to stale content. For the УНП counter
 * that means re-issuing numbers that are already on paper; for the task results
 * it means forgetting a receipt that printed. fsync closes that window.
 *
 * @param {string} filePath  target file; its directory is created if missing
 * @param {string} data      the complete new content
 * @param {string} label     what the file is, for the log line on a failed dir fsync
 */
export function writeFileDurable(filePath, data, label = 'state') {
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true });
  const tmp = `${filePath}.tmp`;
  const fd = fs.openSync(tmp, 'w');
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, filePath);
  // Make the rename (a directory metadata change) durable too.
  try {
    const dfd = fs.openSync(dir, 'r');
    try {
      fs.fsyncSync(dfd);
    } finally {
      fs.closeSync(dfd);
    }
  } catch (e) {
    // Directory fsync is unsupported on some platforms/filesystems; the file
    // fsync above already covers the common power-loss case.
    logger.warn(`Could not fsync ${label} directory: ${e.message}`);
  }
}
