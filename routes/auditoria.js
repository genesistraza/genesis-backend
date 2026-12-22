// Modulo de auditoria: Siigo (ventas y compras) vs SUI vs balance de masas.
// El cruce de archivos se hace en el navegador (los archivos de Siigo/SUI no se suben al servidor);
// aqui solo vive el ingreso de los auditores y la consulta del balance de masas de Genesis.
//
// Ingreso: solo correos registrados por el pro en tz_auditores, con codigo de 6 digitos al correo.
// El token del auditor NO trae `id` de usuario: cualquier ruta que busque users.id con el no encuentra nada.
const express = require('express');
const crypto = require('crypto');
const jwt = require('jsonwebtoken');
const rateLimit = require('express-rate-limit');
const { Resend } = require('resend');
const pool = require('../db/pool');
const { requireAuth, requireRole } = require('../middleware/auth');
const { asyncRoute } = require('../middleware/logger');
const { buildEmailHtml } = require('../utils/emailTemplate');

const router = express.Router();
const resend = new Resend(process.env.RESEND_API_KEY);
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/;
const hash = (c) => crypto.createHash('sha256').update(String(c)).digest('hex');
const ip = (req) => req.ip || null;

const codigoLimiter = rateLimit({ windowMs: 15 * 60 * 1000, max: 8, standardHeaders: true, legacyHeaders: false,
  message: { error: 'Demasiados intentos. Espera unos minutos e inténtalo de nuevo.' } });

async function log(auditorId, accion, detalle, req) {
  try {
    await pool.query('INSERT INTO tz_auditores_log (auditor_id, accion, detalle, ip) VALUES ($1,$2,$3,$4)', [auditorId, accion, detalle || {}, ip(req)]);
  } catch (e) { console.error('log auditoria:', e.message); }
}

// 1) Pedir codigo. Solo a correos registrados y activos; a los demas se les dice que no estan registrados.
router.post('/codigo', codigoLimiter, asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Escribe un correo válido.' });
  const ok = { message: 'Te enviamos un código a tu correo. Revisa tu bandeja (y el spam).' };
  const a = (await pool.query('SELECT id, nombre FROM tz_auditores WHERE email = $1 AND activo', [email])).rows[0];
  if (!a) return res.status(403).json({ error: 'Este correo no está registrado como auditor. Pide acceso a Genesis Traza.' });
  const code = String(crypto.randomInt(100000, 1000000));
  await pool.query('UPDATE tz_auditores_codigos SET usado = TRUE WHERE auditor_id = $1 AND NOT usado', [a.id]);
  await pool.query(`INSERT INTO tz_auditores_codigos (auditor_id, codigo_hash, expira) VALUES ($1,$2,NOW() + INTERVAL '10 minutes')`, [a.id, hash(code)]);
  await resend.emails.send({
    from: process.env.EMAIL_FROM || 'Genesis Traza <no-reply@genesis-traza.com>',
    to: email,
    subject: 'Código de ingreso - Auditoría Genesis Traza',
    html: buildEmailHtml({ heading: 'Código de ingreso',
      bodyHtml: `<p>Tu código para entrar al módulo de auditoría es:</p><h2 style="letter-spacing:6px;font-size:30px;margin:8px 0;">${code}</h2><p>Vence en 10 minutos. Si no lo pediste, ignora este correo.</p>` })
  });
  await log(a.id, 'codigo_enviado', {}, req);
  res.json(ok);
}));

// 2) Entrar con el codigo. 5 intentos por codigo.
router.post('/entrar', codigoLimiter, asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  const codigo = String(req.body.codigo || '').trim();
  const malo = { error: 'Código incorrecto o vencido. Pide uno nuevo.' };
  const a = (await pool.query('SELECT id, nombre, email FROM tz_auditores WHERE email = $1 AND activo', [email])).rows[0];
  if (!a || !/^\d{6}$/.test(codigo)) return res.status(400).json(malo);
  const c = (await pool.query(`SELECT id, codigo_hash, intentos FROM tz_auditores_codigos
    WHERE auditor_id = $1 AND NOT usado AND expira > NOW() ORDER BY id DESC LIMIT 1`, [a.id])).rows[0];
  if (!c || c.intentos >= 5) return res.status(400).json(malo);
  const bien = crypto.timingSafeEqual(Buffer.from(c.codigo_hash), Buffer.from(hash(codigo)));
  if (!bien) {
    await pool.query('UPDATE tz_auditores_codigos SET intentos = intentos + 1 WHERE id = $1', [c.id]);
    return res.status(400).json(malo);
  }
  await pool.query('UPDATE tz_auditores_codigos SET usado = TRUE WHERE id = $1', [c.id]);
  await pool.query('UPDATE tz_auditores SET ultimo_ingreso = NOW() WHERE id = $1', [a.id]);
  await log(a.id, 'ingreso', {}, req);
  const token = jwt.sign({ auditorId: a.id, role: 'auditor', email: a.email }, process.env.JWT_SECRET, { expiresIn: '8h' });
  res.json({ token, nombre: a.nombre || a.email });
}));

