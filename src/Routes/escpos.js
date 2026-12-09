import express from 'express';
import { MAX_ESCPOS_JOB_BYTES } from '../EscPos/EscPosPrinter.js';

/**
 * ESC/POS pass-through (see EscPos/EscPosPrinter.js).
 *
 *   GET  /escpos               configured printers, as an array: the response
 *                              middleware camelCases object KEYS, which would
 *                              rename an id like "Kitchen" if ids were keys
 *   GET  /escpos/:id/status    ask the printer for its status byte
 *   POST /escpos/:id/print     body: the raw job (application/octet-stream),
 *                              or JSON { "data": "<base64>" }
 */
const router = express.Router();

router.use((req, res, next) => {
  res.setHeader('Cache-Control', 'no-store');
  next();
});

function getEscPos(req) {
  return req.app.locals.escpos;
}

function withPrinter(req, res, next) {
  const escpos = getEscPos(req);
  const printer = escpos && escpos.get(req.params.id);
  if (!printer) return res.status(404).json({ ok: false, error: `no ESC/POS printer "${req.params.id}" is configured` });
  next();
}

function failure(res, e) {
  // 503: the request was fine, the printer is not.
  res.status(503).json({ ok: false, error: e.message, delivered: Boolean(e.delivered) });
}

router.get('/', (req, res) => {
  const escpos = getEscPos(req);
  res.json(escpos ? escpos.list() : []);
});

router.get('/:id/status', withPrinter, async (req, res) => {
  try {
    const status = await getEscPos(req).get(req.params.id).status();
    res.json({ ok: true, status });
  } catch (e) {
    failure(res, e);
  }
});

router.post(
  '/:id/print',
  withPrinter,
  express.raw({ type: 'application/octet-stream', limit: MAX_ESCPOS_JOB_BYTES }),
  async (req, res) => {
    let data = null;
    if (Buffer.isBuffer(req.body)) {
      data = req.body;
    } else if (req.body && typeof req.body.data === 'string') {
      data = Buffer.from(req.body.data, 'base64');
    }
    if (!data || !data.length) {
      return res.status(400).json({
        ok: false,
        error: 'send the job as an application/octet-stream body, or as JSON {"data": "<base64>"}',
      });
    }
    if (data.length > MAX_ESCPOS_JOB_BYTES) {
      return res.status(413).json({ ok: false, error: `job is larger than ${MAX_ESCPOS_JOB_BYTES} bytes` });
    }
    try {
      const status = await getEscPos(req).print(req.params.id, data);
      res.json({ ok: true, bytes: data.length, status });
    } catch (e) {
      failure(res, e);
    }
  },
);

// express.raw reports an oversize body by throwing; answer in JSON like the rest.
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  const status = err.status || err.statusCode || 500;
  res.status(status).json({ ok: false, error: err.type === 'entity.too.large'
    ? `job is larger than ${MAX_ESCPOS_JOB_BYTES} bytes`
    : err.message });
});

export default router;
