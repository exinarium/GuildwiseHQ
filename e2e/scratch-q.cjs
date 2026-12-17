const { Client } = require('pg');
const c = new Client(`postgres://aom:aom@127.0.0.1:5433/${process.argv[2]}`);
c.connect().then(async () => {
  const r = await c.query(process.argv[3]);
  console.table(r.rows);
  await c.end();
});