// Auditor activo (se revisa en cada consulta: si el pro lo desactiva, pierde acceso de inmediato) o pro.
async function auditorOPro(req, res, next) {
  if (req.user.role === 'pro') { req.alcance = null; return next(); }
  if (req.user.role !== 'auditor' || !req.user.auditorId) return res.status(403).json({ error: 'No tienes acceso a auditoría.' });
  const a = (await pool.query('SELECT id, asociaciones FROM tz_auditores WHERE id = $1 AND activo', [req.user.auditorId])).rows[0];
  if (!a) return res.status(401).json({ error: 'Tu acceso de auditor fue retirado.' });
  req.alcance = a.asociaciones && a.asociaciones.length ? a.asociaciones : null;
  next();
}
const aud = [requireAuth, asyncRoute(auditorOPro)];

router.get('/yo', aud, asyncRoute(async (req, res) => {
  const q = `SELECT a.id, a.name, a.nit FROM associations a
    WHERE EXISTS (SELECT 1 FROM tz_centros c WHERE c.association_id = a.id AND c.modulo = 'sistema' AND NOT COALESCE(c.es_prueba, FALSE))
    ${req.alcance ? 'AND a.id = ANY($1)' : ''} ORDER BY a.name`;
  const asociaciones = (await pool.query(q, req.alcance ? [req.alcance] : [])).rows;
  res.json({ rol: req.user.role, email: req.user.email || null, asociaciones });
}));

const digitos = (s) => String(s || '').replace(/\D/g, '');

// Balance de masas de un mes, por reciclador y material. Se busca la asociacion por id o por NIT
// (los 9 primeros digitos, sin digito de verificacion).
router.get('/balance', aud, asyncRoute(async (req, res) => {
  const mes = String(req.query.mes || '');
  if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(mes)) return res.status(400).json({ error: 'Mes inválido (AAAA-MM).' });
  let asocId = Number(req.query.asociacion) || null;
  if (!asocId) {
    const nit = digitos(req.query.nit).slice(0, 9);
    if (nit.length < 6) return res.status(400).json({ error: 'Falta el NIT o la asociación.' });
    const r = await pool.query(`SELECT DISTINCT a.id FROM associations a LEFT JOIN tz_centros c ON c.association_id = a.id
      WHERE left(regexp_replace(COALESCE(a.nit, ''), '\\D', '', 'g'), 9) = $1 OR left(regexp_replace(COALESCE(c.nit, ''), '\\D', '', 'g'), 9) = $1`, [nit]);
    if (!r.rows.length) return res.json({ encontrada: false });
    asocId = r.rows[0].id;
  }
  if (req.alcance && !req.alcance.includes(asocId)) return res.status(403).json({ error: 'No tienes acceso a esa asociación.' });
  const asoc = (await pool.query('SELECT id, name, nit FROM associations WHERE id = $1', [asocId])).rows[0];
  if (!asoc) return res.json({ encontrada: false });
  const desde = mes + '-01';
  const filas = (await pool.query(`
    SELECT r.nro_documento AS cedula, r.nombre_completo AS nombre, NULLIF(r.doc_operario, '') AS doc_operario,
           tm.cod_tipo_material AS cod, tm.desc_tipo_material AS material,
           SUM(bm.cantidad)::float AS kg, SUM(COALESCE(bm.cantidad_rechazo, 0))::float AS rechazo,
           SUM(COALESCE(bm.cantidad_nosui, 0))::float AS nosui, SUM(bm.cantidad * COALESCE(bm.valor, 0))::float AS valor,
           COUNT(*)::int AS registros, MIN(bm.fecha) AS desde, MAX(bm.fecha) AS hasta
    FROM tz_formulario_balance_masas bm
    JOIN tz_centros c ON c.id = bm.id_centro AND c.association_id = $1 AND c.modulo = 'sistema'
    LEFT JOIN tz_recicladores r ON r.id = bm.id_reciclador
    LEFT JOIN tz_tipos_material tm ON tm.id = bm.id_tipo_material
    WHERE bm.fecha >= $2::date AND bm.fecha < ($2::date + INTERVAL '1 month')
    GROUP BY 1, 2, 3, 4, 5 ORDER BY 2, 4`, [asocId, desde])).rows;
  await log(req.user.auditorId || null, 'consulta_balance', { asociacion: asocId, mes, pro: req.user.role === 'pro' }, req);
  res.json({ encontrada: true, asociacion: asoc, mes, filas });
}));

