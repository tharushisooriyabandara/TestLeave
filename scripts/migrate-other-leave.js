// Adds "Other" leave to an existing database by allowing 'other' as a leave type.
// Other leave has no allowance; the app shows it only once some is taken.
// Run:  npm run migrate-other-leave    (safe to re-run; the server also does this on first save)

const mysql = require('mysql2/promise');
const dbConfig = require('../db-config');

(async () => {
	const cfg = dbConfig();
	const db = await mysql.createConnection(cfg);
	try {
		const [[row]] = await db.query('SHOW CREATE TABLE leave_entries');
		const ddl = row['Create Table'];
		if (/leave_entries_type_chk/.test(ddl) && !/'other'/.test(ddl)) {
			await db.query('ALTER TABLE leave_entries DROP CONSTRAINT leave_entries_type_chk');
			await db.query("ALTER TABLE leave_entries ADD CONSTRAINT leave_entries_type_chk CHECK (type IN ('annual', 'casual', 'study', 'other'))");
			console.log("Leave type check now allows 'other'");
		}
		console.log('Other leave migration done on ' + cfg.host);
	} finally {
		await db.end();
	}
})().catch(err => {
	console.error('Migration failed: ' + err.message);
	process.exit(1);
});
