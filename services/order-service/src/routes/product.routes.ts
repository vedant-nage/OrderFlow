import { Router } from 'express';
import { createProduct, listProducts, updateStock } from '../controllers/product.controller';
import { asyncHandler } from '../middleware/async-handler';
import { tenantAuth } from '../middleware/tenant-auth';

const router = Router();

router.use(tenantAuth);
router.get('/', asyncHandler(listProducts));
router.post('/', asyncHandler(createProduct));
router.put('/:id/stock', asyncHandler(updateStock));

export default router;