import { NextRequest, NextResponse } from 'next/server';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { validateSlug, StagingError } from '@/lib/create-project/staging';
import { errorResponse } from '../_shared';

export const runtime = 'nodejs';

/**
 * Puts a finished experiment on the homepage and into the middleware lock list.
 *
 * These two files are shared by all sixteen existing experiments, which is exactly why
 * generated code is never allowed to write them — a bad generation editing app/page.tsx
 * takes down the whole site. So the edits are made here instead, by the app, from
 * validated values: the model never supplies the text that gets inserted.
 *
 * Idempotent — registering twice is a no-op, so Regenerate cannot duplicate an entry.
 */

/** Reuses an icon app/page.tsx already imports, so registration never edits the imports. */
const DEFAULT_ICON = 'Shapes';

export async function POST(req: NextRequest) {
  try {
    if (process.env.NODE_ENV !== 'development') {
      return NextResponse.json(
        { error: 'Registration edits source files, so it only works locally (npm run dev). On a deployed site, download the files and commit them.' },
        { status: 403 },
      );
    }

    const { slug, title, titleHe, category, target } = await req.json() as {
      slug: string; title: string; titleHe: string; category: string;
      /** 'definition' experiments live at /run/{slug}; generated code has its own route. */
      target?: 'definition' | 'code';
    };
    validateSlug(slug);

    // Everything interpolated below is either validated or stripped of anything that
    // could break out of a string literal.
    const safe = (s: string) => (s ?? '').replace(/['\\\n\r]/g, '').trim().slice(0, 80);
    const t = safe(title) || slug;
    const tHe = safe(titleHe) || t;
    const cat = safe(category).toUpperCase();

    const root = process.cwd();
    const done: string[] = [];
    const skipped: string[] = [];

    // ── A definition needs no source edits at all ─────────────────────────────
    //
    // A published definition is listed on the homepage by catalogue() in lib/experiments.ts,
    // which merges published rows in at request time, and middleware.ts treats everything
    // under /run/ as an experiment with no list to keep. Editing source files here used to be
    // how a card appeared; now it is only a way to break them — this route once wrote a card
    // into the middle of a function in app/page.tsx, after the list it was looking for had
    // moved, and the homepage stopped compiling.
    if (target !== 'code') {
      done.push('listed on the homepage automatically once published, and lockable from there');
      return NextResponse.json({ done, skipped });
    }

    // ── lib/experiments.ts (hand-built pages only) ───────────────────────────
    const listPath = join(root, 'lib', 'experiments.ts');
    let list = await readFile(listPath, 'utf8');

    if (list.includes(`id: '${slug}'`)) {
      skipped.push('already listed on the homepage');
    } else {
      // Anchored on the list's own declaration and its own closing line. Either missing means
      // the file has changed shape, and a guess is how a file gets corrupted: it is left alone.
      const declared = list.indexOf('export const EXPERIMENTS');
      const closing = declared === -1 ? -1 : list.indexOf('\n];', declared);
      if (closing === -1) {
        skipped.push('could not find the experiment list in lib/experiments.ts, so it was left untouched — add the card by hand');
      } else {
        const entry = `\n  { id: '${slug}', title: '${t}', titleHe: '${tHe}', icon: ${DEFAULT_ICON}, color: 'text-purple-400' },`;
        list = list.slice(0, closing) + entry + list.slice(closing);
        done.push('added to the homepage experiment list');

        // Add the slug to its category row so the card actually renders.
        const catLine = new RegExp(`(\\{ name: '${cat}',[^}]*ids: \\[)([^\\]]*)(\\])`);
        if (catLine.test(list)) {
          list = list.replace(catLine, (_m, head, ids, tail) => {
            const current = ids.trim();
            return `${head}${current ? `${current}, ` : ''}'${slug}'${tail}`;
          });
          done.push(`filed under ${cat}`);
        } else {
          skipped.push(`no category row named "${cat}" — the card will not show until it is added to CATEGORIES`);
        }
        await writeFile(listPath, list, 'utf8');
      }
    }

    // ── middleware.ts (hand-built pages only) ────────────────────────────────
    const mwPath = join(root, 'middleware.ts');
    let mw = await readFile(mwPath, 'utf8');

    if (mw.includes(`'${slug}'`)) {
      skipped.push('already in the middleware lock list');
    } else {
      const setStart = mw.indexOf('const EXPERIMENT_SLUGS');
      const setAnchor = setStart === -1 ? -1 : mw.indexOf(']);', setStart);
      const matchStart = mw.indexOf('matcher:');
      const matchAnchor = matchStart === -1 ? -1 : mw.indexOf('  ],', matchStart);
      if (setAnchor === -1 || matchAnchor === -1) {
        skipped.push('could not find the slug lists in middleware.ts, so it was left untouched — lock/unlock needs adding by hand');
      } else {
        // Insert into the matcher first: editing the earlier offset would shift the later one.
        mw = mw.slice(0, matchAnchor) + `    '/${slug}/:path*',\n` + mw.slice(matchAnchor);
        mw = mw.slice(0, setAnchor) + `  '${slug}',\n` + mw.slice(setAnchor);
        await writeFile(mwPath, mw, 'utf8');
        done.push('lock/unlock enabled');
      }
    }

    return NextResponse.json({ done, skipped });
  } catch (err) {
    if (err instanceof StagingError) {
      return NextResponse.json({ error: err.message }, { status: 400 });
    }
    return errorResponse(err);
  }
}