// ---- Administracion de auditores (solo pro) ----
router.get('/auditores', requireAuth, requireRole('pro'), asyncRoute(async (req, res) => {
  const r = await pool.query(`SELECT a.id, a.email, a.nombre, a.activo, a.asociaciones, a.ultimo_ingreso, a.creado_en
    FROM tz_auditores a ORDER BY a.activo DESC, a.email`);
  const asociaciones = (await pool.query(`SELECT a.id, a.name FROM associations a
    WHERE EXISTS (SELECT 1 FROM tz_centros c WHERE c.association_id = a.id AND c.modulo = 'sistema' AND NOT COALESCE(c.es_prueba, FALSE)) ORDER BY a.name`)).rows;
  res.json({ auditores: r.rows, asociaciones });
}));

function limpiarAsociaciones(v) {
  if (!Array.isArray(v) || !v.length) return null;
  const ids = [...new Set(v.map(Number).filter((n) => Number.isInteger(n) && n > 0))];
  return ids.length ? ids : null;
}

router.post('/auditores', requireAuth, requireRole('pro'), asyncRoute(async (req, res) => {
  const email = String(req.body.email || '').trim().toLowerCase();
  if (!EMAIL_RE.test(email)) return res.status(400).json({ error: 'Escribe un correo válido.' });
  const nombre = String(req.body.nombre || '').trim().slice(0, 150) || null;
  const r = await pool.query(`INSERT INTO tz_auditores (email, nombre, asociaciones) VALUES ($1,$2,$3)
    ON CONFLICT (email) DO UPDATE SET nombre = COALESCE(EXCLUDED.nombre, tz_auditores.nombre), asociaciones = EXCLUDED.asociaciones, activo = TRUE
    RETURNING id`, [email, nombre, limpiarAsociaciones(req.body.asociaciones)]);
  res.json({ id: r.rows[0].id });
}));

router.put('/auditores/:id', requireAuth, requireRole('pro'), asyncRoute(async (req, res) => {
  const sets = [], vals = [];
  if (req.body.activo !== undefined) { vals.push(!!req.body.activo); sets.push(`activo = $${vals.length}`); }
  if (req.body.nombre !== undefined) { vals.push(String(req.body.nombre || '').trim().slice(0, 150) || null); sets.push(`nombre = $${vals.length}`); }
  if (req.body.asociaciones !== undefined) { vals.push(limpiarAsociaciones(req.body.asociaciones)); sets.push(`asociaciones = $${vals.length}`); }
  if (!sets.length) return res.status(400).json({ error: 'Nada que cambiar.' });
  vals.push(Number(req.params.id));
  const r = await pool.query(`UPDATE tz_auditores SET ${sets.join(', ')} WHERE id = $${vals.length}`, vals);
  if (!r.rowCount) return res.status(404).json({ error: 'Auditor no encontrado.' });
  res.json({ ok: true });
}));

router.get('/auditores/log', requireAuth, requireRole('pro'), asyncRoute(async (req, res) => {
  const r = await pool.query(`SELECT l.creado_en, l.accion, l.detalle, l.ip, a.email FROM tz_auditores_log l
    LEFT JOIN tz_auditores a ON a.id = l.auditor_id ORDER BY l.id DESC LIMIT 200`);
  res.json(r.rows);
}));

module.exports = router;
