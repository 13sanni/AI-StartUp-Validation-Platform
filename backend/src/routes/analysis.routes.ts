import { Router } from 'express';
import { analyzeIdea, getHistory, getAnalysisById, deleteAnalysis } from '../controllers/analysis.controller';
import { optionalAuth, requireAuth } from '../middleware/auth.middleware';

const router = Router();

router.post('/', optionalAuth, analyzeIdea);
router.get('/history', optionalAuth, getHistory);
router.get('/:id', optionalAuth, getAnalysisById);
router.delete('/:id', requireAuth, deleteAnalysis);

export default router;
