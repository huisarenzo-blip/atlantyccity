const path = require('node:path');
const express = require('express');
const db = require('./src/database');

const app = express();
const port = Number(process.env.PORT || 3000);
const publicDirectory = path.join(__dirname, 'public');

app.use(express.json({ limit: '50kb' }));
app.use(express.static(publicDirectory));

function text(value) {
  return typeof value === 'string' ? value.trim() : '';
}

function recalculateSegment(customerId) {
  const visits = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS spent
    FROM customer_visits
    WHERE customer_id = ? AND visit_date >= datetime('now', '-12 months')
  `).get(customerId);

  let segment = 'nuevo';
  if (visits.count >= 10 && visits.spent >= 1000) segment = 'preferente';
  else if (visits.count >= 5 && visits.spent >= 500) segment = 'frecuente';
  else if (visits.count >= 2) segment = 'ocasional';

  db.prepare('UPDATE customers SET segment = ? WHERE id = ?').run(segment, customerId);
}

function recalculateAllSegments() {
  const customers = db.prepare('SELECT id FROM customers').all();
  customers.forEach((customer) => recalculateSegment(customer.id));
}

function validPromotion(body) {
  const segments = ['todos', 'nuevo', 'ocasional', 'frecuente', 'preferente'];
  const discount = Number(body.discount);
  if (!text(body.title) || !text(body.start_date) || !text(body.end_date)) {
    return 'Completa el nombre y las fechas de la promoción.';
  }
  if (!segments.includes(body.segment) || !Number.isFinite(discount) || discount < 0 || discount > 100) {
    return 'Revisa el segmento y el descuento de la promoción.';
  }
  if (body.end_date < body.start_date) return 'La fecha de término debe ser posterior al inicio.';
  return null;
}

app.get('/api/dashboard', (req, res) => {
  recalculateAllSegments();
  const customers = db.prepare('SELECT COUNT(*) AS total FROM customers').get().total;
  const promotions = db.prepare(`
    SELECT COUNT(*) AS total FROM promotions
    WHERE status = 'activa' AND start_date <= date('now') AND end_date >= date('now')
  `).get().total;
  const visits = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS spent
    FROM customer_visits WHERE visit_date >= datetime('now', '-12 months')
  `).get();
  const segments = db.prepare(`
    SELECT segment, COUNT(*) AS total FROM customers GROUP BY segment
  `).all();
  const recentCustomers = db.prepare(`
    SELECT id, full_name, document_number, segment, created_at
    FROM customers ORDER BY created_at DESC LIMIT 5
  `).all();

  res.json({ customers, promotions, visits: visits.count, spent: visits.spent, segments, recentCustomers });
});

app.get('/api/customers', (req, res) => {
  recalculateAllSegments();
  const search = `%${text(req.query.search)}%`;
  const segment = text(req.query.segment);
  const customers = db.prepare(`
    SELECT c.id, c.document_number, c.full_name, c.email, c.phone, c.birth_date,
           c.segment, c.notes, c.created_at,
           COUNT(v.id) AS visit_count, COALESCE(SUM(v.amount), 0) AS total_spent
    FROM customers c
    LEFT JOIN customer_visits v
      ON v.customer_id = c.id AND v.visit_date >= datetime('now', '-12 months')
    WHERE (c.full_name LIKE ? OR c.document_number LIKE ? OR COALESCE(c.email, '') LIKE ?)
      AND (? = '' OR c.segment = ?)
    GROUP BY c.id
    ORDER BY c.full_name
  `).all(search, search, search, segment, segment);
  res.json(customers);
});

