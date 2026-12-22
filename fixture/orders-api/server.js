import { app } from './app.js';
import { pool } from './db.js';

await pool.query('CREATE TABLE IF NOT EXISTS orders (id serial PRIMARY KEY, reference text NOT NULL, amount integer NOT NULL)');
app.listen(Number(process.env.PORT ?? 3456));
