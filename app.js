// Leave Logs JSON API backed by MySQL. Used by server.js locally and by api/index.js on Vercel.

const express = require('express');
const mysql = require('mysql2/promise');
const dbConfig = require('./db-config');

const pool = mysql.createPool(dbConfig({
	dateStrings: true, // keep DATE columns as 'YYYY-MM-DD', never shifted by time zone
	connectionLimit: Number(process.env.DB_POOL_SIZE) || 5
}));

// Columns a client may write. Anything else in a request body is ignored.
const PROFILE_FIELDS = ['id', 'name', 'pin', 'join_date', 'role', 'career_timeline', 'leave_entitlements'];
const ENTRY_FIELDS = ['id', 'user_id', 'type', 'date', 'full_or_half', 'notes', 'join_date', 'extra_note', 'cover_details'];
const JSON_FIELDS = new Set(['career_timeline', 'leave_entitlements', 'cover_details']);

function pick(body, fields) {
	const out = {};
	for (const f of fields) {
		if (!body || body[f] === undefined) continue;
		out[f] = JSON_FIELDS.has(f) ? JSON.stringify(body[f] || []) : body[f];
	}
	return out;
}

function badRequest(message) {
	return Object.assign(new Error(message), { status: 400 });
}

// MySQL returns JSON columns as objects; MariaDB returns them as strings.
function parseJsonColumn(v) {
	if (v == null) return [];
	if (typeof v !== 'string') return v;
	try { return JSON.parse(v); } catch { return []; }
}

const app = express();
app.use(express.json());

// ── Profiles ────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
	const pin = String((req.body && req.body.pin) || '').trim();
	const [rows] = await pool.query(
		'SELECT id, name, join_date, role FROM leave_profiles WHERE pin = ?', [pin]);
	res.json(rows[0] || null);
});

app.get('/api/profiles', async (req, res) => {
	const [rows] = await pool.query(
		'SELECT id, name, join_date, role, pin FROM leave_profiles ORDER BY name');
	res.json(rows);
});

app.get('/api/profiles/:id', async (req, res) => {
	const [rows] = await pool.query(
		'SELECT id, name, join_date, role, career_timeline, leave_entitlements FROM leave_profiles WHERE id = ?',
		[req.params.id]);
	const p = rows[0];
	if (!p) return res.json(null);
	p.career_timeline = parseJsonColumn(p.career_timeline);
	p.leave_entitlements = parseJsonColumn(p.leave_entitlements);
	res.json(p);
});

app.post('/api/profiles', async (req, res) => {
	const row = pick(req.body, PROFILE_FIELDS);
	if (!row.id || !row.name || !row.pin) throw badRequest('id, name and pin are required');
	await pool.query('INSERT INTO leave_profiles SET ?', [row]);
	res.status(201).json({ id: row.id });
});

app.patch('/api/profiles/:id', async (req, res) => {
	const patch = pick(req.body, PROFILE_FIELDS.filter(f => f !== 'id'));
	if (!Object.keys(patch).length) throw badRequest('Nothing to update');
	await pool.query('UPDATE leave_profiles SET ? WHERE id = ?', [patch, req.params.id]);
	res.json({ id: req.params.id });
});

// Deletes the profile; its leave entries go with it (ON DELETE CASCADE).
app.delete('/api/profiles/:id', async (req, res) => {
	await pool.query('DELETE FROM leave_profiles WHERE id = ?', [req.params.id]);
	res.status(204).end();
});

// ── Leave entries ───────────────────────────────────────────────
// Databases created before "Other" leave only allow annual/casual/study: widen the type
// check on first write, so no manual migration is needed (same as npm run migrate-other-leave).
const LEAVE_TYPE_CHECK = "CHECK (type IN ('annual', 'casual', 'study', 'other'))";
let leaveTypesReady = null;
function ensureLeaveTypes() {
	if (!leaveTypesReady) {
		leaveTypesReady = (async () => {
			const [[row]] = await pool.query('SHOW CREATE TABLE leave_entries');
			const ddl = row['Create Table'];
			if (/leave_entries_type_chk/.test(ddl) && !/'other'/.test(ddl)) {
				await pool.query('ALTER TABLE leave_entries DROP CONSTRAINT leave_entries_type_chk');
				await pool.query('ALTER TABLE leave_entries ADD CONSTRAINT leave_entries_type_chk ' + LEAVE_TYPE_CHECK);
			}
		})().catch(err => { leaveTypesReady = null; throw err; }); // retry next time if it failed
	}
	return leaveTypesReady;
}
app.use('/api/entries', async (req, res, next) => {
	if (req.method === 'GET') return next();
	try { await ensureLeaveTypes(); next(); } catch (err) { next(err); }
});

