import express from 'express';
import { pool } from './db.js';

export const app = express();
app.use(express.json());
app.get('/health', (_req, res) => res.send('ok'));
app.post('/orders', async (req, res) => {
  const { reference, amount } = req.body;
  await pool.query('INSERT INTO orders (reference, amount) VALUES ($1, $2)', [reference, amount]);
  res.status(201).json({ reference });
});
