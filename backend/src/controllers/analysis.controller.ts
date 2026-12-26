import { Response } from 'express';
import { createWorkflow } from '../ai/orchestrator';
import { PrismaClient } from '@prisma/client';
import bcrypt from 'bcryptjs';
import crypto from 'crypto';
import { AnalysisInput, getCachedAnalysis, setCachedAnalysis } from '../cache';
import { AuthRequest, GUEST_EMAIL } from '../middleware/auth.middleware';

const prisma = new PrismaClient();

// Helper to log each agent step
async function logAgent(analysisId: string, agentName: string, input: any, runner: () => Promise<any>) {
  const start = Date.now();
  await prisma.agentLog.create({
    data: { analysisId, agentName, input, status: 'STARTED' }
  });
  try {
    const result = await runner();
    await prisma.agentLog.updateMany({
      where: { analysisId, agentName, status: 'STARTED' },
      data: { output: result, status: 'COMPLETED', executionMs: Date.now() - start }
    });
    return result;
  } catch (err: any) {
    await prisma.agentLog.updateMany({
      where: { analysisId, agentName, status: 'STARTED' },
      data: { output: { error: err.message }, status: 'FAILED', executionMs: Date.now() - start }
    });
    throw err;
  }
}

export const analyzeIdea = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { idea, audience, country } = req.body;

    if (!idea || typeof idea !== 'string' || idea.trim().length === 0) {
      res.status(400).json({ error: 'Startup idea is required' });
      return;
    }

    // Only trust the user ID from the verified JWT, never one sent in the request
    let actualUserId = req.user?.userId;
    if (!actualUserId) {
      let guestUser = await prisma.user.findUnique({ where: { email: GUEST_EMAIL } });
      if (!guestUser) {
        try {
          const hashedPassword = await bcrypt.hash(crypto.randomBytes(32).toString('hex'), 10);
          guestUser = await prisma.user.create({
            data: {
              email: GUEST_EMAIL,
              password: hashedPassword,
              name: 'Guest User'
            }
          });
        } catch (err: any) {
          if (err.code === 'P2002') {
            guestUser = await prisma.user.findUnique({ where: { email: GUEST_EMAIL } });
          } else {
            throw err;
          }
        }
      }
      actualUserId = guestUser!.id;
      if (!actualUserId) {
        res.status(500).json({ error: 'Failed to resolve user account' });
        return;
      }
    }

    const input: AnalysisInput = {
      idea: idea.trim(),
      audience: audience?.trim() || 'Global',
      country: country?.trim() || 'Worldwide'
    };

    // 1. Create Project and Analysis in DB
    const project = await prisma.project.create({
      data: {
        userId: actualUserId,
        ...input
      }
    });

    const analysis = await prisma.analysis.create({
      data: {
        projectId: project.id,
        status: "PROCESSING"
      }
    });

    console.log(`Starting LangGraph AI Workflow for Analysis ${analysis.id}...`);

    // 2. Check Redis cache first
    let finalState = await getCachedAnalysis(input);
    let totalMs = 0;

    if (finalState) {
      console.log(`⚡ Using cached result — skipping AI pipeline`);
    } else {
      // Run LangGraph workflow with agent logging
      const startTime = Date.now();
      const workflow = createWorkflow();
      try {
        finalState = await logAgent(analysis.id, 'LangGraph Pipeline', { idea: idea.trim(), audience, country }, async () => {
          return await workflow.invoke(input);
        });
      } catch (pipelineError) {
        console.error('AI Pipeline failed:', pipelineError);
        await prisma.analysis.update({
          where: { id: analysis.id },
          data: { status: 'FAILED' }
        });
        res.status(500).json({ error: 'AI analysis pipeline failed. Please try again in a moment.' });
        return;
      }
      totalMs = Date.now() - startTime;
      console.log(`✅ AI Pipeline completed in ${(totalMs / 1000).toFixed(1)}s`);

      // Cache the result for future identical queries
      await setCachedAnalysis(input, finalState);
    }

    // Log individual agent outputs for observability
    const agentOutputs = [
      { name: 'Market Research Agent', output: finalState.marketResearch },
      { name: 'Competitor Agent', output: finalState.competitors },
      { name: 'SWOT Agent', output: finalState.swot },
      { name: 'Product Manager Agent', output: finalState.productMVP },
      { name: 'Tech Architect Agent', output: finalState.techStack },
      { name: 'Scoring Agent', output: finalState.viabilityScore },
    ];

    for (const agent of agentOutputs) {
      if (agent.output) {
        await prisma.agentLog.create({
          data: {
            analysisId: analysis.id,
            agentName: agent.name,
            input: { idea: idea.trim() },
            output: agent.output,
            status: 'COMPLETED',
            executionMs: Math.round(totalMs / agentOutputs.length)
          }
        });
      }
    }

    // 3. Save Results back to DB
    await prisma.analysis.update({
      where: { id: analysis.id },
      data: {
        status: "COMPLETED",
        score: finalState.viabilityScore?.score || null
      }
    });

    await prisma.report.create({
      data: {
        analysisId: analysis.id,
        content: finalState as any
      }
    });

    // 4. Log Competitors
    if (finalState.competitors?.competitors) {
      for (const comp of finalState.competitors.competitors) {
        await prisma.competitor.create({
          data: {
            analysisId: analysis.id,
            name: comp.name,
            strengths: [comp.strength],
            weaknesses: [comp.weakness]
          }
        });
      }
    }

    res.json({
      message: 'Analysis complete',
      analysisId: analysis.id,
      report: finalState
    });
  } catch (error) {
    console.error('Analysis error:', error);
    res.status(500).json({ error: 'Internal server error during AI analysis' });
  }
};

