const db = require('../config/database');
const { getMigrationStatus } = require('../config/migrationRunner');

const status = getMigrationStatus(db);
for (const migration of status) {
  console.log(`${migration.applied ? 'APPLIED' : 'PENDING'} ${migration.id} ${migration.description}`);
}
db.close();
process.exit(status.every((migration) => migration.applied) ? 0 : 1);
