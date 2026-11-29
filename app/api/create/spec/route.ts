import { NextRequest, NextResponse } from 'next/server';
import { callClaude, parseJson, MODEL_FAST, CACHE } from '@/lib/create-project/anthropic';
import { specSystem, specUserText } from '@/lib/create-project/prompts';
import { loadSkill, SKILL_PAPER } from '@/lib/create-project/skills';
import { Candidate } from '@/lib/create-project/types';
import { normalizeSpec } from '@/lib/create-project/normalize';
import { MOCK_SPEC, mockDelay, isMockMode } from '@/lib/create-project/fixtures';
import { errorResponse, paperFrom, requireAccess } from '../_shared';
import { withSecondTry } from '@/lib/create-project/second-try';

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

    const system = specSystem(await loadSkill(SKILL_PAPER));
    const deadline = Date.now() + 150_000;
    // A spec cut short loses whole design fields, which would silently reach the lecturer as
    // a shorter form than they should be reviewing — so a cut-off answer is never used. It
    // is asked for once more, concisely, as is one that could not be read.
    const { value, usage, stopReason } = await withSecondTry(
      note => callClaude({
        model: MODEL_FAST,
        stage: 'spec',
        retryUntil: deadline,
        system,
        maxTokens: 16000,
        messages: [{
          role: 'user',
          content: [
            // Same bytes the analyze stage just cached, so this is a cache read.
            { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfBase64 }, ...CACHE },
            { type: 'text', text: specUserText(candidate) + note },
          ],
        }],
      }),
      text => parseJson<unknown>(text),
      {
        deadline,
        briefNote: '\n\nYOUR PREVIOUS ANSWER WAS TOO LONG AND WAS CUT OFF. Answer again with every field, but state each value concisely: numbers, counts, timings and short lists rather than prose. Keep every number from the paper. Return only the JSON.',
        cutOffMessage: 'The design spec ran out of output room twice. The paper describes a very complex design; try picking a simpler experiment from the list.',
      },
    );
    // Always a definition: what the standard displays cannot show becomes a custom display.
    // A model that still answers "code" out of habit must not send the live site down the
    // generated-pages path, which cannot finish there.
    // Made whole before it is sent: the form maps over the fields directly.
    return NextResponse.json({ ...normalizeSpec(value), buildTarget: 'definition', usage, stopReason });
  } catch (err) {
    return errorResponse(err);
  }
}
