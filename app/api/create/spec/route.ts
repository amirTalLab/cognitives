import { NextRequest, NextResponse } from 'next/server';
import { callClaude, parseJson, MODEL_FAST, CACHE, ClaudeError } from '@/lib/create-project/anthropic';
import { specSystem, specUserText } from '@/lib/create-project/prompts';
import { loadSkill, SKILL_PAPER } from '@/lib/create-project/skills';
import { Candidate } from '@/lib/create-project/types';
import { normalizeSpec } from '@/lib/create-project/normalize';
import { MOCK_SPEC, mockDelay, isMockMode } from '@/lib/create-project/fixtures';
import { errorResponse, paperFrom, requireAccess } from '../_shared';

export const runtime = 'nodejs';
export const maxDuration = 300;

/**
 * Stage 2: extract an editable design spec for the experiment the lecturer picked.
 * The PDF is sent again rather than relying on stage 1's summary, so timings, counts
 * and the reported effect come from the source text instead of a paraphrase.
 */
export async function POST(req: NextRequest) {
  try {
    const denied = await requireAccess(req);
    if (denied) return denied;

    const body = await req.json() as { pdfBase64?: string; pdfUrl?: string; candidate: Candidate };
    const { candidate } = body;
    const pdfBase64 = await paperFrom(body, isMockMode(req));
    if (!candidate?.name) {
      return NextResponse.json({ error: 'No experiment was selected.' }, { status: 400 });
    }

    if (isMockMode(req)) {
      await mockDelay();
      return NextResponse.json({ ...MOCK_SPEC, title: candidate.name || MOCK_SPEC.title });
    }

    const { text, usage, stopReason } = await callClaude({
      model: MODEL_FAST,
      stage: 'spec',
      retryUntil: Date.now() + 150_000,
      system: specSystem(await loadSkill(SKILL_PAPER)),
      maxTokens: 16000,
      messages: [{
        role: 'user',
        content: [
          // Same bytes the analyze stage just cached, so this is a cache read.
          { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }, ...CACHE },
          { type: 'text', text: specUserText(candidate) },
        ],
      }],
    });

    // A spec cut short loses whole design fields, which would silently reach the lecturer
    // as a shorter form than they should be reviewing.
    if (stopReason === 'max_tokens') {
      throw new ClaudeError(
        'The design spec ran out of output room before it was finished. This usually means the paper describes a very complex design; try picking a simpler experiment from the list.',
      );
    }
    // Always a definition: what the standard displays cannot show becomes a custom display.
    // A model that still answers "code" out of habit must not send the live site down the
    // generated-pages path, which cannot finish there.
    // Made whole before it is sent: the form maps over the fields directly.
    return NextResponse.json({ ...normalizeSpec(parseJson<unknown>(text)), buildTarget: 'definition', usage, stopReason });
  } catch (err) {
    return errorResponse(err);
  }
}