// GET /api/analyze/:id
export const getAnalysisById = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    if (!id) {
      res.status(400).json({ error: 'Analysis ID is required' });
      return;
    }

    const analysis = await prisma.analysis.findUnique({
      where: { id },
      include: {
        project: { include: { user: { select: { email: true } } } },
        reports: {
          orderBy: { createdAt: 'desc' },
          take: 1,
        },
        competitors: true,
        agentLogs: {
          orderBy: { createdAt: 'asc' },
        },
      },
    });

    // Guest reports open for anyone with the link; all others only for their owner.
    // Reply 404 (not 403) so a stranger can't tell that the report exists.
    const canView =
      analysis &&
      (analysis.project.user.email === GUEST_EMAIL || analysis.project.userId === req.user?.userId);
    if (!canView) {
      res.status(404).json({ error: 'Analysis not found' });
      return;
    }

    const reportContent = (analysis.reports[0]?.content as any) || null;

    res.json({
      analysisId: analysis.id,
      idea: analysis.project.idea,
      audience: analysis.project.audience,
      country: analysis.project.country,
      score: analysis.score,
      status: analysis.status,
      createdAt: analysis.createdAt,
      report: reportContent,
      competitors: analysis.competitors,
      agentLogs: analysis.agentLogs,
    });
  } catch (error) {
    console.error('Fetch analysis error:', error);
    res.status(500).json({ error: 'Failed to fetch analysis' });
  }
};

// GET /api/analyze/history
export const getHistory = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const userId = req.user?.userId;
    if (!userId) {
      res.status(401).json({ error: 'Authentication required to view history' });
      return;
    }

    const projects = await prisma.project.findMany({
      where: { userId },
      orderBy: { createdAt: 'desc' },
      include: {
        analyses: {
          orderBy: { createdAt: 'desc' },
          take: 1,
          include: {
            reports: { take: 1 }
          }
        }
      }
    });

    const history = projects.map((p: any) => {
      const analysis = p.analyses[0];
      return {
        id: p.id,
        idea: p.idea,
        audience: p.audience,
        country: p.country,
        date: p.createdAt,
        score: analysis?.score || null,
        status: analysis?.status || 'PENDING',
        analysisId: analysis?.id || null,
        report: analysis?.reports[0]?.content || null,
      };
    });

    res.json({ history });
  } catch (error) {
    console.error('History fetch error:', error);
    res.status(500).json({ error: 'Failed to fetch history' });
  }
};

// DELETE /api/analyze/:id
export const deleteAnalysis = async (req: AuthRequest, res: Response): Promise<void> => {
  try {
    const { id } = req.params;
    const userId = req.user?.userId;

    if (!userId) {
      res.status(401).json({ error: 'Authentication required to delete analysis' });
      return;
    }

    const analysis = await prisma.analysis.findUnique({
      where: { id },
      include: { project: true },
    });

    if (!analysis) {
      res.status(404).json({ error: 'Analysis not found' });
      return;
    }

    if (analysis.project.userId !== userId) {
      res.status(403).json({ error: 'Forbidden: You do not own this analysis' });
      return;
    }

    const projectId = analysis.projectId;

    await prisma.$transaction([
      prisma.agentLog.deleteMany({ where: { analysisId: id } }),
      prisma.competitor.deleteMany({ where: { analysisId: id } }),
      prisma.report.deleteMany({ where: { analysisId: id } }),
      prisma.analysis.delete({ where: { id } }),
    ]);

    const remaining = await prisma.analysis.count({ where: { projectId } });
    if (remaining === 0) {
      await prisma.project.delete({ where: { id: projectId } }).catch(() => {});
    }

    res.json({ message: 'Analysis deleted successfully' });
  } catch (error) {
    console.error('Delete analysis error:', error);
    res.status(500).json({ error: 'Failed to delete analysis' });
  }
};
