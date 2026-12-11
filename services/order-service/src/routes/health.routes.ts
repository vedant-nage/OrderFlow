import { Router } from 'express';
import { pool } from '../database/pool';
import { asyncHandler } from '../middleware/async-handler';

const router = Router();

router.get('/', asyncHandler(async (_request, response) => {
  await pool.query('SELECT 1');
  response.status(200).json({ status: 'ok', service: 'order-service' });
}));

export default router;