app.get('/api/entries', async (req, res) => {
	// Without user_id, returns every user's entries in the range (team leave calendar).
	const { user_id, from, to } = req.query;
	if (!from || !to) throw badRequest('from and to are required');
	const params = user_id ? [user_id, from, to] : [from, to];
	const [rows] = await pool.query(
		'SELECT id, user_id, type, `date`, full_or_half, notes, join_date, extra_note, cover_details FROM leave_entries ' +
		'WHERE ' + (user_id ? 'user_id = ? AND ' : '') + '`date` BETWEEN ? AND ? ORDER BY `date` DESC',
		params);
	rows.forEach(r => { r.cover_details = parseJsonColumn(r.cover_details); });
	res.json(rows);
});

app.post('/api/entries', async (req, res) => {
	const row = pick(req.body, ENTRY_FIELDS);
	if (!row.id || !row.user_id) throw badRequest('id and user_id are required');
	await pool.query('INSERT INTO leave_entries SET ?', [row]);
	res.status(201).json({ id: row.id });
});

// Saves several entries (e.g. a date range) in one transaction: all or nothing.
app.post('/api/entries/batch', async (req, res) => {
	const rows = (Array.isArray(req.body) ? req.body : []).map(b => pick(b, ENTRY_FIELDS));
	if (!rows.length) throw badRequest('Send an array of entries');
	if (rows.some(r => !r.id || !r.user_id)) throw badRequest('id and user_id are required');
	const values = rows.map(r => ENTRY_FIELDS.map(f => r[f] === undefined ? null : r[f]));
	const conn = await pool.getConnection();
	try {
		await conn.beginTransaction();
		await conn.query(
			'INSERT INTO leave_entries (id, user_id, type, `date`, full_or_half, notes, join_date, extra_note, cover_details) VALUES ?',
			[values]);
		await conn.commit();
	} catch (err) {
		await conn.rollback();
		throw err;
	} finally {
		conn.release();
	}
	res.status(201).json({ ids: rows.map(r => r.id) });
});

app.patch('/api/entries/:id', async (req, res) => {
	const patch = pick(req.body, ENTRY_FIELDS.filter(f => f !== 'id' && f !== 'user_id'));
	if (!Object.keys(patch).length) throw badRequest('Nothing to update');
	await pool.query('UPDATE leave_entries SET ? WHERE id = ?', [patch, req.params.id]);
	res.json({ id: req.params.id });
});

app.delete('/api/entries/:id', async (req, res) => {
	await pool.query('DELETE FROM leave_entries WHERE id = ?', [req.params.id]);
	res.status(204).end();
});

// ── Company holidays (admins add them; everyone's calendar shows them) ──
const HOLIDAY_FIELDS = ['id', 'date', 'name'];

// Databases created before this feature lack the table: create it on first use, so no
// manual migration is needed on the server (same as npm run migrate-company-holidays).
let holidaysTableReady = null;
function ensureHolidaysTable() {
	if (!holidaysTableReady) {
		holidaysTableReady = pool.query(
			'CREATE TABLE IF NOT EXISTS company_holidays (' +
			'  id         VARCHAR(64)  NOT NULL,' +
			'  `date`     DATE         NOT NULL,' +
			'  name       VARCHAR(120) NOT NULL,' +
			'  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
			'  PRIMARY KEY (id),' +
			'  KEY company_holidays_date_idx (`date`)' +
			') ENGINE=InnoDB'
		).catch(err => { holidaysTableReady = null; throw err; }); // retry next time if it failed
	}
	return holidaysTableReady;
}
app.use('/api/holidays', async (req, res, next) => {
	try { await ensureHolidaysTable(); next(); } catch (err) { next(err); }
});

app.get('/api/holidays', async (req, res) => {
	const { from, to } = req.query;
	const [rows] = from && to
		? await pool.query('SELECT id, `date`, name FROM company_holidays WHERE `date` BETWEEN ? AND ? ORDER BY `date`', [from, to])
		: await pool.query('SELECT id, `date`, name FROM company_holidays ORDER BY `date`');
	res.json(rows);
});

app.post('/api/holidays', async (req, res) => {
	const row = pick(req.body, HOLIDAY_FIELDS);
	if (!row.id || !row.date || !String(row.name || '').trim()) throw badRequest('id, date and name are required');
	await pool.query('INSERT INTO company_holidays SET ?', [row]);
	res.status(201).json({ id: row.id });
});

app.patch('/api/holidays/:id', async (req, res) => {
	const patch = pick(req.body, HOLIDAY_FIELDS.filter(f => f !== 'id'));
	if (!Object.keys(patch).length) throw badRequest('Nothing to update');
	await pool.query('UPDATE company_holidays SET ? WHERE id = ?', [patch, req.params.id]);
	res.json({ id: req.params.id });
});

