const cron = require('node-cron');
const { Resend } = require('resend');
const pool = require('../db/pool');
const { buildPaymentReminderEmail } = require('../utils/emailTemplate');

const resend = new Resend(process.env.RESEND_API_KEY);

async function sendReminderBatch(dateCondition, subject, extraNoteFor) {
  const rows = await pool.query(`
    SELECT s.id, a.name AS association_name, u.email, u.full_name, p.name AS plan_name, p.dia_limite_pago,
           -- En planes con dia fijo next_due_date es el dia de corte; al cliente se le muestra el ultimo dia de pago.
           CASE WHEN p.dia_limite_pago IS NOT NULL THEN (s.next_due_date - 1) ELSE s.next_due_date END AS next_due_date
    FROM subscriptions s
    JOIN associations a ON a.id = s.association_id
    JOIN users u ON u.association_id = a.id AND u.role = 'operativo'
    JOIN plans p ON p.id = s.plan_id
    WHERE s.status = 'activa' AND ${dateCondition}
  `);

  // Un correo que falla no puede cortar el envio de los demas ni impedir que mas abajo se marquen
  // como vencidas las suscripciones.
  let sent = 0;
  for (const row of rows.rows) {
    try {
      await resend.emails.send({
        from: process.env.EMAIL_FROM || 'Genesis Traza <no-reply@genesistraza.com>',
        to: row.email,
        subject,
        html: buildPaymentReminderEmail({
          fullName: row.full_name,
          associationName: row.association_name,
          planName: row.plan_name,
          nextDueDate: row.next_due_date,
          extraNote: extraNoteFor(row)
        })
      });
      sent++;
    } catch (err) {
      console.error('No se pudo enviar el recordatorio a ' + row.email + ':', err.message);
    }
  }
  return sent;
}

// Corre todos los días a las 8:00 AM (hora del servidor)
function startPaymentReminders() {
  cron.schedule('0 8 * * *', async () => {
    console.log('Revisando pagos próximos a vencer...');

    // Planes con 30 dias desde el pago: aviso 5 dias antes y el dia del vencimiento.
    const sent5Days = await sendReminderBatch(
      `p.dia_limite_pago IS NULL AND s.next_due_date::date = (NOW() + INTERVAL '5 days')::date`,
      'Tu pago con Genesis Traza vence en 5 días',
      () => 'Te escribimos para recordarte que tu plan vence en 5 días.'
    );

    const sentToday = await sendReminderBatch(
      `p.dia_limite_pago IS NULL AND s.next_due_date::date = NOW()::date`,
      'Tu pago con Genesis Traza vence hoy',
      () => 'Te escribimos para recordarte que tu plan vence hoy. Renueva hoy mismo para no perder el acceso al servicio.'
    );

    // Planes con dia fijo (paga del 1 al N): aviso el dia 1 del mes del pago y el ultimo dia (N),
    // antes del corte del dia N+1.
    const sentFijoInicio = await sendReminderBatch(
      `p.dia_limite_pago IS NOT NULL AND date_trunc('month', s.next_due_date) = date_trunc('month', NOW())
       AND EXTRACT(DAY FROM NOW()) = 1`,
      'Ya puedes hacer tu pago mensual de Genesis Traza',
      (row) => 'Te recordamos que tu pago mensual se hace del 1 al ' + row.dia_limite_pago + ' de cada mes. Si no se recibe a tiempo, el servicio se desactiva el día ' + (row.dia_limite_pago + 1) + '.'
    );

    const sentFijoUltimo = await sendReminderBatch(
      `p.dia_limite_pago IS NOT NULL AND (s.next_due_date - 1) = NOW()::date`,
      'Hoy es el último día para tu pago de Genesis Traza',
      (row) => 'Hoy es el último día para hacer tu pago mensual. Si no se recibe hoy, mañana (día ' + (row.dia_limite_pago + 1) + ') el servicio se desactiva.'
    );

    // Marca como vencidas las suscripciones que ya pasaron su fecha (despues de mandar el recordatorio del dia)
    await pool.query(
      `UPDATE subscriptions SET status = 'vencida' WHERE next_due_date < NOW() AND status = 'activa'`
    );

    console.log(`Recordatorios enviados: ${sent5Days} (5 días antes), ${sentToday} (día del vencimiento), ${sentFijoInicio} (día 1, plan con día fijo), ${sentFijoUltimo} (último día, plan con día fijo).`);
  });
}

module.exports = startPaymentReminders;
