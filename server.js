require('dotenv').config();
const express = require('express');
const cors = require('cors');

const authRoutes = require('./routes/auth');
const plansRoutes = require('./routes/plans');
const adminRoutes = require('./routes/admin');
const paymentsRoutes = require('./routes/payments');
const subscriptionsRoutes = require('./routes/subscriptions');
const newsRoutes = require('./routes/news');
const massBalanceRoutes = require('./routes/massBalance');
const trazabilidadRoutes = require('./routes/trazabilidad');
const comprobantesRoutes = require('./routes/comprobantes');
const startPaymentReminders = require('./jobs/paymentReminders');
const startNewsFetcher = require('./jobs/newsFetcher');
const startSellosDiarios = require('./jobs/sellosDiarios');
const startCargasProgramadas = require('./jobs/cargasProgramadas');

const app = express();
app.set('trust proxy', 1); // Railway corre detras de un proxy; necesario para que el rate limiting vea la IP real
app.use(cors());
app.use(express.json());
app.use(express.static('public'));

app.use('/auth', authRoutes);
app.use('/plans', plansRoutes);
app.use('/admin', adminRoutes);
app.use('/payments', paymentsRoutes);
app.use('/subscriptions', subscriptionsRoutes);
app.use('/news', newsRoutes);
app.use('/', massBalanceRoutes);
app.use('/trazabilidad', trazabilidadRoutes);
app.use('/sistema', require('./routes/sistema'));
app.use('/salud', require('./routes/salud'));
app.use('/auditoria', require('./routes/auditoria')); // Siigo vs SUI vs balance de masas (auditores por correo)
app.use('/salud-publico', require('./routes/saludPublico')); // formulario por link unico (sin sesion)
// Fuera de /trazabilidad a propósito: la página de verificación de un comprobante es pública
// (sin iniciar sesión), mientras que todo lo de /trazabilidad exige rol 'pro'.
app.use('/comprobantes', comprobantesRoutes);

app.get('/health', (req, res) => res.json({ ok: true }));

startPaymentReminders();
startNewsFetcher();
startSellosDiarios();
startCargasProgramadas();

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => console.log(`Genesis Traza backend corriendo en puerto ${PORT}`));
