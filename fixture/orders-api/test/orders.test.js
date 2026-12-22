import { test } from 'node:test';
import assert from 'node:assert/strict';
import pg from 'pg';

test('creating an order answers 201 with its reference', async () => {
  pg.Pool.prototype.query = async () => ({ rows: [] });
  const { app } = await import('../app.js');
  const server = app.listen(0);
  try {
    const response = await fetch(`http://127.0.0.1:${server.address().port}/orders`, {
      method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ reference: 'A-1', amount: 5 }),
    });
    assert.equal(response.status, 201);
    assert.deepEqual(await response.json(), { reference: 'A-1' });
  } finally {
    server.close();
  }
});
