const pool = require('./pool');

// Fuente del balance de masas de una asociacion ($1 = association_id): lo subido por Excel desde el
// panel de administracion (mass_balance_entries) MAS lo registrado en Registro (formulario de balance
// del sistema). En Registro la cantidad y el rechazo van en kilos y el valor es por kilo.
const FUENTE = `(
  SELECT fecha, semana, reciclador_documento, reciclador_nombre, material_desc, toneladas, toneladas_rechazo, valor_total, NULL::text AS eca
  FROM mass_balance_entries WHERE association_id = $1
  UNION ALL
  SELECT bm.fecha, ((EXTRACT(DAY FROM bm.fecha)::int - 1) / 7) + 1 AS semana, r.nro_documento, r.nombre_completo, tm.desc_tipo_material,
         COALESCE(bm.cantidad, 0) / 1000.0, COALESCE(bm.cantidad_rechazo, 0) / 1000.0, COALESCE(bm.cantidad, 0) * COALESCE(bm.valor, 0),
         NULLIF(concat_ws(' - ', b.cod_bodega, b.desc_bodega), '') AS eca
  FROM tz_formulario_balance_masas bm
  JOIN tz_centros c ON c.id = bm.id_centro AND c.modulo = 'sistema' AND c.association_id = $1
  LEFT JOIN tz_recicladores r ON r.id = bm.id_reciclador
  LEFT JOIN tz_tipos_material tm ON tm.id = bm.id_tipo_material
  LEFT JOIN tz_bodegas b ON b.id = bm.id_bodega
  WHERE NOT COALESCE(r.es_indeterminado, FALSE) -- persona indeterminada: reporte aparte
) src`;

// Traduce (period, value) a una condicion SQL y a la granularidad con la que se debe agrupar
// la grafica: por año -> se agrupa por mes; por mes o por semana -> se agrupa por dia.
function resolvePeriodFilter(period, value) {
  if (period === 'year' && value) {
    return { whereExtra: "AND to_char(fecha,'YYYY') = $2", params: [value], groupExpr: "to_char(date_trunc('month', fecha), 'YYYY-MM')", groupBy: 'month' };
  }
  if (period === 'month' && value) {
    return { whereExtra: "AND to_char(fecha,'YYYY-MM') = $2", params: [value], groupExpr: "to_char(fecha, 'YYYY-MM-DD')", groupBy: 'day' };
  }
  if (period === 'week' && value) {
    // "semana" es la semana DENTRO del mes (1 a 6), asi que la semana se identifica con año-mes-semana.
    // Se sigue aceptando el formato viejo año-semana por si algun enlace guardado lo usa.
    const p = value.split('-');
    if (p.length === 3) {
      return { whereExtra: "AND to_char(fecha,'YYYY-MM') = $2 AND semana = $3", params: [p[0] + '-' + p[1], Number(p[2])], groupExpr: "to_char(fecha, 'YYYY-MM-DD')", groupBy: 'day' };
    }
    return { whereExtra: 'AND to_char(fecha,\'YYYY\') = $2 AND semana = $3', params: [p[0], Number(p[1])], groupExpr: "to_char(fecha, 'YYYY-MM-DD')", groupBy: 'day' };
  }
  return { whereExtra: '', params: [], groupExpr: "to_char(date_trunc('month', fecha), 'YYYY-MM')", groupBy: 'month' };
}

// Resumen agregado del balance de masas de una asociación: totales, por periodo y por material.
// Se usa tanto desde el dashboard del cliente (su propia asociación) como desde el panel de
// administración (la asociación que el admin elija). period/value permiten acotar a una
// semana, un mes o un año concretos en vez de traer siempre todo el historico.
async function getMassBalanceSummary(associationId, period, value) {
  const filter = resolvePeriodFilter(period, value);
  const params = [associationId, ...filter.params];

  const totals = await pool.query(
    `SELECT
       COALESCE(SUM(toneladas), 0) AS total_toneladas,
       COALESCE(SUM(toneladas_rechazo), 0) AS total_toneladas_rechazo,
       COALESCE(SUM(valor_total), 0) AS total_valor,
       COUNT(*) AS total_entradas,
       COUNT(DISTINCT reciclador_documento) AS recicladores_activos,
       MIN(fecha) AS fecha_min,
       MAX(fecha) AS fecha_max
     FROM ${FUENTE} WHERE true ${filter.whereExtra}`,
    params
  );

  const byPeriod = await pool.query(
    `SELECT ${filter.groupExpr} AS bucket,
            COALESCE(SUM(toneladas), 0) AS toneladas,
            COALESCE(SUM(valor_total), 0) AS valor
     FROM ${FUENTE} WHERE true ${filter.whereExtra}
     GROUP BY 1 ORDER BY 1`,
    params
  );

  const byMaterial = await pool.query(
    `SELECT material_desc,
            COALESCE(SUM(toneladas), 0) AS toneladas,
            COALESCE(SUM(valor_total), 0) AS valor
     FROM ${FUENTE} WHERE true ${filter.whereExtra}
     GROUP BY material_desc ORDER BY toneladas DESC`,
    params
  );

  const recent = await pool.query(
    `SELECT fecha, reciclador_nombre, material_desc, toneladas, valor_total, eca
     FROM ${FUENTE} WHERE true ${filter.whereExtra}
     ORDER BY fecha DESC LIMIT 30`,
    params
  );

  return {
    totals: totals.rows[0],
    byPeriod: byPeriod.rows,
    groupBy: filter.groupBy,
    byMaterial: byMaterial.rows,
    recent: recent.rows
  };
}

