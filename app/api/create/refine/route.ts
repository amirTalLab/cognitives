import { NextRequest, NextResponse } from 'next/server';
import { callClaude, parseJson, MODEL_STRONG, CACHE, type Usage } from '@/lib/create-project/anthropic';
import { definitionSystem, refineUserText } from '@/lib/create-project/prompts';
import { loadSkill, loadSource, SKILL_CODEGEN } from '@/lib/create-project/skills';
import { ChatMessage } from '@/lib/create-project/types';
import { ExperimentDefinition } from '@/lib/experiment-runtime/schema';
import { validate } from '@/lib/experiment-runtime/validate';
import { autofix } from '@/lib/experiment-runtime/autofix';
import { isMockMode, mockDelay } from '@/lib/create-project/fixtures';
import { errorResponse, requireAccess } from '../_shared';

export const runtime = 'nodejs';
export const maxDuration = 300;

/** One automatic repair of an edit that does not validate — paid only when it is needed. */
const MAX_REPAIRS = 1;

function sumUsage(parts: Usage[]): Usage {
  return parts.reduce((a, u) => ({
    input: a.input + u.input,
    output: a.output + u.output,
    cacheWrite: a.cacheWrite + u.cacheWrite,
    cacheRead: a.cacheRead + u.cacheRead,
  }), { input: 0, output: 0, cacheWrite: 0, cacheRead: 0 });
}

/**
 * Applies a plain-language change to an experiment definition.
 *
 * The definition path's version of refining. Far cheaper than editing code — the whole
 * experiment is a few KB, so a turn sends and returns a fraction of what rewriting TSX
 * files costs — and the result is validated before it reaches the preview, so a bad edit
 * is caught in seconds rather than surfacing as a broken experiment.
 */
export async function POST(req: NextRequest) {
  try {
    const denied = await requireAccess(req);
    if (denied) return denied;

    const { definition, messages } = await req.json() as {
      definition: ExperimentDefinition;
      messages: ChatMessage[];
    };

    if (!definition?.slug) {
      return NextResponse.json({ error: 'There is no experiment to refine yet.' }, { status: 400 });
    }
    const request = messages?.[messages.length - 1];
    if (!request || request.role !== 'user') {
      return NextResponse.json({ error: 'No message to respond to.' }, { status: 400 });
    }

    if (isMockMode(req)) {
      await mockDelay(700);
      return NextResponse.json({
        definition,
        issues: [],
        reply: `**Mock mode** — nothing was changed.\n\nYou asked: "${request.content}"\n\nWith a real API key the definition would be edited and the preview above would rebuild.`,
      });
    }

    const [skill, schema] = await Promise.all([
      loadSkill(SKILL_CODEGEN),
      loadSource('lib/experiment-runtime/schema.ts'),
    ]);

    const system = definitionSystem(skill, schema);
    const usages: Usage[] = [];
    const started = Date.now();
    const errorsOf = (d: ExperimentDefinition) => validate(d).filter(i => i.severity === 'error').map(i => i.message);

    // The edit, then ONE automatic repair if it does not validate. Mechanical slips are fixed
    // for free before either is judged.
    let conversation = messages;
    let base = definition;
    let candidate: ExperimentDefinition | null = null;
    let reply = '';
    let remaining: string[] = [];
    for (let attempt = 0; attempt <= MAX_REPAIRS; attempt++) {
      const { text, usage } = await callClaude({
        model: MODEL_STRONG,
        stage: 'refine',
        retryUntil: started + 150_000,
        system,
        // A refine returns the prose reply AND the whole definition rewritten, so it needs at
        // least as much room as writing that definition took in the first place. At 8000 it
        // had less than half, which put every definition past about 7,500 tokens permanently
        // beyond editing. Matching the build stage costs nothing — output is billed as used.
        maxTokens: 16000,
        messages: [{ role: 'user', content: [{ type: 'text', text: refineUserText(base, conversation), ...CACHE }] }],
      });
      usages.push(usage);

      let result: { reply?: string; definition?: ExperimentDefinition };
      try {
        result = parseJson<{ reply: string; definition: ExperimentDefinition }>(text);
      } catch (err) {
        if (attempt === MAX_REPAIRS) throw err;
        conversation = [...messages, { role: 'user', content:
          `[Automatic check] Your reply could not be read as JSON (${err instanceof Error ? err.message : 'unknown error'}). `
          + 'Return the reply and the complete definition again as valid JSON.' }];
        continue;
      }
      if (!result.definition || typeof result.definition !== 'object') {
        // A reply with no definition is an answer, not an edit: the experiment stays as it was.
        return NextResponse.json({ definition, issues: validate(definition), reply: result.reply ?? '', usage: sumUsage(usages) });
      }
      reply = result.reply ?? reply;
      candidate = autofix({ ...result.definition, slug: definition.slug }).definition;
      remaining = errorsOf(candidate);
      if (remaining.length === 0) {
        return NextResponse.json({ definition: candidate, issues: validate(candidate), reply, usage: sumUsage(usages) });
      }
      // No repair call once the clock is nearly spent: the platform would kill this request
      // and the edit would be lost. The browser's own check sends what is left back again.
      if (Date.now() - started > 150_000) break;
      // Repair the edited version, not the original: the change itself was wanted.
      base = candidate;
      conversation = [...messages, { role: 'assistant', content: reply }, { role: 'user', content:
        '[Automatic check] The definition you returned does not run. Fix exactly these problems and return the reply and the complete corrected definition:\n'
        + remaining.map(e => `- ${e}`).join('\n') }];
    }

    // Still not runnable. Never swap a working experiment for a broken one: the lecturer
    // keeps what they had, and is told plainly that this change did not go through.
    const before = errorsOf(definition);
    if (candidate && before.length > 0 && remaining.length < before.length) {
      // The original was broken too, and this is less broken: keep the progress.
      return NextResponse.json({ definition: candidate, issues: validate(candidate), reply, usage: sumUsage(usages) });
    }
    return NextResponse.json({
      definition,
      issues: validate(definition),
      reply: `I could not make that change without breaking the experiment, so I left it exactly as it was. `
        + 'Try describing the change differently, or in smaller steps.',
      kept: true,
      rejected: remaining,
      usage: sumUsage(usages),
    });
  } catch (err) {
    return errorResponse(err);
  }
}
