// Leave Logs JSON API backed by MySQL. Used by server.js locally and by api/index.js on Vercel.

const express = require('express');
const mysql = require('mysql2/promise');
const dbConfig = require('./db-config');

const pool = mysql.createPool(dbConfig({
	dateStrings: true, // keep DATE columns as 'YYYY-MM-DD', never shifted by time zone
	connectionLimit: Number(process.env.DB_POOL_SIZE) || 5
}));

// Columns a client may write. Anything else in a request body is ignored.
const PROFILE_FIELDS = ['id', 'name', 'email', 'pin', 'join_date', 'role', 'career_timeline', 'leave_entitlements'];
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

// Databases made before profiles had an email get the column on first use.
let profileEmailReady = null;
function ensureProfileEmail() {
	if (!profileEmailReady) {
		profileEmailReady = (async () => {
			const [cols] = await pool.query("SHOW COLUMNS FROM leave_profiles LIKE 'email'");
			if (!cols.length) await pool.query('ALTER TABLE leave_profiles ADD COLUMN email VARCHAR(190) NULL AFTER name');
		})().catch(err => { profileEmailReady = null; throw err; });
	}
	return profileEmailReady;
}
app.use('/api', async (req, res, next) => {
	try { await ensureProfileEmail(); next(); } catch (err) { next(err); }
});
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
/** Profile email: trimmed, empty → NULL, rejected if it isn't an email address. */
function cleanProfileEmail(row) {
	if (row.email === undefined) return;
	row.email = String(row.email || '').trim() || null;
	if (row.email && !EMAIL_RE.test(row.email)) throw badRequest('Enter a valid email address');
}

// ── Profiles ────────────────────────────────────────────────────
app.post('/api/login', async (req, res) => {
	const pin = String((req.body && req.body.pin) || '').trim();
	const [rows] = await pool.query(
		'SELECT id, name, join_date, role FROM leave_profiles WHERE pin = ?', [pin]);
	res.json(rows[0] || null);
});

app.get('/api/profiles', async (req, res) => {
	const [rows] = await pool.query(
		'SELECT id, name, email, join_date, role, pin FROM leave_profiles ORDER BY name');
	res.json(rows);
});

