import { NextRequest, NextResponse } from 'next/server';
import { callClaude, parseJson, MODEL_FAST, CACHE } from '@/lib/create-project/anthropic';
import { analyzeSystem, ANALYZE_USER_TEXT } from '@/lib/create-project/prompts';
import { loadSkill, SKILL_PAPER } from '@/lib/create-project/skills';
import { normalizeAnalysis } from '@/lib/create-project/normalize';
import { MOCK_ANALYSIS, MOCK_ANALYSIS_EMPTY, mockDelay, isMockMode } from '@/lib/create-project/fixtures';
import { errorResponse, paperFrom, requireAccess } from '../_shared';
import { withSecondTry } from '@/lib/create-project/second-try';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Stage 1: read the uploaded paper and list the experiments in it, each with a
 * feasibility verdict. The PDF is passed to the Messages API as a document block, so
 * no server-side PDF text extraction (and no poppler binary) is needed — which matters
 * because the local `pdftotext` fallback the skill uses does not exist on Vercel.
 */
export async function POST(req: NextRequest) {
  try {
    const denied = await requireAccess(req);
    if (denied) return denied;

    const body = await req.json() as { pdfBase64?: string; pdfUrl?: string; filename?: string };
    const { filename } = body;
    const pdfBase64 = await paperFrom(body, isMockMode(req));

    if (isMockMode(req)) {
      await mockDelay();
      // Filename is the switch between the two branches worth eyeballing: a paper with
      // usable experiments, and the refusal case. Name a test file "…review.pdf" to see
      // the latter.
      const empty = /review|phenomenolog/i.test(filename ?? '');
      return NextResponse.json(empty ? MOCK_ANALYSIS_EMPTY : MOCK_ANALYSIS);
    }

    const system = analyzeSystem(await loadSkill(SKILL_PAPER));
    // No new call or retry once there is not clearly time left to finish one.
    const deadline = Date.now() + 150_000;
    // An answer cut off or unreadable is asked for once more, saying what to fix.
    const { value, usage, stopReason } = await withSecondTry(
      note => callClaude({
        model: MODEL_FAST,
        stage: 'analyze',
        retryUntil: deadline,
        system,
        maxTokens: 16000,
        messages: [{
          role: 'user',
          content: [
            // Cached: the spec stage sends this same PDF again a moment later, and a paper
            // is the largest single input in the pipeline.
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }, ...CACHE },
            { type: 'text', text: ANALYZE_USER_TEXT + note },
          ],
        }],
      }),
      text => parseJson<unknown>(text),
      {
        deadline,
        cutOffMessage: 'The list of experiments ran out of output room twice. The paper is unusually long or describes very many studies; try a shorter paper, or write the design by hand.',
      },
    );
    // Made whole before it is sent: the page maps over the list directly.
    return NextResponse.json({ ...normalizeAnalysis(value), usage, stopReason });
  } catch (err) {
    return errorResponse(err);
  }
}