app.delete('/api/holidays/:id', async (req, res) => {
	await pool.query('DELETE FROM company_holidays WHERE id = ?', [req.params.id]);
	res.status(204).end();
});

// ── Daily leave emails (admin picks who gets one, and whose leave it lists) ──
const { emailConfigured, missingEmailSettings, sendLeaveEmails } = require('./leave-email');
// recipient_user_id: the recipient's own profile, so their own leave is always in their email.
const RECIPIENT_FIELDS = ['id', 'recipient_user_id', 'name', 'email', 'user_ids'];

let recipientsTableReady = null;
function ensureRecipientsTable() {
	if (!recipientsTableReady) {
		recipientsTableReady = (async () => {
			await pool.query(
			'CREATE TABLE IF NOT EXISTS leave_email_recipients (' +
			'  id         VARCHAR(64)  NOT NULL,' +
			'  recipient_user_id VARCHAR(64) NULL,' +
			'  name       VARCHAR(120) NOT NULL,' +
			'  email      VARCHAR(190) NOT NULL,' +
			'  user_ids   JSON         NULL,' +
			'  created_at TIMESTAMP    NOT NULL DEFAULT CURRENT_TIMESTAMP,' +
			'  PRIMARY KEY (id)' +
			') ENGINE=InnoDB');
			// Tables made before recipient_user_id existed get the column added.
			const [cols] = await pool.query("SHOW COLUMNS FROM leave_email_recipients LIKE 'recipient_user_id'");
			if (!cols.length) await pool.query('ALTER TABLE leave_email_recipients ADD COLUMN recipient_user_id VARCHAR(64) NULL AFTER id');
		})().catch(err => { recipientsTableReady = null; throw err; });
	}
	return recipientsTableReady;
}
for (const path of ['/api/email-recipients', '/api/leave-email', '/api/cron/leave-email']) {
	app.use(path, async (req, res, next) => {
		try { await ensureRecipientsTable(); next(); } catch (err) { next(err); }
	});
}

function pickRecipient(body, fields) {
	const row = {};
	for (const f of fields) {
		if (!body || body[f] === undefined) continue;
		row[f] = f === 'user_ids' ? JSON.stringify(Array.isArray(body[f]) ? body[f].map(String) : []) : String(body[f]).trim();
	}
	if (row.email !== undefined && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(row.email)) throw badRequest('Enter a valid email address');
	return row;
}

app.get('/api/email-recipients', async (req, res) => {
	const [rows] = await pool.query('SELECT id, recipient_user_id, name, email, user_ids FROM leave_email_recipients ORDER BY name');
	rows.forEach(r => { r.user_ids = parseJsonColumn(r.user_ids); });
	res.json({ configured: emailConfigured(), missing: missingEmailSettings(), recipients: rows });
});

app.post('/api/email-recipients', async (req, res) => {
	const row = pickRecipient(req.body, RECIPIENT_FIELDS);
	if (!row.id || !row.name || !row.email) throw badRequest('id, name and email are required');
	await pool.query('INSERT INTO leave_email_recipients SET ?', [row]);
	res.status(201).json({ id: row.id });
});

app.patch('/api/email-recipients/:id', async (req, res) => {
	const patch = pickRecipient(req.body, RECIPIENT_FIELDS.filter(f => f !== 'id'));
	if (!Object.keys(patch).length) throw badRequest('Nothing to update');
	await pool.query('UPDATE leave_email_recipients SET ? WHERE id = ?', [patch, req.params.id]);
	res.json({ id: req.params.id });
});

app.delete('/api/email-recipients/:id', async (req, res) => {
	await pool.query('DELETE FROM leave_email_recipients WHERE id = ?', [req.params.id]);
	res.status(204).end();
});

// Admin "Send now": sends today's email even when there is nothing to report, so it can be tested.
app.post('/api/leave-email/send', async (req, res) => {
	const onlyId = req.body && req.body.id ? String(req.body.id) : null;
	res.json(await sendLeaveEmails(pool, { onlyId, sendEmpty: true }));
});

// Vercel cron (vercel.json), every morning. Vercel sends "Authorization: Bearer <CRON_SECRET>".
app.get('/api/cron/leave-email', async (req, res) => {
	const secret = process.env.CRON_SECRET;
	if (secret && req.get('authorization') !== 'Bearer ' + secret) return res.status(401).json({ message: 'Unauthorized' });
	res.json(await sendLeaveEmails(pool));
});

// The page shows `message` in its toasts, and matches "duplicate" to spot a taken PIN.
app.use((err, req, res, next) => {
	const status = err.status || (err.code === 'ER_DUP_ENTRY' ? 409 : err.sqlMessage ? 400 : 500);
	if (status === 500) console.error(err);
	res.status(status).json({ message: err.sqlMessage || err.message || 'Server error' });
});

module.exports = app;