// Lista los años, meses y semanas que realmente tienen datos, para poblar los selectores de
// filtro sin adivinar rangos vacios.
async function getMassBalancePeriods(associationId) {
  const years = await pool.query(
    `SELECT DISTINCT to_char(fecha,'YYYY') AS year FROM ${FUENTE} ORDER BY 1 DESC`,
    [associationId]
  );
  const months = await pool.query(
    `SELECT DISTINCT to_char(fecha,'YYYY-MM') AS month FROM ${FUENTE} ORDER BY 1 DESC`,
    [associationId]
  );
  const weeks = await pool.query(
    `SELECT to_char(fecha,'YYYY-MM') AS month, semana, MIN(fecha) AS inicio, MAX(fecha) AS fin
     FROM ${FUENTE} WHERE semana IS NOT NULL
     GROUP BY 1, 2 ORDER BY 1 DESC, 2 DESC`,
    [associationId]
  );
  return {
    years: years.rows.map((r) => r.year),
    months: months.rows.map((r) => r.month),
    weeks: weeks.rows.map((r) => ({
      value: r.month + '-' + String(r.semana).padStart(2, '0'),
      year: r.month.slice(0, 4),
      month: r.month,
      semana: r.semana,
      inicio: r.inicio,
      fin: r.fin
    }))
  };
}

// Recicladores de la asociacion con lo que gano cada uno en un mes puntual: toneladas
// aprovechadas (no cuenta el rechazo) y el pago correspondiente, sumando sus entradas de
// balance de masas de ese mes. Si no se pasa "month" usa el mes calendario actual.
async function getRecicladoresConPagoMes(associationId, month) {
  // Mes actual en Colombia (toISOString usa UTC: despues de las 7 p. m. del ultimo dia del mes ya
  // "era" el mes siguiente y la lista salia en cero).
  const targetMonth = /^\d{4}-(0[1-9]|1[0-2])$/.test(String(month || ''))
    ? month
    : new Date().toLocaleDateString('en-CA', { timeZone: 'America/Bogota' }).slice(0, 7);
  const result = await pool.query(
    `SELECT r.id, r.documento_numero, r.nombre_completo,
            COALESCE(m.toneladas, 0) AS toneladas_mes,
            COALESCE(m.valor_total, 0) AS pago_mes
     FROM (
       -- Recicladores subidos por Excel y los creados en Registro (sin repetir la misma cedula)
       SELECT DISTINCT ON (documento_numero) * FROM (
         SELECT id, documento_numero, nombre_completo, 1 AS orden FROM recicladores WHERE association_id = $1
         UNION ALL
         SELECT t.id, t.nro_documento, t.nombre_completo, 2 FROM tz_recicladores t
         JOIN tz_centros c ON c.id = t.id_centro AND c.modulo = 'sistema' AND c.association_id = $1 WHERE NOT t.es_indeterminado
       ) u ORDER BY documento_numero, orden
     ) r
     LEFT JOIN (
       SELECT reciclador_documento, SUM(toneladas) AS toneladas, SUM(valor_total) AS valor_total
       FROM ${FUENTE}
       WHERE to_char(fecha, 'YYYY-MM') = $2
       GROUP BY reciclador_documento
     ) m ON m.reciclador_documento = r.documento_numero
     ORDER BY r.nombre_completo`,
    [associationId, targetMonth]
  );
  return { month: targetMonth, recicladores: result.rows };
}

module.exports = { getMassBalanceSummary, getMassBalancePeriods, getRecicladoresConPagoMes };
