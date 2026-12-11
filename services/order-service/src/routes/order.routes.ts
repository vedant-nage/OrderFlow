import { Router } from 'express';
import { getOrderById, listOrders, postOrder } from '../controllers/order.controller';
import { asyncHandler } from '../middleware/async-handler';
import { tenantAuth } from '../middleware/tenant-auth';

const router = Router();

router.use(tenantAuth);
router.post('/', asyncHandler(postOrder));
router.get('/', asyncHandler(listOrders));
router.get('/:id', asyncHandler(getOrderById));

export default router;