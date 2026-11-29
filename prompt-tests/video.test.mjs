// Video (lib/experiment-runtime: schema "video", trials.endsWithVideo, validate, autofix,
// assets.stimulusKind). A phase showing a video with no duration ends when the video ends;
// a looping one needs a duration; sound and video files are uploaded and checked like
// images. The playing itself is covered in a browser by tests/run-video.spec.ts.
//
//   node --test prompt-tests/video.test.mjs

import { test } from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import { existsSync } from 'node:fs';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { join } from 'node:path';

registerHooks({
  resolve(specifier, context, next) {
    if (specifier.startsWith('@/')) {
      const target = join(process.cwd(), specifier.slice(2));
      const withExt = existsSync(target) ? target : `${target}.ts`;
      return next(pathToFileURL(withExt).href, context);
    }
    if (specifier.startsWith('.') && !/\.[a-z]+$/i.test(specifier)) {
      const candidate = new URL(`${specifier}.ts`, context.parentURL);
      if (existsSync(fileURLToPath(candidate))) return next(`${specifier}.ts`, context);
    }
    return next(specifier, context);
  },
});

const { endsWithVideo, showsVideo } = await import('../lib/experiment-runtime/trials.ts');
const { validate } = await import('../lib/experiment-runtime/validate.ts');
const { autofix } = await import('../lib/experiment-runtime/autofix.ts');
const { INATTENTIONAL_BLINDNESS } = await import('../lib/experiment-runtime/paradigms.ts');

const clone = o => JSON.parse(JSON.stringify(o));
const errors = def => validate(def).filter(i => i.severity === 'error').map(i => i.message);
const watch = def => def.trial.phases.find(p => p.name === 'watch');

test('a phase showing a video with no duration ends with the video', () => {
  assert.equal(endsWithVideo({ display: { kind: 'video', src: 'a.mp4' } }), true);
  assert.equal(endsWithVideo({ display: { kind: 'stack', items: [{ kind: 'text', text: 'x' }, { kind: 'video', src: 'a.mp4' }] } }), true, 'inside a stack too');
});

test('a duration, an answer, or a loop means it does not wait for the video', () => {
  assert.equal(endsWithVideo({ display: { kind: 'video', src: 'a.mp4' }, durationMs: 3000 }), false);
  assert.equal(endsWithVideo({ display: { kind: 'video', src: 'a.mp4' }, awaitsResponse: true }), false);
  assert.equal(endsWithVideo({ display: { kind: 'video', src: 'a.mp4', loop: true } }), false);
  assert.equal(endsWithVideo({ display: { kind: 'text', text: 'x' } }), false);
  assert.equal(showsVideo(null), false);
});

test('the inattentional blindness example is valid', () => {
  assert.deepEqual(errors(INATTENTIONAL_BLINDNESS), []);
});

test('a looping video with no duration is an error that says how to fix it', () => {
  const def = clone(INATTENTIONAL_BLINDNESS);
  watch(def).display.loop = true;
  assert.ok(errors(def).some(m => /looping video and has no duration/.test(m)));
  watch(def).durationMs = 5000;
  assert.deepEqual(errors(def), []);
});

test('a video needs a file, and the file must have been uploaded', () => {
  const noSrc = clone(INATTENTIONAL_BLINDNESS);
  delete watch(noSrc).display.src;
  assert.ok(errors(noSrc).some(m => /"video" display needs "src"/.test(m)));

  const notUploaded = clone(INATTENTIONAL_BLINDNESS);
  notUploaded.assets.files = ['other.mp4'];
  assert.ok(errors(notUploaded).some(m => /used but were not uploaded: passes\.mp4/.test(m)));
});

test('a sound file is checked against the uploads the same way', () => {
  const def = clone(INATTENTIONAL_BLINDNESS);
  watch(def).display = { kind: 'sound', src: 'missing.mp3' };
  watch(def).durationMs = 2000;
  assert.ok(errors(def).some(m => /not uploaded: missing\.mp3/.test(m)));
});

test('a made-up name for a video is mended to "video"', () => {
  const def = clone(INATTENTIONAL_BLINDNESS);
  watch(def).display = { kind: 'movie', src: '{clip}' };
  const { definition, fixes } = autofix(def);
  assert.equal(watch(definition).display.kind, 'video');
  assert.ok(fixes.length > 0);
  assert.deepEqual(errors(definition), []);
});

test('pictures, sounds and videos are accepted for upload, each with its own limit', async () => {
  const { stimulusKind } = await import('../lib/experiment-runtime/assets.ts');
  assert.equal(stimulusKind('face.PNG').label, 'image');
  assert.equal(stimulusKind('word.mp3').label, 'sound');
  assert.equal(stimulusKind('clip.webm').label, 'video');
  assert.equal(stimulusKind('clip.mp4').maxBytes, 50 * 1024 * 1024);
  assert.equal(stimulusKind('paper.pdf'), undefined);
  assert.equal(stimulusKind('clip.mp4').contentType('mp4'), 'video/mp4');
  assert.equal(stimulusKind('word.mp3').contentType('mp3'), 'audio/mpeg');
});