app.get('/api/profiles/:id', async (req, res) => {
	const [rows] = await pool.query(
		'SELECT id, name, email, join_date, role, career_timeline, leave_entitlements FROM leave_profiles WHERE id = ?',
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
	cleanProfileEmail(row);
	await pool.query('INSERT INTO leave_profiles SET ?', [row]);
	res.status(201).json({ id: row.id });
});

app.patch('/api/profiles/:id', async (req, res) => {
	const patch = pick(req.body, PROFILE_FIELDS.filter(f => f !== 'id'));
	if (!Object.keys(patch).length) throw badRequest('Nothing to update');
	cleanProfileEmail(patch);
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
// 'pending': leave copied from a worksheet while its owner hasn't chosen the type yet.
const LEAVE_TYPE_CHECK = "CHECK (type IN ('annual', 'casual', 'study', 'other', 'pending'))";
let leaveTypesReady = null;
function ensureLeaveTypes() {
	if (!leaveTypesReady) {
		leaveTypesReady = (async () => {
			const [[row]] = await pool.query('SHOW CREATE TABLE leave_entries');
			const ddl = row['Create Table'];
			if (/leave_entries_type_chk/.test(ddl) && !/'pending'/.test(ddl)) {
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

// Leave added by hand replaces a worksheet copy of the same day that is still waiting for details,
// so the person isn't emailed about leave they've already entered.
async function dropWaitingCopies(rows) {
	const ids = rows.filter(r => r.date && !String(r.id).startsWith('ws_'))
		.map(r => worksheets.entryId(r.user_id, String(r.date).slice(0, 10)));
	if (!ids.length) return;
	const [res] = await pool.query("DELETE FROM leave_entries WHERE type = 'pending' AND id IN (?)", [ids]);
	if (res.affectedRows) await pool.query('DELETE FROM leave_type_requests WHERE entry_id IN (?)', [ids]).catch(() => {});
}

app.post('/api/entries', async (req, res) => {
	const row = pick(req.body, ENTRY_FIELDS);
	if (!row.id || !row.user_id) throw badRequest('id and user_id are required');
	await pool.query('INSERT INTO leave_entries SET ?', [row]);
	await dropWaitingCopies([row]);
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
	await dropWaitingCopies(rows);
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

// ── Worksheet sync (leave copied from each linked person's Google Sheet) ──
const worksheets = require('./worksheet-sync');
let worksheetTablesReady = null;
function ensureWorksheetTables() {
	if (!worksheetTablesReady) {
		worksheetTablesReady = worksheets.ensureTables(pool).catch(err => { worksheetTablesReady = null; throw err; });
	}
	return worksheetTablesReady;
}
for (const path of ['/api/worksheets', '/api/leave-type', '/api/cron/leave-email']) {
	app.use(path, async (req, res, next) => {
		try { await ensureWorksheetTables(); next(); } catch (err) { next(err); }
	});
}
/** Address of this site, for links in emails. APP_URL overrides it. */
function baseUrl(req) {
	if (process.env.APP_URL) return process.env.APP_URL.replace(/\/+$/, '');
	return (req.get('x-forwarded-proto') || req.protocol) + '://' + req.get('host');
}

app.get('/api/worksheets', async (req, res) => {
	const [rows] = await pool.query(
		'SELECT l.user_id, p.name, l.email, p.email AS profile_email, l.sheet_url, l.last_sync_at, l.last_result FROM worksheet_links l ' +
		'LEFT JOIN leave_profiles p ON p.id = l.user_id ORDER BY p.name');
	res.json({ configured: emailConfigured(), links: rows });
});

app.put('/api/worksheets/:userId', async (req, res) => {
	const email = String((req.body && req.body.email) || '').trim();
	const sheetUrl = String((req.body && req.body.sheet_url) || '').trim();
	// Empty: the email in their profile is used.
	if (email && !EMAIL_RE.test(email)) throw badRequest('Enter a valid email address');
	worksheets.csvUrl(sheetUrl); // throws if it isn't a Google Sheets link
	await pool.query(
		'INSERT INTO worksheet_links (user_id, email, sheet_url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE email = VALUES(email), sheet_url = VALUES(sheet_url)',
		[req.params.userId, email, sheetUrl]);
	res.json({ user_id: req.params.userId });
});

/** Syncs links a few at a time; failures are saved on the link and returned, not thrown. */
async function syncLinks(links, cache) {
	const out = [];
	let next = 0;
	async function worker() {
		while (next < links.length) {
			const link = links[next++];
			try { out.push(await worksheets.syncOne(pool, link, ensureLeaveTypes, cache)); } catch (err) {
				await pool.query('UPDATE worksheet_links SET last_sync_at = NOW(), last_result = ? WHERE user_id = ?', ['Failed: ' + err.message, link.user_id]);
				out.push({ user_id: link.user_id, error: err.message });
			}
		}
	}
	await Promise.all(Array.from({ length: Math.min(5, links.length) }, worker));
	return out;
}

// Admin "Link & sync everyone": with a shared spreadsheet link, links every employee whose name matches
// a tab, then syncs every linked worksheet at once. Emails go only about newly found days.
app.post('/api/worksheets/sync-all', async (req, res) => {
	const sheetUrl = String((req.body && req.body.sheet_url) || '').trim();
	const cache = new Map();
	const report = { newlyLinked: [], noTab: [], unusedTabs: [], ambiguous: [] };
	if (sheetUrl) {
		if (!worksheets.sheetId(sheetUrl)) throw badRequest('That is not a Google Sheets link');
		const shared = sheetUrl.replace(/[#?].*$/, '') + '?usp=sharing'; // the whole spreadsheet, not one tab
		const tabs = await worksheets.listTabs(shared, cache);
		const [profiles] = await pool.query('SELECT id, name FROM leave_profiles ORDER BY name');
		const [existing] = await pool.query('SELECT user_id, email FROM worksheet_links');
		const emailOf = new Map(existing.map(l => [l.user_id, l.email]));
		const recipientEmail = new Map();
		try {
			const [rows] = await pool.query('SELECT recipient_user_id, email FROM leave_email_recipients WHERE recipient_user_id IS NOT NULL');
			rows.forEach(r => recipientEmail.set(r.recipient_user_id, r.email));
		} catch { /* no leave email recipients yet */ }
		const byTab = new Map();
		for (const p of profiles) {
			const tab = worksheets.matchTab(tabs, p.name);
			if (!tab) { report.noTab.push(p.name); continue; }
			byTab.set(tab.gid, (byTab.get(tab.gid) || []).concat({ p, tab }));
		}
		for (const [, list] of byTab) {
			if (list.length > 1) { report.ambiguous.push(list[0].tab.name + ' (' + list.map(x => x.p.name).join(', ') + ')'); continue; }
			const { p } = list[0];
			const email = emailOf.get(p.id) || recipientEmail.get(p.id) || '';
			await pool.query(
				'INSERT INTO worksheet_links (user_id, email, sheet_url) VALUES (?, ?, ?) ON DUPLICATE KEY UPDATE sheet_url = VALUES(sheet_url), email = IF(email = \'\', VALUES(email), email)',
				[p.id, email, shared]);
			if (!emailOf.has(p.id)) report.newlyLinked.push(p.name);
		}
		const used = new Set(byTab.keys());
		report.unusedTabs = tabs.filter(t => !used.has(t.gid) && !/^template$/i.test(t.name.trim())).map(t => t.name);
	}
	const [links] = await pool.query('SELECT l.user_id, l.email, l.sheet_url, p.name, p.email AS profile_email FROM worksheet_links l LEFT JOIN leave_profiles p ON p.id = l.user_id');
	const results = await syncLinks(links, cache);
	const names = new Map(links.map(l => [l.user_id, l.name]));
	results.forEach(r => { r.name = names.get(r.user_id) || r.user_id; });
	const emails = await worksheets.sendTypeQuestions(pool, baseUrl(req), null, {});
	res.json({ ...report, synced: results.filter(r => !r.error).length, failed: results.filter(r => r.error), results,
		noEmail: links.filter(l => !l.email && !l.profile_email).map(l => l.name || l.user_id), emails });
});

app.delete('/api/worksheets/:userId', async (req, res) => {
	await pool.query('DELETE FROM worksheet_links WHERE user_id = ?', [req.params.userId]);
	res.status(204).end();
});

// Admin "Sync now": copies the person's leave from their sheet, then emails them about any leave waiting for a type.
app.post('/api/worksheets/:userId/sync', async (req, res) => {
	const [[link]] = await pool.query('SELECT user_id, email, sheet_url FROM worksheet_links WHERE user_id = ?', [req.params.userId]);
	if (!link) throw badRequest('No worksheet linked for this user');
	let result;
	try {
		result = await worksheets.syncOne(pool, link, ensureLeaveTypes);
	} catch (err) {
		await pool.query('UPDATE worksheet_links SET last_sync_at = NOW(), last_result = ? WHERE user_id = ?', ['Failed: ' + err.message, link.user_id]);
		throw Object.assign(err, { status: err.status || 400 });
	}
	result.emails = await worksheets.sendTypeQuestions(pool, baseUrl(req), link.user_id, { force: true });
	res.json(result);
});

// "Fill in leave details" button in the email: a form for type, full/half/covered, cover days and reason.
app.get('/api/leave-type/form', async (req, res) => {
	res.type('html').send(await worksheets.renderForm(pool, req.query));
});
app.post('/api/leave-type/save', async (req, res) => {
	await ensureLeaveTypes();
	const out = await worksheets.saveForm(pool, req.body);
	res.status(out.status).json(out.json);
});
// Several leave days waiting: one form for all of them.
app.get('/api/leave-type/bulk', async (req, res) => {
	res.type('html').send(await worksheets.renderBulkForm(pool, req.query));
});
app.post('/api/leave-type/save-bulk', async (req, res) => {
	await ensureLeaveTypes();
	const out = await worksheets.saveBulkForm(pool, req.body);
	res.status(out.status).json(out.json);
});
// One-click type buttons from emails sent before the form existed.
app.get('/api/leave-type/choose', async (req, res) => {
	res.type('html').send(await worksheets.chooseType(pool, req.query));
});

// Vercel cron (vercel.json), every morning. Vercel sends "Authorization: Bearer <CRON_SECRET>".
// Syncs every linked worksheet first, so the leave emails include leave added there.
app.get('/api/cron/leave-email', async (req, res) => {
	const secret = process.env.CRON_SECRET;
	if (secret && req.get('authorization') !== 'Bearer ' + secret) return res.status(401).json({ message: 'Unauthorized' });
	const [links] = await pool.query('SELECT user_id, email, sheet_url FROM worksheet_links');
	const sync = await syncLinks(links, new Map());
	const typeEmails = await worksheets.sendTypeQuestions(pool, baseUrl(req), null, { reminders: true });
	const leaveEmails = emailConfigured() ? await sendLeaveEmails(pool) : { skipped: 'email not set up' };
	res.json({ sync, typeEmails, leaveEmails });
});

// The page shows `message` in its toasts, and matches "duplicate" to spot a taken PIN.
app.use((err, req, res, next) => {
	const status = err.status || (err.code === 'ER_DUP_ENTRY' ? 409 : err.sqlMessage ? 400 : 500);
	if (status === 500) console.error(err);
	res.status(status).json({ message: err.sqlMessage || err.message || 'Server error' });
});

module.exports = app;