app.get('/api/customers/:id', (req, res) => {
  const customer = db.prepare('SELECT * FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'No se encontró el cliente.' });

  const visits = db.prepare(`
    SELECT id, visit_date, amount, channel, notes
    FROM customer_visits WHERE customer_id = ?
    ORDER BY visit_date DESC LIMIT 50
  `).all(req.params.id);
  res.json({ customer, visits });
});

app.post('/api/customers', (req, res) => {
  const documentNumber = text(req.body.document_number);
  const fullName = text(req.body.full_name);
  if (!documentNumber || !fullName) {
    return res.status(400).json({ error: 'El nombre y el documento son obligatorios.' });
  }

  const result = db.prepare(`
    INSERT INTO customers (document_number, full_name, email, phone, birth_date, notes)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    documentNumber,
    fullName,
    text(req.body.email) || null,
    text(req.body.phone) || null,
    text(req.body.birth_date) || null,
    text(req.body.notes) || null
  );
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

app.put('/api/customers/:id', (req, res) => {
  const documentNumber = text(req.body.document_number);
  const fullName = text(req.body.full_name);
  if (!documentNumber || !fullName) {
    return res.status(400).json({ error: 'El nombre y el documento son obligatorios.' });
  }

  const result = db.prepare(`
    UPDATE customers
    SET document_number = ?, full_name = ?, email = ?, phone = ?, birth_date = ?, notes = ?,
        updated_at = datetime('now')
    WHERE id = ?
  `).run(
    documentNumber,
    fullName,
    text(req.body.email) || null,
    text(req.body.phone) || null,
    text(req.body.birth_date) || null,
    text(req.body.notes) || null,
    req.params.id
  );
  if (!result.changes) return res.status(404).json({ error: 'No se encontró el cliente.' });
  res.json({ success: true });
});

app.delete('/api/customers/:id', (req, res) => {
  const result = db.prepare('DELETE FROM customers WHERE id = ?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'No se encontró el cliente.' });
  res.json({ success: true });
});

app.post('/api/customers/:id/visits', (req, res) => {
  const customer = db.prepare('SELECT id FROM customers WHERE id = ?').get(req.params.id);
  if (!customer) return res.status(404).json({ error: 'No se encontró el cliente.' });

  const amount = Number(req.body.amount);
  const visitDate = text(req.body.visit_date).replace('T', ' ');
  const channels = ['presencial', 'telefonico', 'en_linea'];
  const promotionId = req.body.promotion_id ? Number(req.body.promotion_id) : null;
  if (!visitDate || !Number.isFinite(amount) || amount < 0 || !channels.includes(req.body.channel)
    || (promotionId !== null && (!Number.isInteger(promotionId)
      || !db.prepare('SELECT id FROM promotions WHERE id = ?').get(promotionId)))) {
    return res.status(400).json({ error: 'Revisa la fecha, el monto, el canal y la promoción de la visita.' });
  }

  const result = db.prepare(`
    INSERT INTO customer_visits (customer_id, visit_date, amount, channel, notes, promotion_id)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(req.params.id, visitDate, amount, req.body.channel, text(req.body.notes) || null, promotionId);
  recalculateSegment(req.params.id);
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

app.get('/api/interactions', (req, res) => {
  const interactions = db.prepare(`
    SELECT i.id, i.customer_id, c.full_name AS customer_name, i.type, i.description,
           i.status, i.created_at
    FROM customer_interactions i
    JOIN customers c ON c.id = i.customer_id
    ORDER BY i.created_at DESC, i.id DESC
  `).all();
  res.json(interactions);
});

app.post('/api/interactions', (req, res) => {
  const customerId = Number(req.body.customer_id);
  const type = text(req.body.type);
  const description = text(req.body.description);
  if (!Number.isInteger(customerId) || !db.prepare('SELECT id FROM customers WHERE id = ?').get(customerId)) {
    return res.status(400).json({ error: 'Selecciona un cliente válido.' });
  }
  if (!['reclamo', 'observacion'].includes(type) || !description) {
    return res.status(400).json({ error: 'Selecciona el tipo y escribe el detalle.' });
  }

  const result = db.prepare(`
    INSERT INTO customer_interactions (customer_id, type, description)
    VALUES (?, ?, ?)
  `).run(customerId, type, description);
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

app.put('/api/interactions/:id', (req, res) => {
  const status = text(req.body.status);
  if (!['pendiente', 'seguimiento', 'resuelto'].includes(status)) {
    return res.status(400).json({ error: 'Selecciona un estado válido.' });
  }
  const result = db.prepare('UPDATE customer_interactions SET status = ? WHERE id = ?')
    .run(status, req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'No se encontró el reclamo u observación.' });
  res.json({ success: true });
});

app.get('/api/promotions', (req, res) => {
  const promotions = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM customers c
       WHERE p.segment = 'todos' OR c.segment = p.segment) AS eligible_customers
    FROM promotions p ORDER BY p.created_at DESC
  `).all();
  res.json(promotions);
});

app.post('/api/promotions', (req, res) => {
  const error = validPromotion(req.body);
  if (error) return res.status(400).json({ error });

  const result = db.prepare(`
    INSERT INTO promotions (title, description, segment, discount, start_date, end_date, status)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(
    text(req.body.title),
    text(req.body.description) || null,
    req.body.segment,
    Number(req.body.discount),
    req.body.start_date,
    req.body.end_date,
    req.body.status === 'activa' || req.body.status === 'finalizada' ? req.body.status : 'borrador'
  );
  res.status(201).json({ id: Number(result.lastInsertRowid) });
});

app.put('/api/promotions/:id', (req, res) => {
  const error = validPromotion(req.body);
  if (error) return res.status(400).json({ error });

  const result = db.prepare(`
    UPDATE promotions
    SET title = ?, description = ?, segment = ?, discount = ?, start_date = ?, end_date = ?, status = ?
    WHERE id = ?
  `).run(
    text(req.body.title),
    text(req.body.description) || null,
    req.body.segment,
    Number(req.body.discount),
    req.body.start_date,
    req.body.end_date,
    ['borrador', 'activa', 'finalizada'].includes(req.body.status) ? req.body.status : 'borrador',
    req.params.id
  );
  if (!result.changes) return res.status(404).json({ error: 'No se encontró la promoción.' });
  res.json({ success: true });
});

app.delete('/api/promotions/:id', (req, res) => {
  const result = db.prepare('DELETE FROM promotions WHERE id = ?').run(req.params.id);
  if (!result.changes) return res.status(404).json({ error: 'No se encontró la promoción.' });
  res.json({ success: true });
});

app.get('/api/reports', (req, res) => {
  recalculateAllSegments();
  const segments = db.prepare(`
    SELECT segment, COUNT(*) AS total FROM customers GROUP BY segment ORDER BY segment
  `).all();
  const monthly = db.prepare(`
    SELECT strftime('%Y-%m', created_at) AS month, COUNT(*) AS total
    FROM customers WHERE created_at >= datetime('now', '-12 months')
    GROUP BY month ORDER BY month
  `).all();
  const visits = db.prepare(`
    SELECT COUNT(*) AS count, COALESCE(SUM(amount), 0) AS spent
    FROM customer_visits WHERE visit_date >= datetime('now', '-12 months')
  `).get();
  const promotions = db.prepare(`
    SELECT status, COUNT(*) AS total FROM promotions GROUP BY status ORDER BY status
  `).all();
  const promotionUsage = db.prepare(`
    SELECT p.id, p.title, COUNT(v.id) AS uses
    FROM promotions p
    LEFT JOIN customer_visits v
      ON v.promotion_id = p.id AND v.visit_date >= datetime('now', '-12 months')
    GROUP BY p.id
    ORDER BY uses DESC, p.title
  `).all();
  res.json({ segments, monthly, visits: visits.count, spent: visits.spent, promotions, promotionUsage });
});

app.use((error, req, res, next) => {
  if (error.message && error.message.includes('UNIQUE constraint failed')) {
    return res.status(409).json({ error: 'Ya existe un cliente con ese documento.' });
  }
  console.error(error);
  res.status(500).json({ error: 'Ocurrió un error. Revisa la consola del servidor.' });
});

app.use('/api', (req, res) => res.status(404).json({ error: 'No se encontró esa opción.' }));

app.listen(port, '127.0.0.1', () => {
  console.log(`Atlantic City listo en http://localhost:${port}`);
});
