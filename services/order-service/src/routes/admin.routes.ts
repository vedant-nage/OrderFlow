import { Router } from 'express';
import { getTenantOverview } from '../controllers/admin.controller';
import { asyncHandler } from '../middleware/async-handler';
import { tenantAuth } from '../middleware/tenant-auth';

const router = Router();

router.use(tenantAuth);
router.get('/overview', asyncHandler(getTenantOverview));

export default router;
