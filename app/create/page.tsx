'use client';

// "Create New Project" — the in-app version of the paper -> experiment pipeline.
//
// One section, four nested stages: upload a paper, pick an experiment from it, edit the
// design spec, then refine.
//
// Refine deliberately shows the running experiment and a text box — not the source. A
// lecturer judges an experiment by taking it, so generating code and iterating on it are
// one stage, and the code itself is never put in front of them.

import { useCallback, useEffect, useRef, useState, FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { motion } from 'framer-motion';
import {
  Sparkles, Upload, FileText, Check, AlertTriangle, XCircle, Loader2, Home,
  Send, ArrowLeft, FlaskConical, RefreshCw,
  Play, Database, Terminal, Image as ImageIcon, History, Pencil,
} from 'lucide-react';
import { verifyPassword } from '@/lib/auth';
import { AssetManifest, ExperimentDefinition } from '@/lib/experiment-runtime/schema';
import { uploadAssets } from '@/lib/experiment-runtime/assets';
import { INLINE_PDF_BYTES, MAX_PAPER_BYTES, uploadPaper } from '@/lib/create-project/paper-upload';
import { normalizeAnalysis, normalizeSpec } from '@/lib/create-project/normalize';
import { freeSlug, slugClash } from '@/lib/create-project/slug-clash';
import { ValidationIssue, validate } from '@/lib/experiment-runtime/validate';
import { describeChanges, earlierAttempts, ownWords, repeatNote, STUCK_AFTER } from '@/lib/create-project/edit-guard';
import { putPreview } from '@/lib/experiment-runtime/preview-store';
import { SandboxSmokeTest, type SmokeResult } from '@/lib/experiment-runtime/CustomFrame';
import { PlaythroughCheck, type PlaythroughResult } from '@/lib/experiment-runtime/PlaythroughCheck';
import { SANDBOX_REPORT } from '@/lib/experiment-runtime/sandbox';
import { publishDefinition } from '@/lib/experiment-runtime/store';
import { listEditable, loadLive, type EditableExperiment } from '@/lib/experiment-runtime/registry';
import {
  AnalyzeResponse, Candidate, ChatMessage, ChatResponse, Feasibility,
  GeneratedFile, GenerateResponse, Spec, Stage, Usage, UsageEntry, estimateCost,
  blankSpec, specFromDefinition, SPEC_PLACEHOLDERS,
} from '@/lib/create-project/types';
import {
  CreateDraft, DraftState, clearDraft, describeDraft, readDraft, worthSaving, writeDraft,
} from '@/lib/create-project/draft';

/** One entry per Claude Code skill file the pipeline runs on. */
type SkillStatus = { name: string; loaded: boolean; bytes: number };

const STAGES: { key: Stage; label: string }[] = [
  { key: 'upload', label: 'Paper' },
  { key: 'select', label: 'Experiment' },
  { key: 'spec',   label: 'Spec' },
  { key: 'refine', label: 'Refine' },
];

// Vercel caps a serverless request body at 4.5MB, and base64 inflates a file by ~33%.

const FEASIBILITY: Record<Feasibility, { label: string; className: string; Icon: React.ElementType }> = {
  'recreatable':     { label: 'Recreatable',   className: 'text-emerald-400 border-emerald-400/40 bg-emerald-400/10', Icon: Check },
  'caveats':         { label: 'Needs assets',  className: 'text-amber-400 border-amber-400/40 bg-amber-400/10',       Icon: AlertTriangle },
  'not-recreatable': { label: 'Not possible',  className: 'text-gray-500 border-gray-600 bg-gray-800/60',             Icon: XCircle },
};

/** What the lecturer actually wants to look at: the task, and the dashboard behind it. */
const PREVIEW_TABS = [
  { key: 'experiment' as const, label: 'Experiment' },
  { key: 'teacher' as const,    label: 'Teacher dashboard' },
];
type PreviewTab = (typeof PREVIEW_TABS)[number]['key'];

const BTN = 'px-4 py-2 text-sm bg-gray-800 hover:bg-gray-700 text-gray-300 rounded-lg border border-gray-600 transition-colors disabled:opacity-40 disabled:cursor-not-allowed';
const BTN_PRIMARY = 'px-4 py-2 text-sm bg-purple-500 hover:bg-purple-400 text-white font-semibold rounded-lg transition-colors disabled:opacity-40 disabled:cursor-not-allowed';

/**
 * TEMPORARY: the live mock toggle. Session-only, so it switches itself off with the tab
 * rather than leaving a lecturer's browser silently producing fake experiments.
 */
const MOCK_KEY = 'ss_create_mock';

/** POSTs JSON and unwraps the route's `{ error }` shape into a thrown Error. */
async function postJson<T>(url: string, body: unknown): Promise<T> {
  // The server gates the metered endpoints on the shared password; send it on every call.
  const key = typeof sessionStorage !== 'undefined' ? sessionStorage.getItem('ss_create_key') ?? '' : '';
  const headers: Record<string, string> = { 'content-type': 'application/json', 'x-cognitives-access': key };
  if (typeof sessionStorage !== 'undefined' && sessionStorage.getItem(MOCK_KEY) === '1') {
    headers['x-cognitives-mock'] = '1';
  }
  const res = await fetch(url, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
  });
  // A platform failure (timeout, crash) arrives as plain text rather than the route's JSON,
  // so name the common ones instead of showing a bare status code.
  const data = await res.json().catch(() => ({
    error: res.status === 504
      ? 'The server ran out of time (the live site allows 5 minutes per step). Try again; if it keeps happening, the design is too large to build in one step from the website.'
      : `Request failed (${res.status}). This came from the server itself rather than the builder — try again.`,
  }));
  if (!res.ok) throw new Error((data as { error?: string }).error ?? `Request failed (${res.status})`);
  return data as T;
}

/** Whether any block of a definition has a phase drawn by a script. */
function hasCustom(def: ExperimentDefinition): boolean {
  const phasesOf = (block: unknown): unknown[] => {
    const trial = (block as { trial?: { phases?: unknown } } | null)?.trial;
    return Array.isArray(trial?.phases) ? trial.phases : [];
  };
  const blocks: unknown[] = [def];
  for (const entry of def.stages ?? []) {
    const inner = (entry as { stages?: unknown }).stages;
    if (Array.isArray(inner)) blocks.push(...inner);
    else blocks.push(entry);
  }
  return blocks.some(b => phasesOf(b).some(p => !!(p as { custom?: unknown } | null)?.custom));
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((res, rej) => {
    const reader = new FileReader();
    reader.onload = () => res(String(reader.result).split(',')[1] ?? '');
    reader.onerror = () => rej(new Error('Could not read that file.'));
    reader.readAsDataURL(file);
  });
}

/**
 * Unlocks the teacher gate for the preview iframe.
 *
 * The generated dashboard gates on the shared 'ss_teacher_authed' key, and the iframe is
 * same-origin so it reads the same sessionStorage. Anyone on this page has already
 * entered that exact password — verifyPassword checks one hash for the whole site — so
 * re-prompting inside the preview would ask for the same secret twice.
 */
function grantTeacherAccess() {
  sessionStorage.setItem('ss_teacher_authed', '1');
}

/** Rewritten files replace their old contents; genuinely new paths are appended. */
function mergeFiles(existing: GeneratedFile[], incoming: GeneratedFile[]): GeneratedFile[] {
  const merged = [...existing];
  for (const f of incoming) {
    const i = merged.findIndex(m => m.path === f.path);
    if (i === -1) merged.push(f);
    else merged[i] = f;
  }
  return merged;
}


export default function CreateProjectPage() {
  const router = useRouter();

  const [authed, setAuthed] = useState(false);
  const [pwInput, setPwInput] = useState('');
  const [pwError, setPwError] = useState(false);

  const [stage, setStage] = useState<Stage>('upload');
  const [busy, setBusy] = useState<string | null>(null);
  // The step that last ran, so "Try again" can repeat it after a failure — the work before
  // it is kept, and the lecturer does not have to find the right button again.
  const lastStep = useRef<{ label: string; fn: () => Promise<void> } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [configured, setConfigured] = useState<boolean | null>(null);
  const [canWriteFiles, setCanWriteFiles] = useState(false);
  const [canCreateTables, setCanCreateTables] = useState(false);
  const [skills, setSkills] = useState<SkillStatus[]>([]);
  // CREATE_MOCK on a local server, or the page's own toggle (TEMPORARY, for the live site).
  const [serverMock, setServerMock] = useState(false);
  const [liveMock, setLiveMock] = useState(false);
  const mock = serverMock || liveMock;

  const [pdfName, setPdfName] = useState('');
  const [pdfBase64, setPdfBase64] = useState('');
  // A paper too large to send in a request body is in storage instead; this is its address.
  const [pdfUrl, setPdfUrl] = useState('');
  const hasPaper = !!pdfBase64 || !!pdfUrl;
  /** What the analyze and spec steps are sent: the paper itself, or where it was put. */
  const paper = () => (pdfUrl ? { pdfUrl } : { pdfBase64 });
  const [analysis, setAnalysis] = useState<AnalyzeResponse | null>(null);
  const [candidate, setCandidate] = useState<Candidate | null>(null);
  const [spec, setSpec] = useState<Spec | null>(null);
  // Uploaded before generation, because the generator writes these filenames into the
  // definition. Null means "this experiment needs no images", which is the usual case.
  const [assets, setAssets] = useState<AssetManifest | null>(null);
  const [assetErrors, setAssetErrors] = useState<string[]>([]);
  const [files, setFiles] = useState<GeneratedFile[]>([]);
  const [notes, setNotes] = useState('');
  const [messages, setMessages] = useState<ChatMessage[]>([]);
  const [chatInput, setChatInput] = useState('');
  // Every version an edit replaced, newest last, so a change that went wrong is one press to
  // take back — failed attempts cannot slowly wear a working experiment down. In memory only.
  const [undoStack, setUndoStack] = useState<{ definition: ExperimentDefinition; request: string }[]>([]);
  // A request the lecturer has already tried STUCK_AFTER times: held back, with choices,
  // rather than sent a third time the same way (edit-guard.ts).
  const [stuck, setStuck] = useState<{ text: string; attempts: number } | null>(null);

  const [staged, setStaged] = useState(false);
  const [stageResult, setStageResult] = useState<string | null>(null);
  const [previewTab, setPreviewTab] = useState<PreviewTab>('experiment');
  // Bumping this remounts the iframe, which is how a refined experiment gets re-rendered
  // after the dev server has recompiled the rewritten files.
  const [previewNonce, setPreviewNonce] = useState(0);
  const [compileState, setCompileState] = useState<{ ok: boolean; message: string } | null>(null);
  const [problems, setProblems] = useState<string[]>([]);
  const [finishResult, setFinishResult] = useState<string | null>(null);
  const [definition, setDefinition] = useState<ExperimentDefinition | null>(null);
  const [, setIssues] = useState<ValidationIssue[]>([]);
  // Custom displays (sandboxed scripts) are run for a moment out of sight after every build
  // and every refine; this is what that found. 'checking' blocks publishing until it is done.
  const [sandboxCheck, setSandboxCheck] = useState<'none' | 'checking' | 'ok' | 'failed'>('none');
  const [sandboxErrors, setSandboxErrors] = useState<string[]>([]);
  // Automatic repairs spent on the current chain of changes, so a script the model cannot
  // fix does not spend money in a loop. Reset whenever the lecturer asks for something.
  const autoRepairs = useRef(0);
  const [smokeNonce, setSmokeNonce] = useState(0);
  // The playthrough check: the whole experiment taken by a robot participant after every
  // build and change. "checking" until it reports; publishing waits for it.
  const [playCheck, setPlayCheck] = useState<'none' | 'checking' | 'ok' | 'failed'>('none');
  const [playErrors, setPlayErrors] = useState<string[]>([]);
  const [playNonce, setPlayNonce] = useState(0);
  const playState = useRef<'none' | 'checking' | 'ok' | 'failed'>('none');
  const playWaiters = useRef<(() => void)[]>([]);
  // One automatic repair at a time: both checks can report in the same moment.
  const repairing = useRef(false);
  // Which round of checks is current. A check reports with the round it was started in, and
  // a report from an earlier round is about a version that has already been replaced: acting
  // on it sent a SECOND repair for a problem the first one had fixed — on a slow machine the
  // old check could still report after the new version was in.
  const checkRound = useRef(0);
  const [usage, setUsage] = useState<UsageEntry[]>([]);
  // Unfinished work found in localStorage on load. Offered, never applied automatically —
  // silently dropping someone into a stale half-finished state is its own kind of broken.
  const [restorable, setRestorable] = useState<CreateDraft | null>(null);
  // Experiments already live at /run. Editing one is the same Refine screen a new
  // experiment ends on, so an experiment is never finished — it can be changed next term.
  const [published, setPublished] = useState<EditableExperiment[]>([]);
  const [, setOpeningPublished] = useState<string | null>(null);
  const [publishedLoaded, setPublishedLoaded] = useState(false);
  // An experiment asked for by the homepage's edit pencil (/create?edit=<slug>), read once
  // when the page opens, and the one waiting for a yes when a draft would be replaced.
  const editRequest = useRef<string | null>(null);
  const [pendingEdit, setPendingEdit] = useState<EditableExperiment | null>(null);
  // The live experiment opened for editing, if this is one. A new experiment must not be
  // published over a live one: its slug comes from the model, and "stroop" would silently
  // replace the Stroop students already use. Only the experiment being edited may be.
  const [editing, setEditing] = useState<string | null>(null);

  /** Records what a stage actually cost, so the running total is measured, not guessed. */
  const meter = useCallback((stage: string, model: 'fast' | 'strong', u?: Usage) => {
    if (u) setUsage(prev => [...prev, { ...u, stage, model }]);
  }, []);

  const chatEndRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    // Both keys are required, not just the session flag: the metered endpoints are gated on
    // the server, and the password itself is what authorises them. A session that was
    // unlocked elsewhere (the homepage, or before this gate existed) has the flag but not
    // the password, and would hit 401 on every call with no way to recover — so ask again.
    if (sessionStorage.getItem('ss_home_authed') === '1' && sessionStorage.getItem('ss_create_key')) {
      setAuthed(true);
      grantTeacherAccess();
    }
  }, []);

  useEffect(() => {
    if (!authed) return;
    setLiveMock(sessionStorage.getItem(MOCK_KEY) === '1');
    fetch('/api/create/status')
      .then(r => r.json())
      .then((d: { configured: boolean; canWriteFiles: boolean; skills: SkillStatus[]; mock: boolean; canCreateTables: boolean }) => {
        setConfigured(d.configured);
        setCanWriteFiles(d.canWriteFiles);
        setCanCreateTables(d.canCreateTables);
        setSkills(d.skills ?? []);
        setServerMock(d.mock);
      })
      .catch(() => setConfigured(false));
  }, [authed]);

  useEffect(() => {
    chatEndRef.current?.scrollIntoView({ behavior: 'smooth' });
  }, [messages]);

  // ── Draft persistence ───────────────────────────────────────────────────────
  // Every stage here is a paid call, so losing the tab used to mean paying to get back to
  // where you already were. The draft is written on every change and offered on the next
  // visit.

  // What is already live, so it can be edited rather than rebuilt. Read-only and free, so
  // it is fetched as soon as the page opens rather than behind a button.
  useEffect(() => {
    if (!authed) return;
    listEditable().then(setPublished).catch(() => setPublished([]))
      .finally(() => setPublishedLoaded(true));
  }, [authed]);

  /**
   * Opens a published experiment on the Refine screen, exactly where a new one ends up.
   *
   * Nothing is generated and nothing is paid for: the definition is read back, previewed
   * from sessionStorage like any other, and refining it from here republishes it as the
   * next version. The spec is rebuilt from the definition, since the wizard carries one.
   */
  const openPublished = (summary: EditableExperiment) => run('Opening the published experiment…', async () => {
    setOpeningPublished(summary.slug);
    try {
      // The live copy: the published row where there is one, otherwise the built-in a
      // ported experiment still ships as. Both open on the same screen.
      const loaded = await loadLive(summary.slug);
      if (!loaded) throw new Error(`"${summary.slug}" could not be loaded. It may have been unpublished.`);

      setSpec(specFromDefinition(loaded));
      setEditing(loaded.slug);
      setUndoStack([]);
      setStuck(null);
      setDefinition(loaded);
      resetSandboxCheck(loaded);
      setIssues([]);
      setProblems([]);
      setFiles([]);
      setMessages([]);
      setNotes((loaded.simplifications ?? []).map(s => `${s.what} — ${s.why}`).join('\n'));
      setFinishResult(null);
      putPreview(loaded);
      setStaged(true);
      setPreviewNonce(n => n + 1);
      setCompileState({
        ok: true,
        message: loaded.revision
          ? `Live at /run/${loaded.slug}, version ${loaded.revision}. Publishing again makes version ${loaded.revision + 1}.`
          : `Live at /run/${loaded.slug}.`,
      });
      setStage('refine');
    } finally {
      setOpeningPublished(null);
    }
  });

  // The homepage's edit pencil links here with ?edit=<slug>. Read once, as the page opens.
  useEffect(() => {
    try { editRequest.current = new URLSearchParams(window.location.search).get('edit'); } catch { /* no URL */ }
  }, []);

  // Once signed in and the list of editable experiments has come, open the one asked for.
  // Never over unfinished work: a draft (possibly a paid build, or unpublished changes to
  // this very experiment) is kept unless the lecturer says to replace it.
  useEffect(() => {
    if (!authed || !publishedLoaded || !editRequest.current) return;
    const slug = editRequest.current;
    editRequest.current = null;
    // Out of the address, so reloading the page restores the draft rather than reopening the
    // live copy over the changes made since.
    try { window.history.replaceState(null, '', '/create'); } catch { /* fine */ }
    const summary = published.find(p => p.slug === slug);
    if (!summary) {
      setError(`"${slug}" cannot be edited here — it is not an experiment that runs on /run.`);
      return;
    }
    const draft = readDraft();
    if (draft && worthSaving(draft)) {
      setPendingEdit(summary);
      return;
    }
    void openPublished(summary);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, publishedLoaded]);

  useEffect(() => {
    if (!authed) return;
    setRestorable(readDraft());
  }, [authed]);

  const draftState: DraftState = {
    stage, pdfName, pdfUrl, analysis, candidate, spec, assets, definition,
    files, notes, problems, messages, usage, staged, compileState, finishResult, editing,
  };

  useEffect(() => {
    // The guard matters as much as the write: landing on an empty wizard must not overwrite
    // a real draft with nothing before it has been offered back.
    if (!authed || !worthSaving(draftState)) return;
    writeDraft(draftState);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authed, stage, pdfName, pdfUrl, analysis, candidate, spec, assets, definition,
      files, notes, problems, messages, usage, staged, compileState, finishResult, editing]);

  /**
   * Warns before leaving, but only while a stage is actually running.
   *
   * This is the one loss the draft cannot prevent: the call has been billed and its reply
   * will never reach a page that is no longer there, so there is nothing to have saved.
   * Every other moment is already covered, which is exactly why the guard is this narrow —
   * a blanket warning would fire mostly on exits that now cost nothing, and browsers force
   * a fixed "changes you made may not be saved" wording that would be untrue.
   */
  useEffect(() => {
    if (!busy) return;
    const warn = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      // Still required by some browsers to actually raise the prompt.
      e.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [busy]);

  /** Puts a saved draft back into state. Costs nothing — no stage is re-run. */
  function restoreDraft(draft: CreateDraft) {
    setStage(draft.stage);
    setPdfName(draft.pdfName);
    setPdfUrl(draft.pdfUrl ?? '');
    // Normalised again: a draft may have been saved by an older version of this page.
    setAnalysis(draft.analysis ? normalizeAnalysis(draft.analysis) : null);
    setCandidate(draft.candidate);
    setSpec(draft.spec ? normalizeSpec(draft.spec) : null);
    setAssets(draft.assets);
    setDefinition(draft.definition);
    if (draft.definition) resetSandboxCheck(draft.definition);
    setFiles(draft.files);
    setNotes(draft.notes);
    setProblems(draft.problems);
    setMessages(draft.messages);
    setUsage(draft.usage);
    setStaged(draft.staged);
    setCompileState(draft.compileState);
    setFinishResult(draft.finishResult);
    setEditing(draft.editing !== undefined ? draft.editing : draft.definition?.slug ?? null);
    setUndoStack([]);
    setStuck(null);
    // The preview iframe reads the definition out of sessionStorage, which a closed tab
    // empties. Without this the restored wizard would show a working preview pane pointing
    // at an experiment the runtime no longer knows about.
    if (draft.definition) putPreview(draft.definition);
    setPreviewNonce(n => n + 1);
    setRestorable(null);
    setError(null);
  }

  function discardDraft() {
    clearDraft();
    setRestorable(null);
  }

  const handleLogin = async (e: FormEvent) => {
    e.preventDefault();
    if (await verifyPassword(pwInput)) {
      sessionStorage.setItem('ss_home_authed', '1');
      // The metered create endpoints verify this on the server, so it must be sent with each
      // call. Kept only in sessionStorage — cleared when the tab closes.
      sessionStorage.setItem('ss_create_key', pwInput);
      grantTeacherAccess();
      setAuthed(true);
    } else {
      setPwError(true);
      setPwInput('');
    }
  };

  /** Wraps an async stage transition with the shared busy/error handling. */
  const run = useCallback(async (label: string, fn: () => Promise<void>) => {
    lastStep.current = { label, fn };
    setBusy(label);
    setError(null);
    try {
      await fn();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Something went wrong.');
    } finally {
      setBusy(null);
    }
  }, []);

  /**
   * Reads a chosen PDF into memory.
   *
   * `keepWork` is the re-attach case: the bytes are the one part of a draft that is not
   * saved, so handing the same file back after a refresh has to leave the analysis and spec
   * that were paid for exactly where they are.
   */
  async function onPickPdf(file: File, keepWork = false) {
    setError(null);
    setStageResult(null);
    if (!file.name.toLowerCase().endsWith('.pdf')) {
      setError('Please choose a PDF file.');
      return;
    }
    const mb = (file.size / 1024 / 1024).toFixed(1);
    if (file.size > MAX_PAPER_BYTES) {
      setError(`That PDF is ${mb}MB. The limit is 30MB — try a smaller or compressed copy.`);
      return;
    }
    // Small papers go in the request, as they always have. A larger one cannot (the server
    // refuses a body over 4.5MB), so it is put in the site's storage and sent by address.
    let b64 = '';
    let url = '';
    if (file.size > INLINE_PDF_BYTES) {
      setBusy('Uploading the paper…');
      const uploaded = await uploadPaper(file);
      setBusy(null);
      if ('error' in uploaded) {
        setError(`That PDF is ${mb}MB. Papers over 3.2MB are sent through the site's file storage, and the upload did not work: ${uploaded.error}

A compressed copy under 3.2MB works without it.`);
        return;
      }
      url = uploaded.url;
    } else {
      b64 = await fileToBase64(file);
    }
    setPdfName(file.name);
    setPdfBase64(b64);
    setPdfUrl(url);
    if (keepWork) return;

    // Uploading a different paper invalidates everything downstream — including any draft
    // still on disk, which belongs to the paper being replaced.
    setAnalysis(null);
    setCandidate(null);
    setSpec(null);
    setAssets(null);
    setAssetErrors([]);
    setFiles([]);
    setMessages([]);
    // Cleared so the save effect sees nothing worth saving and leaves the discard below
    // standing, instead of immediately rewriting a draft for the paper just replaced.
    setDefinition(null);
    discardDraft();
    setEditing(null);
    setUndoStack([]);
    setStuck(null);
  }

  /**
   * Uploads stimulus images and keeps the manifest.
   *
   * Straight to storage from here, not through an API route: these are the largest things
   * the pipeline moves, and a route would put Vercel's 4.5MB body cap and base64 inflation
   * in the way of a folder of faces.
   */
  async function onPickAssets(chosen: File[]) {
    if (!spec?.slug) {
      setAssetErrors(['Give the experiment a URL slug first — the files are stored under it.']);
      return;
    }

    setAssetErrors([]);
    await run(`Uploading ${chosen.length} file${chosen.length === 1 ? '' : 's'}…`, async () => {
      const result = await uploadAssets(spec.slug, chosen, assets ?? undefined);
      if (result.error) throw new Error(result.error);
      if (result.manifest) setAssets(result.manifest);
      // Partial failures are listed rather than thrown: nine good files should not be lost
      // because the tenth was a PDF someone dragged in by mistake.
      setAssetErrors(result.failed.map(f => `${f.name} — ${f.reason}`));
    });
  }

  /** Straight to the form, no paper and no API calls. */
  function writeSpecByHand() {
    setEditing(null);
    setUndoStack([]);
    setStuck(null);
    setError(null);
    setCandidate(null);
    setAnalysis(null);
    setSpec(blankSpec());
    setStage('spec');
  }

  const analyze = () => run('Reading the paper…', async () => {
    const result = await postJson<AnalyzeResponse & { usage?: Usage }>('/api/create/analyze', { ...paper(), filename: pdfName });
    meter('Analyze paper', 'fast', result.usage);
    setAnalysis(result);
    setStage('select');
  });

  const chooseCandidate = (c: Candidate) => run('Extracting the design spec…', async () => {
    setEditing(null);
    setUndoStack([]);
    setStuck(null);
    setCandidate(c);
    const result = await postJson<Spec & { usage?: Usage }>('/api/create/spec', { ...paper(), candidate: c });
    meter('Extract spec', 'fast', result.usage);
    setSpec(result);
    setStage('spec');
  });

  /**
   * Writes the files to disk so the dev server compiles them and the preview iframe can
   * load the real routes. Takes the file list as an argument because it is called
   * straight after generate/chat, before React has re-rendered with the new state.
   */
  const stageFiles = useCallback(async (toStage: GeneratedFile[], slug: string) => {
    const result = await postJson<{ written: string[]; refused: { path: string; reason: string }[] }>(
      '/api/create/stage', { files: toStage, slug },
    );
    setStaged(true);
    setPreviewNonce(n => n + 1);
    const parts = [`Staged ${result.written.length} file(s) into the project.`];
    if (result.refused.length) {
      parts.push(`Refused: ${result.refused.map(r => `${r.path} (${r.reason})`).join(', ')}`);
    }
    setStageResult(parts.join(' '));
  }, []);

  /**
   * The default path: the experiment becomes a definition, not code.
   *
   * Nothing is written to disk and nothing is built, so the preview is immediate — the
   * runtime at /run reads the definition straight out of sessionStorage, which the iframe
   * shares with this page.
   */
  const generateDefinition = () => run('Designing the experiment…', async () => {
    type Built = { definition: ExperimentDefinition; issues: ValidationIssue[]; repairs: number; usage?: Usage };
    let result: Built;
    try {
      result = await postJson<Built>('/api/create/definition', { spec, assets });
    } catch (err) {
      // A request that failed as a request — the server ran out of time, the model was busy
      // or its answer came out too long — is worth one more go by itself, asked to be
      // compact. A refusal (no key, wrong password) is not, and is shown as it is.
      const message = err instanceof Error ? err.message : '';
      if (!/ran out of time|Request failed \(5|overloaded|too long|Failed to fetch|NetworkError|timed out|did not return|could not be parsed/i.test(message)) throw err;
      setBusy('That took too long — building it again, more compactly…');
      result = await postJson<Built>('/api/create/definition', { spec, assets, compact: true });
    }
    meter('Generate definition', 'strong', result.usage);

    // Problems the build could not fix in its own time are repaired here, each round in a
    // fresh request with a fresh clock, before the lecturer sees anything.
    let current = result.definition;
    let issuesNow = result.issues;
    let errorsLeft = issuesNow.filter(i => i.severity === 'error').map(i => i.message);
    for (let round = 0; round < 2 && errorsLeft.length > 0; round++) {
      setBusy(`Finishing the build — fixing ${errorsLeft.length} remaining problem${errorsLeft.length > 1 ? 's' : ''}…`);
      try {
        const fix = await postJson<{ definition: ExperimentDefinition; issues: ValidationIssue[]; usage?: Usage; kept?: boolean }>(
          '/api/create/refine', {
            definition: current,
            messages: [{
              role: 'user',
              content: '[Automatic check] The definition does not run yet. Fix exactly these problems and change nothing else:\n'
                + errorsLeft.map(e => `- ${e}`).join('\n'),
            }],
          });
        meter('Auto-repair', 'strong', fix.usage);
        if (fix.kept) break;
        current = fix.definition;
        issuesNow = fix.issues;
        errorsLeft = issuesNow.filter(i => i.severity === 'error').map(i => i.message);
      } catch {
        break; // what there is so far is still shown, with its problems named
      }
    }

    setDefinition(current);
    // A new build: the edits of whatever was here before no longer apply to it.
    setUndoStack([]);
    setStuck(null);
    resetSandboxCheck(current);
    setIssues(issuesNow);
    putPreview(current);
    setStaged(true);
    setPreviewNonce(n => n + 1);
    setNotes((current.simplifications ?? [])
      .map(s => `${s.what} — ${s.why}`).join('\n'));
    setProblems(errorsLeft);
    setCompileState(errorsLeft.length
      ? { ok: false, message: 'Almost there — a few things still need fixing (listed above). Press "Fix it automatically" or describe the change in the box below.' }
      : { ok: true, message: result.repairs || current !== result.definition
          ? 'Valid, after automatic corrections.'
          : 'Valid and ready to run.' });
    setStage('refine');
  });

  /** Sends the remaining problems back once more, on the lecturer's press. */
  const repairProblems = () => refineDefinition([...messages, {
    role: 'user',
    content: '[Automatic check] The definition does not run yet. Fix exactly these problems and change nothing else:\n'
      + problems.map(e => `- ${e}`).join('\n'),
  }]);

  const generateCode = () => run('Writing the experiment… this takes a few minutes', async () => {
    const result = await postJson<GenerateResponse & { usage?: Usage; problems?: string[] }>(
      '/api/create/generate', { spec },
    );
    meter('Generate code', 'strong', result.usage);
    setFiles(result.files);
    setNotes(result.notes ?? '');
    setProblems(result.problems ?? []);
    setFinishResult(null);
    setStage('refine');
    // Stage immediately: the point of generating is to look at the running experiment,
    // and making that a second manual click just adds a step before anyone can judge it.
    if (canWriteFiles) {
      await stageFiles(result.files, spec!.slug);
      await verifyAndRepair(result.files, spec!.slug);
    }
    // The database is deliberately NOT touched here — see the Finish step. Creating the
    // table now would freeze it to the first draft, and CREATE TABLE IF NOT EXISTS cannot
    // amend it afterwards.
  });

  /**
   * Type-checks the staged experiment and, if it does not compile, asks Claude to fix it.
   *
   * The skill's Step 8 says to run tsc before calling the job done. In an interactive
   * Claude Code session a human agent does that; nothing did here, so broken code reached
   * the preview as a Next.js error overlay — useless to a lecturer. Capped at two attempts
   * so a stubborn error cannot spend money in a loop.
   */
  const verifyAndRepair = useCallback(async (current: GeneratedFile[], slug: string) => {
    let working = current;

    for (let attempt = 0; attempt <= 2; attempt++) {
      const check = await postJson<{ ok: boolean; errors: string[] }>('/api/create/verify', { slug });
      if (check.ok) {
        setCompileState({ ok: true, message: attempt === 0
          ? 'Compiles cleanly.'
          : `Compiles cleanly after ${attempt} automatic fix${attempt > 1 ? 'es' : ''}.` });
        return;
      }
      if (attempt === 2) {
        setCompileState({ ok: false, message: `Still not compiling after 2 repair attempts:\n${check.errors.slice(0, 6).join('\n')}` });
        return;
      }

      setBusy(`Fixing ${check.errors.length} compile error${check.errors.length > 1 ? 's' : ''}…`);
      const fix = await postJson<ChatResponse & { usage?: Usage }>('/api/create/chat', {
        spec, files: working, repair: true,
        messages: [{ role: 'user', content: `The project does not compile. Compiler output:\n\n${check.errors.join('\n')}` }],
      });
      meter('Auto-repair', 'strong', fix.usage);
      if (fix.files.length === 0) {
        setCompileState({ ok: false, message: `Could not repair automatically:\n${check.errors.slice(0, 6).join('\n')}` });
        return;
      }

      working = mergeFiles(working, fix.files);
      setFiles(working);
      await stageFiles(fix.files, slug);
    }
  }, [spec, meter, stageFiles]);

  /**
   * The last step: bring the database in line with the final schema, then put the
   * experiment on the homepage.
   *
   * Both belong at the end rather than at generation. The table has to match the schema
   * as refined, not as first drafted — and an experiment that gets discarded should never
   * have left a table or a homepage entry behind.
   */
  /**
   * Moves the experiment to another address before it is published — for a new experiment
   * whose slug is already taken by a live one. Nothing is rebuilt: the definition is the
   * same with a new slug, previewed and checked again under it.
   */
  const moveTo = (slug: string) => {
    setSpec(s => s && ({ ...s, slug }));
    if (!definition) return;
    const next = { ...definition, slug };
    setDefinition(next);
    putPreview(next);
    resetSandboxCheck(next);
    setPreviewNonce(n => n + 1);
    setFinishResult(`Moved to /run/${slug}. Press Finish & publish to publish it there.`);
  };

  const finish = () => run('Publishing…', async () => {
    const lines: string[] = [];

    // A definition needs no schema of its own: every one writes to the single shared
    // results table. Publishing it means saving the definition itself, so it outlives the
    // browser session that generated it.
    if (definition) {
      // A mock definition is the bouba-kiki fixture under a demo slug. Publishing writes to
      // the real database, where students would find it — so mock mode stops here.
      if (mock) {
        setFinishResult('Mock mode — nothing was published. Switch mock mode off and build for real to publish.');
        return;
      }
      // Never over a live experiment this is not an edit of: students would silently get a
      // different experiment at the address they already use.
      const clash = slugClash(definition.slug, published, editing);
      if (clash) {
        setFinishResult(`Not published — /run/${definition.slug} is already a live experiment ("${clash.title}"). Publishing there would replace it for students. Use the button below to publish this one under a free address instead.`);
        return;
      }
      // Students must never get a version whose custom display is known to fail, or one
      // whose check has not finished yet.
      if (sandboxCheck === 'checking') {
        setFinishResult('Not published yet — the custom display is still being checked. Try again in a few seconds.');
        return;
      }
      if (sandboxErrors.length > 0) {
        setFinishResult(`Not published — a custom display is failing:\n${sandboxErrors.join('\n')}\nUse "Fix it automatically" above, or describe the problem in the box below.`);
        return;
      }
      // The experiment is taken from start to finish before students can get it. Still
      // running: wait for it rather than refuse — it takes seconds.
      if (playState.current === 'checking') {
        setBusy('Finishing the automatic run-through…');
        await new Promise<void>(resolve => {
          playWaiters.current.push(resolve);
          setTimeout(resolve, 180_000);
        });
        setBusy('Publishing…');
      }
      if (playState.current === 'failed') {
        setFinishResult('Not published — taking the experiment automatically found problems. See "Automatic run-through" above: '
          + 'use "Fix it automatically", or describe the problem in the box below.');
        return;
      }
      // Validated server-side first, then written from here — the browser holds the
      // Supabase client, and a definition that fails validation must never be saved.
      const check = await postJson<{ ok: boolean; error?: string }>(
        '/api/create/publish', { definition },
      );
      if (!check.ok) {
        setFinishResult(`Not published — ${check.error}`);
        return;
      }

      const saved = await publishDefinition(definition);
      lines.push(saved.ok
        ? `Published${saved.revision ? ` as version ${saved.revision}` : ''}. "${definition.title}" now runs at /run/${definition.slug}, and its dashboard at /run/${definition.slug}/teacher.`
        : `Not published — ${saved.error}`);
      if (!saved.ok) { setFinishResult(lines.join('\n')); return; }

      if (canWriteFiles) {
        const reg = await postJson<{ done: string[]; skipped: string[] }>('/api/create/register', {
          slug: spec!.slug, title: spec!.title, titleHe: spec!.titleHe,
          category: spec!.category, target: 'definition',
        });
        if (reg.done.length) lines.push(`Homepage: ${reg.done.join(', ')}.`);
        if (reg.skipped.length) lines.push(`Skipped: ${reg.skipped.join('; ')}.`);
      }

      setFinishResult(lines.join('\n'));
      return;
    }

    const schemaFile = files.find(f => f.path.endsWith('.sql'));

    if (!schemaFile) {
      lines.push('No SQL schema file was generated, so no table was created.');
    } else if (!canCreateTables && !mock) {
      lines.push('No SUPABASE_ACCESS_TOKEN set — the table was not created, so the experiment cannot save data yet.');
    } else {
      const r = await postJson<{ table: string; action: string; missing: string[]; extra: string[]; simulated: boolean }>(
        '/api/create/schema', { sql: schemaFile.contents, slug: spec!.slug },
      );
      const prefix = r.simulated ? 'Mock mode, not executed — ' : '';
      if (r.action === 'create') lines.push(`${prefix}Created ${r.table}.`);
      else if (r.action === 'add-columns') lines.push(`${prefix}Added ${r.missing.length} column(s) to ${r.table}: ${r.missing.join(', ')}.`);
      else lines.push(`${prefix}${r.table} already matches the schema.`);
      // Drift is reported, never "fixed" — dropping a column destroys collected data.
      if (r.extra.length) {
        lines.push(`Note: ${r.table} still has column(s) the experiment no longer uses: ${r.extra.join(', ')}. Left alone deliberately — removing them would delete data.`);
      }
    }

    if (canWriteFiles) {
      const reg = await postJson<{ done: string[]; skipped: string[] }>('/api/create/register', {
        slug: spec!.slug, title: spec!.title, titleHe: spec!.titleHe, category: spec!.category,
      });
      if (reg.done.length) lines.push(`Homepage: ${reg.done.join(', ')}.`);
      if (reg.skipped.length) lines.push(`Skipped: ${reg.skipped.join('; ')}.`);
    } else {
      lines.push('Homepage registration only works locally; on a deployed site, commit the downloaded files instead.');
    }

    setFinishResult(lines.join('\n'));
  });

  /**
   * Every experiment is built as a definition. A design the display kinds cannot show gets a
   * custom display (a sandboxed script) for that part, so nothing needs generated pages.
   *
   * The old code path survives only locally, for a spec that still asks for it: on the live
   * site it ran past the server's 5-minute limit and could not stage its files anyway.
   */
  const generate = () => {
    autoRepairs.current = 0;
    return spec?.buildTarget === 'code' && canWriteFiles ? generateCode() : generateDefinition();
  };

  const refineDefinition = (next: ChatMessage[]) => run('Applying the change…', async () => {
    const before = definition;
    const result = await postJson<{
      definition: ExperimentDefinition; issues: ValidationIssue[]; reply: string; usage?: Usage; kept?: boolean;
    }>('/api/create/refine', { definition, messages: next });

    meter('Refine', 'strong', result.usage);
    // What ACTUALLY changed, read off the two versions — shown beside the reply, and given to
    // the model on the next turn, so "done" when nothing was done is seen at once.
    const changes = result.kept || !before ? [] : describeChanges(before, result.definition);
    setMessages([...next, { role: 'assistant', content: result.reply, changes, kept: result.kept === true }]);
    if (before && changes.length > 0) {
      const asked = ownWords(next[next.length - 1]?.content ?? '');
      setUndoStack(stack => [...stack, { definition: before, request: asked }].slice(-20));
    }
    setDefinition(result.definition);
    setIssues(result.issues);
    putPreview(result.definition);
    setPreviewNonce(n => n + 1);
    const left = result.issues.filter(i => i.severity === 'error').map(i => i.message);
    setProblems(left);
    if (left.length === 0) setCompileState({ ok: true, message: 'Valid and ready to run.' });
    resetSandboxCheck(result.definition);
  });

  /** A new version of the experiment: whatever was found about the last one no longer holds. */
  function resetSandboxCheck(next: ExperimentDefinition) {
    checkRound.current += 1;
    const round = checkRound.current;
    setSandboxErrors([]);
    setSmokeNonce(round);
    setSandboxCheck(hasCustom(next) ? 'checking' : 'none');
    // Every new version is taken from start to finish again.
    repairing.current = false;
    setPlayErrors([]);
    setPlayNonce(round);
    setPlayCheck('checking');
    playState.current = 'checking';
  }

  /** Sends what the automatic run found back to the model, without the lecturer typing it. */
  const repairPlaythrough = (errors: string[]) => {
    repairing.current = true;
    autoRepairs.current += 1;
    refineDefinition([...messages, {
      role: 'user',
      content: '[Automatic check] Taking the experiment automatically, as a participant would, found these problems:\n'
        + errors.map(e => `- ${e}`).join('\n') + '\n'
        + 'Fix the cause each one names so every block runs from start to finish and every question can be answered. Change nothing else.',
    }]);
  };

  const onPlayResult = (result: PlaythroughResult, round: number) => {
    if (round !== checkRound.current) return; // about a version already replaced
    const state = result.ok ? 'ok' : 'failed';
    setPlayCheck(state);
    playState.current = state;
    setPlayErrors(result.problems);
    for (const wake of playWaiters.current.splice(0)) wake();
    // Twice at most, and never for a run that only failed to report back — that says too
    // little for a repair to act on, and would spend money guessing.
    if (!result.ok && !result.timedOut && autoRepairs.current < 2 && !busy && !repairing.current) {
      repairPlaythrough(result.problems);
    }
  };

  /** Sends the failure back to the model as a change request, without the lecturer typing it. */
  const repairSandbox = (errors: string[]) => {
    repairing.current = true;
    autoRepairs.current += 1;
    refineDefinition([...messages, {
      role: 'user',
      content: `[Automatic check] A custom display failed when it was run:\n${errors.map(e => `- ${e}`).join('\n')}\n`
        + 'Fix the script so it runs without errors on every trial, practice included, and visibly draws its '
        + 'stimulus straight away. Read each message for the cause (a value that is not there, a canvas of the '
        + 'wrong size, a colour the same as the background). Change nothing else.',
    }]);
  };

  const onSmokeResult = (result: SmokeResult, round: number) => {
    if (round !== checkRound.current) return; // about a version already replaced
    if (result.ok) { setSandboxCheck('ok'); return; }
    setSandboxCheck('failed');
    setSandboxErrors(result.errors);
    // Twice at most: a script the model fixes at all, it fixes on the first or second go.
    if (autoRepairs.current < 2 && !busy && !repairing.current) repairSandbox(result.errors);
  };

  // Failures found while the lecturer clicks through the preview — a trial the smoke test
  // did not sample. The runner inside the preview frame posts them here.
  useEffect(() => {
    const listen = (event: MessageEvent) => {
      if (event.origin !== window.location.origin) return;
      const data = event.data as { type?: string; problem?: string; phase?: string; practice?: boolean; message?: string } | null;
      if (!data || data.type !== SANDBOX_REPORT) return;
      const where = `phase "${data.phase}"${data.practice ? ' (practice)' : ''}`;
      const line = data.problem === 'blank'
        ? `The custom display in ${where} showed NOTHING on screen in the preview. ${String(data.message).slice(0, 500)}`
        : data.problem === 'crash'
          ? `In the preview, ${String(data.phase)}: ${String(data.message).slice(0, 500)}`
          : `The custom display in ${where} failed in the preview: ${String(data.message).slice(0, 500)}`;
      setSandboxErrors(prev => (prev.includes(line) ? prev : [...prev, line]));
      setSandboxCheck('failed');
    };
    window.addEventListener('message', listen);
    return () => window.removeEventListener('message', listen);
  }, []);

  const sendChat = (opts: { force?: boolean; text?: string; extra?: string } = {}) => {
    const text = (opts.text ?? chatInput).trim();
    if (!text) return;
    // The same request a third time is not sent the same way: two attempts that missed say
    // a third will too, and each costs a model call. The lecturer chooses what to do instead.
    const attempts = definition ? earlierAttempts(messages, text) : [];
    if (attempts.length >= STUCK_AFTER && !opts.force) {
      setStuck({ text, attempts: attempts.length });
      return;
    }
    setStuck(null);
    // What the preview itself saw goes with the request. "I can't see the dots" names the
    // symptom; the frame's own report names the cause. Without it the model can only guess.
    const recorded = [...sandboxErrors, ...playErrors];
    const seen = definition && recorded.length
      ? `\n\n[Automatic note: what the preview recorded while this was being tried:\n${recorded.map(e => `- ${e}`).join('\n')}\nFix the cause these name.]`
      : '';
    // Asked before: the model is told what its earlier attempts really changed, and to try
    // something different — otherwise the same request gets the same mistake.
    const again = repeatNote(attempts);
    const next: ChatMessage[] = [...messages, { role: 'user', content: text + seen + again + (opts.extra ?? '') }];
    setMessages(next);
    setChatInput('');
    autoRepairs.current = 0;
    if (definition) { refineDefinition(next); return; }
    run('Claude is working…', async () => {
      const result = await postJson<ChatResponse & { usage?: Usage; problems?: string[] }>(
        '/api/create/chat', { spec, files, messages: next },
      );
      meter('Refine', 'strong', result.usage);
      setMessages([...next, { role: 'assistant', content: result.reply }]);
      setProblems(result.problems ?? []);
      if (result.files.length > 0) {
        const merged = mergeFiles(files, result.files);
        setFiles(merged);
        if (canWriteFiles) {
          await stageFiles(result.files, spec!.slug);
          await verifyAndRepair(merged, spec!.slug);
        }
        // A refine can change what the experiment stores, so the table may no longer
        // match. Finish is how that gets reconciled — say so rather than leaving it
        // to be discovered when data goes missing.
        if (finishResult) {
          setFinishResult(`${finishResult}\n\nThe experiment changed since this ran. Press Finish again to bring the database back in line.`);
        }
      }
    });
  };


  /** Puts back the version the last edit replaced. Free: nothing is sent anywhere. */
  const undoLastChange = () => {
    const last = undoStack[undoStack.length - 1];
    if (!last || !definition || busy) return;
    // Only ever this experiment's own earlier version: after a move to another address, or
    // anything else that changed which experiment this is, the history no longer applies.
    if (last.definition.slug !== definition.slug) { setUndoStack([]); return; }
    const changes = describeChanges(definition, last.definition);
    setUndoStack(stack => stack.slice(0, -1));
    setDefinition(last.definition);
    putPreview(last.definition);
    setPreviewNonce(n => n + 1);
    const issuesNow = validate(last.definition);
    setIssues(issuesNow);
    const left = issuesNow.filter(i => i.severity === 'error').map(i => i.message);
    setProblems(left);
    if (left.length === 0) setCompileState({ ok: true, message: 'Valid and ready to run.' });
    resetSandboxCheck(last.definition);
    setStuck(null);
    setMessages(m => [...m, {
      role: 'assistant',
      content: `Undone — back to the version before "${last.request.slice(0, 120)}".`,
      changes,
    }]);
  };

  const stagePreview = () => run('Staging files…', () => stageFiles(files, spec!.slug));

  /**
   * A hand edit to what participants read on the landing page.
   *
   * No API call: the definition is edited in place, so it is free, and it flows through
   * everything that already reads `definition` — the preview store, the saved draft, a
   * later refine and Finish — with nothing else to keep in sync.
   */
  function updateInstructions(lang: 'en' | 'he', text: string) {
    if (!definition) return;
    const next = { ...definition, instructions: { ...definition.instructions, [lang]: text } };
    setDefinition(next);
    putPreview(next);
  }

  /**
   * A hand edit to the experiment's name, the same free path as updateInstructions.
   *
   * The spec holds a second copy — homepage registration reads it — so both change
   * together. Otherwise the run page would say one name and the homepage card another.
   */
  function updateTitle(lang: 'en' | 'he', text: string) {
    if (!definition) return;
    const key = lang === 'en' ? 'title' : 'titleHe';
    const next = { ...definition, [key]: text };
    setDefinition(next);
    putPreview(next);
    setSpec(s => s && ({ ...s, [key]: text }));
  }

  function updateSpecField(key: string, value: string) {
    setSpec(s => s && ({ ...s, fields: s.fields.map(f => f.key === key ? { ...f, value } : f) }));
  }

  // ── Password gate ─────────────────────────────────────────────────────────────
  if (!authed) {
    return (
      <main className="min-h-screen bg-[#0f172a] flex items-center justify-center px-6">
        <motion.div initial={{ opacity: 0, y: 20 }} animate={{ opacity: 1, y: 0 }}
          className="bg-gray-900 border border-gray-700 rounded-2xl p-10 w-full max-w-sm flex flex-col items-center gap-6">
          <FlaskConical className="w-10 h-10 text-purple-400" />
          <div className="text-center">
            <h1 className="text-2xl font-bold">Create New Project</h1>
            <p className="text-gray-400 text-sm mt-1">Teacher access required</p>
          </div>
          <form onSubmit={handleLogin} className="w-full flex flex-col gap-3">
            <input type="password" value={pwInput} autoFocus placeholder="Password"
              onChange={e => { setPwInput(e.target.value); setPwError(false); }}
              className={`w-full px-4 py-3 rounded-lg border bg-gray-800 text-white outline-none transition-colors
                ${pwError ? 'border-red-500' : 'border-gray-600 focus:border-purple-400'}`} />
            {pwError && <p className="text-red-400 text-sm text-center">Incorrect password</p>}
            <button type="submit" className="w-full py-3 bg-purple-500 hover:bg-purple-400 text-white font-bold rounded-lg transition-colors">
              Enter
            </button>
          </form>
        </motion.div>
      </main>
    );
  }

  const stageIndex = STAGES.findIndex(s => s.key === stage);
  // A hand-written spec starts empty, so the three fields nothing downstream can do
  // without are checked before Generate is offered.
  const specReady = !!spec
    && /^[a-zA-Z][a-zA-Z0-9-]*$/.test(spec.slug)
    && spec.title.trim().length > 0
    && (spec.fields.find(f => f.key === 'design')?.value.trim().length ?? 0) > 0;
  // Definitions run at /run/{slug}; generated code lives at its own route.
  const previewBase = spec ? (spec.buildTarget === 'code' ? `/${spec.slug}` : `/run/${spec.slug}`) : '';
  const previewUrl = previewTab === 'teacher' ? `${previewBase}/teacher` : previewBase;

  return (
    <main className="min-h-screen bg-[#0f172a] px-6 py-8">
      <div className="max-w-5xl mx-auto">

        {/* Header — site standard: compact left title, buttons right */}
        <div className="flex items-start gap-3 flex-wrap mb-6">
          <Sparkles className="w-7 h-7 text-purple-400 flex-shrink-0 mt-0.5" />
          <div>
            <h1 className="text-2xl font-bold text-gray-100">Create New Project</h1>
            <p className="text-sm text-purple-400 mt-0.5">
              Academic paper → runnable experiment
              {pdfName && <span className="text-gray-500"> · {pdfName}</span>}
              {mock && (
                <span className="ml-2 text-xs px-2 py-0.5 rounded-full border border-amber-400 bg-amber-500/20 text-amber-400">
                  mock mode
                </span>
              )}
            </p>
          </div>
          <div className="flex gap-3 flex-wrap ml-auto">
            <button onClick={() => router.push('/')} className={BTN}>
              <Home className="w-4 h-4 inline mr-1.5 -mt-0.5" />Home
            </button>
          </div>
        </div>

        {/* Stage stepper */}
        <div className="flex items-center gap-2 flex-wrap mb-8">
          {STAGES.map((s, i) => (
            <div key={s.key} className="flex items-center gap-2">
              <div className={`flex items-center gap-2 px-3 py-1.5 rounded-full border text-xs transition-colors
                ${i === stageIndex ? 'border-purple-400 text-purple-300 bg-purple-500/10'
                  : i < stageIndex ? 'border-gray-700 text-gray-400' : 'border-gray-800 text-gray-600'}`}>
                <span className={`w-5 h-5 rounded-full grid place-items-center text-[10px] font-bold
                  ${i < stageIndex ? 'bg-purple-500 text-white' : i === stageIndex ? 'bg-purple-500/30 text-purple-200' : 'bg-gray-800 text-gray-600'}`}>
                  {i < stageIndex ? <Check className="w-3 h-3" /> : i + 1}
                </span>
                {s.label}
              </div>
              {i < STAGES.length - 1 && <div className="w-4 h-px bg-gray-800" />}
            </div>
          ))}
        </div>

        {usage.length > 0 && (
          <div className="mb-6 p-4 rounded-2xl border border-gray-700 bg-gray-900 text-sm">
            <div className="flex items-baseline gap-3 flex-wrap mb-3">
              <span className="font-semibold text-gray-200">Spend so far</span>
              <span className="text-purple-400 font-mono">
                ${usage.reduce((sum, u) => sum + estimateCost(u), 0).toFixed(2)}
              </span>
              <span className="text-xs text-gray-600">
                estimated from real token counts at list prices — check the console for what you were actually billed
              </span>
            </div>
            <table className="w-full text-xs text-gray-400">
              <thead className="text-gray-600">
                <tr className="text-left">
                  <th className="font-normal pb-1">Stage</th>
                  <th className="font-normal pb-1 text-right">In</th>
                  <th className="font-normal pb-1 text-right">Cached</th>
                  <th className="font-normal pb-1 text-right">Out</th>
                  <th className="font-normal pb-1 text-right">Cost</th>
                </tr>
              </thead>
              <tbody className="font-mono">
                {usage.map((u, i) => (
                  <tr key={i} className="border-t border-gray-800">
                    <td className="py-1 font-sans">{u.stage}</td>
                    <td className="py-1 text-right">{(u.input + u.cacheWrite).toLocaleString()}</td>
                    <td className="py-1 text-right text-emerald-400">
                      {u.cacheRead > 0 ? u.cacheRead.toLocaleString() : '—'}
                    </td>
                    <td className="py-1 text-right">{u.output.toLocaleString()}</td>
                    <td className="py-1 text-right">${estimateCost(u).toFixed(3)}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}

        {mock && (
          <div className="mb-6 p-4 rounded-2xl border border-amber-400/40 bg-amber-400/10 text-amber-300 text-sm">
            <strong className="block mb-1">Mock mode — no API calls, no cost.</strong>
            Every stage returns canned fixtures, so the wizard can be clicked through end to end for free.
            Nothing here reflects what Claude would actually produce, and nothing can be published.{' '}
            {serverMock
              ? <>Remove <code className="text-amber-200">CREATE_MOCK=1</code> from <code className="text-amber-200">.env.local</code> and restart to run it for real.</>
              : <>Refresh to get back to the upload screen, then switch the Mock mode button off to run it for real.</>}
          </div>
        )}

        {configured === false && !mock && (
          <div className="mb-6 p-4 rounded-2xl border border-amber-400/40 bg-amber-400/10 text-amber-300 text-sm">
            <strong className="block mb-1">No Anthropic API key on the server.</strong>
            Add <code className="text-amber-200">ANTHROPIC_API_KEY=sk-ant-…</code> to <code className="text-amber-200">.env.local</code> and
            restart <code className="text-amber-200">npm run dev</code> (or add it to the Vercel project environment variables). The rest of the site is unaffected.
          </div>
        )}

        {skills.some(s => !s.loaded) && (
          <div className="mb-6 p-4 rounded-2xl border border-red-500/40 bg-red-500/10 text-red-300 text-sm">
            <strong className="block mb-1">A skill file could not be read.</strong>
            {skills.filter(s => !s.loaded).map(s => (
              <div key={s.name}><code className="text-red-200">.claude/skills/{s.name}/SKILL.md</code></div>
            ))}
            <p className="mt-1">
              These files are the instructions this pipeline runs on, so the stages that need them will fail.
            </p>
          </div>
        )}

        {/* Amber, not red, and never a dead end: what was done before is kept, and the step
            that failed can be repeated with one press. */}
        {error && (
          <div data-testid="step-error" className="mb-6 p-4 rounded-2xl border border-amber-400/40 bg-amber-500/10 text-amber-200 text-sm whitespace-pre-wrap">
            <p className="font-semibold text-amber-300 mb-1">That step did not finish.</p>
            {error}
            {lastStep.current && !busy && (
              <div className="mt-3">
                <button onClick={() => { const step = lastStep.current; if (step) void run(step.label, step.fn); }}
                  className="px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-gray-900 font-semibold">
                  Try again
                </button>
                <span className="ml-3 text-xs text-amber-200/70">Nothing done so far is lost.</span>
              </div>
            )}
          </div>
        )}

        {busy && (
          <div className="mb-6 p-4 rounded-2xl border border-purple-400/40 bg-purple-500/10 text-purple-200 text-sm flex items-center gap-3">
            <Loader2 className="w-4 h-4 animate-spin" />{busy}
          </div>
        )}

        {/* Unfinished work from a previous visit. Shown only while nothing is in progress,
            so it can never appear over work that would be lost by taking it. */}
        {/* Asked to edit a live experiment while unfinished work is saved: say what would be
            replaced, and let the lecturer choose. Nothing happens until they do. */}
        {pendingEdit && (
          <section className="bg-gray-900 border border-amber-400/40 rounded-2xl p-6" data-testid="edit-over-draft">
            <div className="flex items-start gap-3">
              <Pencil className="w-5 h-5 text-amber-400 flex-shrink-0 mt-1" />
              <div className="flex-1 min-w-0">
                <h2 className="font-semibold text-gray-100 text-lg">Edit &ldquo;{pendingEdit.title}&rdquo;</h2>
                <p className="text-sm text-gray-300 mt-2">
                  You also have unfinished work saved on this computer
                  {restorable ? <> — <span className="text-gray-100">{describeDraft(restorable)}</span></> : null}.
                </p>
                <p className="text-sm text-gray-400 mt-1">
                  Opening {pendingEdit.title} for editing replaces that unfinished work. Neither choice costs anything.
                </p>
                <div className="flex gap-3 flex-wrap mt-5">
                  <button onClick={() => { const exp = pendingEdit; setPendingEdit(null); void openPublished(exp); }}
                    disabled={!!busy} className={BTN_PRIMARY}>
                    Open {pendingEdit.title}
                  </button>
                  <button onClick={() => { setPendingEdit(null); if (restorable) restoreDraft(restorable); }} className={BTN}>
                    Keep my unfinished work
                  </button>
                </div>
              </div>
            </div>
          </section>
        )}

        {restorable && !pendingEdit && !worthSaving(draftState) && (
          <div className="mb-6 p-4 rounded-2xl border border-emerald-400/40 bg-emerald-400/10">
            <div className="flex items-start gap-3 flex-wrap">
              <History className="w-5 h-5 text-emerald-400 flex-shrink-0 mt-0.5" />
              <div className="flex-1 min-w-64">
                <p className="text-sm font-semibold text-emerald-300">Unfinished experiment found</p>
                <p className="text-sm text-gray-300 mt-0.5">{describeDraft(restorable)}</p>
                <p className="text-xs text-gray-500 mt-1">
                  Restoring costs nothing — no stage is run again.
                </p>
              </div>
              <div className="flex gap-3 flex-wrap ml-auto">
                <button onClick={discardDraft} className={BTN}>Discard</button>
                <button onClick={() => restoreDraft(restorable)} className={BTN_PRIMARY}>
                  Restore
                </button>
              </div>
            </div>
          </div>
        )}

        {/* ── Stage 1: upload ─────────────────────────────────────────────────── */}
        {/* Not behind the edit question: it read as the start of the pipeline, and the
            question above it was missed. */}
        {stage === 'upload' && !pendingEdit && (
          <section className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
            <h2 className="font-semibold text-gray-200 mb-1">Upload a paper</h2>
            <p className="text-sm text-gray-400 mb-5">
              A psychology or cognition PDF. Claude reads it, lists the experiments in it, and marks which ones
              can actually run in a browser for a general student population.
            </p>

            <label className="block border-2 border-dashed border-gray-700 hover:border-purple-400/60 rounded-2xl p-10 text-center cursor-pointer transition-colors">
              <input type="file" accept="application/pdf,.pdf" className="hidden"
                onChange={e => { const f = e.target.files?.[0]; if (f) void onPickPdf(f); }} />
              {pdfName ? (
                <div className="flex flex-col items-center gap-2 text-gray-300">
                  <FileText className="w-8 h-8 text-purple-400" />
                  <span className="text-sm font-medium">{pdfName}</span>
                  <span className="text-xs text-gray-500">Click to choose a different file</span>
                </div>
              ) : (
                <div className="flex flex-col items-center gap-2 text-gray-400">
                  <Upload className="w-8 h-8 text-gray-600" />
                  <span className="text-sm">Choose a PDF</span>
                  <span className="text-xs text-gray-600">Up to 3.2MB</span>
                </div>
              )}
            </label>

            <div className="flex items-center gap-3 flex-wrap mt-5">
              {/* No paper needed when the lecturer already knows the design. Free, and
                  skips straight to the same form the paper stages would have filled in. */}
              <button onClick={writeSpecByHand} disabled={!!busy} className={BTN}>
                No paper — describe it myself
              </button>
              {/* TEMPORARY: free click-through on the live site. Only on this screen, so it
                  is chosen before a build rather than flipped halfway through a real one. */}
              {!serverMock && (
                <button aria-pressed={liveMock} disabled={!!busy}
                  onClick={() => {
                    const next = !liveMock;
                    try {
                      if (next) sessionStorage.setItem(MOCK_KEY, '1');
                      else sessionStorage.removeItem(MOCK_KEY);
                    } catch { /* storage blocked: the toggle simply does nothing */ }
                    setLiveMock(next);
                  }}
                  className={liveMock
                    ? 'px-4 py-2 text-sm rounded-lg border border-amber-400 bg-amber-500/20 text-amber-300 transition-colors disabled:opacity-40'
                    : BTN}>
                  Mock mode: {liveMock ? 'on' : 'off'}
                </button>
              )}
              <button onClick={analyze} disabled={!hasPaper || !!busy || (configured === false && !mock)} className={`${BTN_PRIMARY} ml-auto`}>
                Find experiments
              </button>
            </div>

            {/* Editing something already live is opened from its card on the homepage (the
                pencil beside the dashboard and QR icons), which links to /create?edit=<slug>. */}

            {/* The same pipeline, run from a terminal on the Claude subscription instead
                of the metered API. Surfaced here because this page is where someone
                learns what a paper costs, and it is the obvious moment to be told there
                is a free way to do it. */}
            <div className="mt-6 pt-5 border-t border-gray-800 flex items-start gap-3">
              <Terminal className="w-4 h-4 text-gray-500 mt-0.5 shrink-0" />
              <p className="text-xs text-gray-500 leading-relaxed">
                Every stage here calls the Anthropic API and is billed per paper.{' '}
                <span className="text-gray-400">
                  In a terminal, <code className="text-gray-300">claude</code> runs the same pipeline on your
                  Claude subscription for nothing
                </span>{' '}
                — ask it to build the experiment and it uses the{' '}
                <code className="text-gray-300">experiment-definition</code> skill, writing{' '}
                <code className="text-gray-300">experiments/&lt;slug&gt;.json</code>, checking it with{' '}
                <code className="text-gray-300">npm run exp:check</code> and publishing it to the same{' '}
                <code className="text-gray-300">/run/&lt;slug&gt;</code> this page would.
              </p>
            </div>
          </section>
        )}

        {/* ── Stage 2: select an experiment ───────────────────────────────────── */}
        {stage === 'select' && analysis && (
          <section className="flex flex-col gap-4">
            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <h2 className="font-semibold text-gray-200 mb-1">{analysis.paperTitle}</h2>
              <p className="text-sm text-gray-400">
                {analysis.noneRecreatable
                  ? 'No experiment in this paper can be recreated as a classroom browser task.'
                  : 'Pick the experiment to build. Recreatable ones are listed first.'}
              </p>
              {analysis.noneRecreatable && analysis.noneReason && (
                <p className="mt-3 p-3 rounded-lg bg-gray-800/60 border border-gray-700 text-sm text-gray-300">
                  {analysis.noneReason}
                </p>
              )}
            </div>

            {/* The one gap a restored draft can have. The PDF bytes are far too large to
                save alongside it, and extracting the spec reads the paper a second time —
                so the file has to be handed back. Free: nothing is re-analysed. */}
            {!hasPaper && (
              <div className="bg-gray-900 border border-amber-400/40 rounded-2xl p-6">
                <div className="flex items-start gap-3 flex-wrap">
                  <FileText className="w-5 h-5 text-amber-400 flex-shrink-0 mt-0.5" />
                  <div className="flex-1 min-w-64">
                    <p className="text-sm font-semibold text-amber-300">Re-attach the paper to continue</p>
                    <p className="text-sm text-gray-400 mt-0.5">
                      The experiments below were restored, but the PDF itself is too large to save with
                      them. Choose <span className="text-gray-300">{pdfName || 'the same file'}</span> again to
                      build one of them — the paper is not read again, so this costs nothing.
                    </p>
                  </div>
                  <label className={`${BTN_PRIMARY} cursor-pointer ml-auto`}>
                    <input type="file" accept="application/pdf,.pdf" className="hidden"
                      onChange={e => { const f = e.target.files?.[0]; if (f) void onPickPdf(f, true); }} />
                    Choose the PDF
                  </label>
                </div>
              </div>
            )}

            {analysis.candidates.map(c => {
              const f = FEASIBILITY[c.feasibility] ?? FEASIBILITY['not-recreatable'];
              const selectable = c.feasibility !== 'not-recreatable';
              return (
                <div key={c.id} className={`bg-gray-900 border rounded-2xl p-6 ${selectable ? 'border-gray-700' : 'border-gray-800 opacity-60'}`}>
                  <div className="flex items-start gap-3 flex-wrap mb-3">
                    <h3 className="font-semibold text-gray-100">{c.name}</h3>
                    <span className={`text-xs px-2.5 py-1 rounded-full border flex items-center gap-1.5 ${f.className}`}>
                      <f.Icon className="w-3 h-3" />{f.label}
                    </span>
                    {selectable && (
                      <button onClick={() => chooseCandidate(c)} disabled={!!busy || !hasPaper}
                        title={hasPaper ? undefined : 'Re-attach the paper first'}
                        className={`${BTN_PRIMARY} ml-auto`}>
                        Build this one
                      </button>
                    )}
                  </div>
                  <dl className="grid sm:grid-cols-2 gap-x-6 gap-y-2 text-sm">
                    {([
                      ['Paradigm', c.paradigm],
                      ['Manipulation', c.manipulation],
                      ['Measure', c.measure],
                      ['Expected effect', c.expectedEffect],
                      ['Verdict', c.feasibilityReason],
                    ] as const).map(([label, value]) => (
                      <div key={label}>
                        <dt className="text-xs uppercase tracking-wider text-gray-500">{label}</dt>
                        <dd className="text-gray-300">{value}</dd>
                      </div>
                    ))}
                  </dl>
                </div>
              );
            })}

            <div className="flex gap-3 flex-wrap">
              <button onClick={() => setStage('upload')} className={BTN}>
                <ArrowLeft className="w-4 h-4 inline mr-1.5 -mt-0.5" />Different paper
              </button>
              {/* The escape hatch when the filter rejected everything, or rejected the one
                  experiment the lecturer actually wanted. */}
              <button onClick={writeSpecByHand} className={`${BTN} ml-auto`}>
                None of these — describe it myself
              </button>
            </div>
          </section>
        )}

        {/* ── Stage 3: review and edit the spec ───────────────────────────────── */}
        {stage === 'spec' && spec && (
          <section className="flex flex-col gap-4">
            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <h2 className="font-semibold text-gray-200 mb-1">
                Design spec{candidate && <span className="text-gray-500 font-normal"> · {candidate.name}</span>}
              </h2>
              <p className="text-sm text-gray-400 mb-5">
                {candidate ? (
                  <>
                    Everything here is editable. Fields marked <span className="text-amber-400">inferred</span> were
                    not stated in the paper — papers rarely give exact trial counts or millisecond timings — so check
                    those first. Reviewing a spec is far easier than reviewing generated code.
                  </>
                ) : (
                  <>
                    Describe the experiment in plain language. The more specific you are about timings, trial counts
                    and what appears on screen, the closer the first version will be — but anything you leave vague
                    will simply be filled in sensibly, and you can change it by asking afterwards.
                  </>
                )}
              </p>

              {/* Which build path, and why — shown before anything is generated, because
                  the two differ in speed, cost and whether code gets deployed. */}
              <div className={`mb-5 p-4 rounded-xl border ${spec.buildTarget === 'code'
                ? 'border-amber-400/40 bg-amber-400/10'
                : 'border-emerald-400/40 bg-emerald-400/10'}`}>
                <p className={`text-sm font-medium ${spec.buildTarget === 'code' ? 'text-amber-300' : 'text-emerald-300'}`}>
                  {spec.buildTarget === 'code'
                    ? (canWriteFiles
                      ? 'Built as generated code — slower, and reviewed before it runs'
                      : 'Built with a custom display for the part the standard displays cannot show — instant preview')
                    : 'Built as a definition — instant preview'}
                </p>
                {spec.buildTargetReason && (
                  <p className="text-xs text-gray-400 mt-1">{spec.buildTargetReason}</p>
                )}
                {spec.simplifications && spec.simplifications.length > 0 && (
                  <div className="mt-3">
                    <p className="text-xs uppercase tracking-wider text-gray-500 mb-1">Departures from the paper</p>
                    <ul className="text-xs text-gray-300 list-disc pl-5 space-y-1">
                      {spec.simplifications.map((s, i) => (
                        <li key={i}><span className="text-gray-200">{s.what}</span> — {s.why}</li>
                      ))}
                    </ul>
                  </div>
                )}
              </div>

              <div className="grid sm:grid-cols-2 gap-4">
                {([
                  ['slug', 'URL slug'], ['category', 'Category'],
                  ['title', 'English title'], ['titleHe', 'Hebrew title'],
                ] as const).map(([key, label]) => (
                  <label key={key} className="block">
                    <span className="text-xs uppercase tracking-wider text-gray-500">{label}</span>
                    <input value={spec[key]} dir={key === 'titleHe' ? 'rtl' : 'ltr'}
                      onChange={e => setSpec(s => s && ({ ...s, [key]: e.target.value }))}
                      className="mt-1 w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-sm text-gray-200 outline-none focus:border-purple-400" />
                  </label>
                ))}
              </div>
              {(() => {
                const clash = slugClash(spec.slug, published, editing);
                if (!clash) return null;
                const free = freeSlug(spec.slug, published);
                return (
                  <div data-testid="slug-clash" className="mt-4 p-3 rounded-lg border border-amber-400/40 bg-amber-500/10 text-sm text-amber-200">
                    <p>
                      <span className="font-semibold text-amber-300">/run/{spec.slug} is already live</span> — &ldquo;{clash.title}&rdquo;.
                      Publishing a new experiment there would replace it for students. To change that one instead, open it
                      from &ldquo;Or edit one that is already live&rdquo; on the first screen.
                    </p>
                    <button onClick={() => setSpec(s => s && ({ ...s, slug: free }))}
                      className="mt-2 px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-gray-900 font-semibold">
                      Use &ldquo;{free}&rdquo; instead
                    </button>
                  </div>
                );
              })()}
            </div>

            {spec.fields.map(field => (
              <div key={field.key} className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
                <div className="flex items-center gap-2 mb-2">
                  <span className="text-sm font-medium text-gray-200">{field.label}</span>
                  <span className={`text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-full border
                    ${field.source === 'paper'
                      ? 'text-emerald-400 border-emerald-400/40 bg-emerald-400/10'
                      : 'text-amber-400 border-amber-400/40 bg-amber-400/10'}`}>
                    {field.source === 'paper' ? 'from paper' : 'inferred'}
                  </span>
                </div>
                <textarea value={field.value} rows={Math.min(6, Math.ceil(field.value.length / 90) + 2)}
                  placeholder={SPEC_PLACEHOLDERS[field.key]}
                  onChange={e => updateSpecField(field.key, e.target.value)}
                  className="w-full px-3 py-2 bg-gray-800 border border-gray-600 rounded-lg text-sm text-gray-200 outline-none focus:border-purple-400 resize-y placeholder:text-gray-600" />
              </div>
            ))}

            {/* Stimulus images.
                Here rather than after generation because the generator has to write these
                filenames into the definition — uploading afterwards would mean generating
                twice. Optional: most experiments draw everything from shapes and text. */}
            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <div className="flex items-center gap-2 mb-2">
                <ImageIcon className="w-4 h-4 text-gray-500" />
                <span className="text-sm font-medium text-gray-200">Stimulus files</span>
                <span className="text-[10px] uppercase tracking-wider px-2 py-0.5 rounded-full border text-gray-500 border-gray-600">
                  optional
                </span>
              </div>
              <p className="text-sm text-gray-400 mb-4">
                Only for experiments where the file <em>is</em> the stimulus — faces, mental-rotation figures,
                scenes, spoken words or sounds, video clips. Shapes, text and pure tones are drawn without any
                file, so most experiments need nothing here. Pictures up to 5MB, sounds 10MB, videos 50MB.
                Upload before generating: the design has to name these files.
              </p>

              <div className="flex items-center gap-3 flex-wrap">
                <label className={`${BTN} cursor-pointer`}>
                  <input type="file" multiple accept="image/*,audio/*,video/mp4,video/webm" className="hidden"
                    onChange={e => { const f = Array.from(e.target.files ?? []); if (f.length) void onPickAssets(f); }} />
                  {assets ? 'Add more files' : 'Choose files'}
                </label>
                {assets && (
                  <>
                    <span className="text-sm text-gray-400">
                      {assets.files.length} file{assets.files.length === 1 ? '' : 's'} uploaded
                    </span>
                    <button onClick={() => setAssets(null)} disabled={!!busy} className={`${BTN} ml-auto`}>
                      Use none
                    </button>
                  </>
                )}
              </div>

              {assets && assets.files.length > 0 && (
                <div className="mt-4 flex flex-wrap gap-2">
                  {assets.files.map(name => (
                    <span key={name} className="text-xs px-2 py-1 rounded-lg bg-gray-800 border border-gray-700 text-gray-400">
                      {name}
                    </span>
                  ))}
                </div>
              )}

              {assetErrors.length > 0 && (
                <ul className="mt-4 text-xs text-amber-300 list-disc pl-5 space-y-1">
                  {assetErrors.map((m, i) => <li key={i}>{m}</li>)}
                </ul>
              )}
            </div>

            <div className="flex gap-3 flex-wrap items-center">
              {/* Going "back" to a candidate list that was never produced would be a dead end. */}
              <button onClick={() => setStage(analysis ? 'select' : 'upload')} className={BTN}>
                <ArrowLeft className="w-4 h-4 inline mr-1.5 -mt-0.5" />Back
              </button>
              {!specReady && (
                <p className="text-xs text-gray-500">
                  Needs a URL slug, a title, and a design description.
                </p>
              )}
              <button onClick={generate} disabled={!!busy || !specReady} className={`${BTN_PRIMARY} ml-auto`}>
                Generate the experiment
              </button>
            </div>
          </section>
        )}

        {/* ── Stages 4 & 5: generated files + chat ────────────────────────────── */}
        {stage === 'refine' && (definition || files.length > 0) && spec && (
          <section className="flex flex-col gap-4">
            {/* Generation problems — a truncated batch or a file that never arrived.
                Surfaced here because the alternative is discovering it as a 404. */}
            {problems.length > 0 && (
              <div className="bg-gray-900 border border-amber-400/40 rounded-2xl p-6">
                <h2 className="font-semibold text-amber-300 mb-2">Incomplete generation</h2>
                <ul className="text-sm text-amber-300/90 list-disc pl-5 space-y-1">
                  {problems.map((p, i) => <li key={i}>{p}</li>)}
                </ul>
                <p className="text-xs text-gray-500 mt-3">
                  {definition ? 'Fix it automatically, or describe the change in the box below.' : 'Regenerate from spec, or ask for the missing piece in the box below.'}
                </p>
                {definition && !busy && (
                  <button onClick={repairProblems} className={`${BTN} mt-3`}>Fix it automatically</button>
                )}
              </div>
            )}

            {/* Custom displays are run out of sight for a moment after every change; a broken
                one is sent back for repair before the lecturer has to find it. */}
            {definition && sandboxCheck === 'checking' && (
              <SandboxSmokeTest key={smokeNonce} definition={definition} onResult={r => onSmokeResult(r, smokeNonce)} />
            )}
            {definition && sandboxCheck !== 'none' && (
              <div className={`bg-gray-900 border rounded-2xl p-4 ${sandboxErrors.length ? 'border-amber-400/40' : 'border-gray-700'}`}>
                <div className="flex items-start gap-3">
                  {sandboxCheck === 'checking'
                    ? <Loader2 className="w-4 h-4 text-gray-400 animate-spin flex-shrink-0 mt-0.5" />
                    : sandboxErrors.length
                      ? <XCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                      : <Check className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />}
                  <div className="flex-1 text-sm">
                    {sandboxCheck === 'checking' && <p className="text-gray-400">Testing the custom display…</p>}
                    {sandboxCheck === 'ok' && sandboxErrors.length === 0 && (
                      <p className="text-gray-400">The custom display runs without errors and draws something on screen, practice included.</p>
                    )}
                    {sandboxErrors.length > 0 && (
                      <>
                        <ul className="text-amber-200 list-disc pl-5 space-y-1">
                          {sandboxErrors.map((e, i) => <li key={i}>{e}</li>)}
                        </ul>
                        <p className="text-xs text-gray-500 mt-2">
                          {busy ? 'Repairing…' : 'Publishing is blocked until this is fixed.'}
                        </p>
                        {!busy && (
                          <button onClick={() => repairSandbox(sandboxErrors)} className={`${BTN} mt-3`}>
                            Fix it automatically
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {/* The whole experiment, taken by a robot participant after every change: every
                block, a few trials each, answered as a participant would. A problem is sent
                back for repair before the lecturer has to find it, and publishing waits. */}
            {definition && playCheck === 'checking' && (
              <PlaythroughCheck key={playNonce} definition={definition} onResult={r => onPlayResult(r, playNonce)} />
            )}
            {definition && playCheck !== 'none' && (
              <div data-testid="playthrough-panel"
                className={`bg-gray-900 border rounded-2xl p-4 ${playErrors.length ? 'border-amber-500/40' : 'border-gray-700'}`}>
                <div className="flex items-start gap-3">
                  {playCheck === 'checking'
                    ? <Loader2 className="w-4 h-4 text-gray-400 animate-spin flex-shrink-0 mt-0.5" />
                    : playErrors.length
                      ? <XCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />
                      : <Check className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />}
                  <div className="flex-1 text-sm">
                    {playCheck === 'checking' && (
                      <p className="text-gray-400">Automatic run-through: taking the experiment as a participant would, every block…</p>
                    )}
                    {playCheck === 'ok' && (
                      <p className="text-gray-400">Automatic run-through: every block runs from start to finish and every question can be answered.</p>
                    )}
                    {playCheck === 'failed' && (
                      <>
                        <p className="text-amber-300 mb-1">Automatic run-through found something to fix:</p>
                        <ul className="text-amber-200 list-disc pl-5 space-y-1">
                          {playErrors.map((e, i) => <li key={i}>{e}</li>)}
                        </ul>
                        <p className="text-xs text-gray-500 mt-2">
                          {busy ? 'Repairing…' : 'Publishing waits until this is fixed.'}
                        </p>
                        {!busy && (
                          <button onClick={() => repairPlaythrough(playErrors)} className={`${BTN} mt-3`}>
                            Fix it automatically
                          </button>
                        )}
                      </>
                    )}
                  </div>
                </div>
              </div>
            )}

            {compileState && (
              <div className={`bg-gray-900 border rounded-2xl p-4 ${compileState.ok ? 'border-gray-700' : 'border-amber-400/40'}`}>
                <div className="flex items-start gap-3">
                  {compileState.ok
                    ? <Check className="w-4 h-4 text-emerald-400 flex-shrink-0 mt-0.5" />
                    : <XCircle className="w-4 h-4 text-amber-400 flex-shrink-0 mt-0.5" />}
                  <p className={`text-sm whitespace-pre-wrap ${compileState.ok ? 'text-gray-400' : 'text-amber-200'}`}>
                    {compileState.message}
                  </p>
                </div>
              </div>
            )}


            {/* Live preview — the real routes, running. This is what the lecturer judges. */}
            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <div className="flex items-center gap-3 flex-wrap mb-4">
                <h2 className="font-semibold text-gray-200">Preview</h2>
                {staged && (
                  <div className="flex gap-2">
                    {PREVIEW_TABS.map(t => (
                      <button key={t.key} onClick={() => setPreviewTab(t.key)}
                        className={`text-xs px-3 py-1.5 rounded-lg border transition-colors
                          ${previewTab === t.key ? 'border-purple-400 text-purple-300 bg-purple-500/10' : 'border-gray-700 text-gray-400 hover:border-gray-600'}`}>
                        {t.label}
                      </button>
                    ))}
                  </div>
                )}
                <div className="flex gap-3 flex-wrap ml-auto">
                  {/* Reload only. "New tab" could not see an unpublished definition (it lives
                      in this tab's sessionStorage), and "Discard" threw away the paid-for
                      experiment in one unconfirmed click — Start over from spec covers that. */}
                  {staged && (
                    <button onClick={() => setPreviewNonce(n => n + 1)} className={BTN}>
                      <RefreshCw className="w-4 h-4 inline mr-1.5 -mt-0.5" />Reload
                    </button>
                  )}
                </div>
              </div>

              {staged ? (
                <>
                  <iframe
                    key={`${previewTab}-${previewNonce}`}
                    src={previewUrl}
                    title={`Preview — ${previewTab}`}
                    className="w-full h-[36rem] rounded-lg border border-gray-800 bg-[#0b1120]"
                  />
                  <p className="text-xs text-gray-600 mt-2">
                    Running at <code className="text-gray-500">{previewUrl}</code> — the real route, not a picture of it.
                    The teacher dashboard needs its <span className="text-amber-400">Mock Data</span> toggle to show
                    anything, since nobody has taken the experiment yet.
                  </p>
                </>
              ) : canWriteFiles ? (
                <div className="rounded-lg border border-dashed border-gray-700 p-10 text-center">
                  <Play className="w-8 h-8 text-gray-600 mx-auto mb-3" />
                  <p className="text-sm text-gray-400 mb-1">Not staged yet.</p>
                  <p className="text-xs text-gray-600 mb-5 max-w-md mx-auto">
                    Staging writes the generated files into <code className="text-gray-500">app/{spec.slug}/</code> so
                    the dev server compiles them and you can actually use the experiment. Discard removes them again.
                  </p>
                  <button onClick={stagePreview} disabled={!!busy} className={BTN_PRIMARY}>
                    Stage &amp; preview
                  </button>
                </div>
              ) : (
                <div className="rounded-lg border border-dashed border-gray-700 p-10 text-center">
                  <p className="text-sm text-gray-400">Live preview needs a local dev server.</p>
                  <p className="text-xs text-gray-600 mt-1">
                    A deployed server cannot write files. Download the files below and run them locally.
                  </p>
                </div>
              )}

              {stageResult && (
                <p className="mt-4 p-3 rounded-lg bg-emerald-400/10 border border-emerald-400/40 text-emerald-300 text-sm">
                  {stageResult}
                </p>
              )}
            </div>

            {/* Title and instructions — edited by hand, not through Refine. Wording is the
                lecturer's call and needs no model: a paid round-trip to change a sentence is waste. */}
            {definition && (
              <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
                <div className="flex items-start gap-3 flex-wrap mb-4">
                  <div className="flex-1 min-w-64">
                    <h2 className="font-semibold text-gray-200 mb-1">Title &amp; instructions</h2>
                    <p className="text-sm text-gray-400">
                      The experiment&apos;s name and what participants read before they start. Edit the text
                      directly — this is free, no AI is involved. Press Update preview to see it in the experiment above.
                    </p>
                  </div>
                  <button onClick={() => { setPreviewTab('experiment'); setPreviewNonce(n => n + 1); }}
                    disabled={!!busy} className={`${BTN} ml-auto`}>
                    <RefreshCw className="w-4 h-4 inline mr-1.5 -mt-0.5" />Update preview
                  </button>
                </div>
                <div className="grid md:grid-cols-2 gap-4 mb-4">
                  {([['en', 'English', 'ltr'], ['he', 'עברית', 'rtl']] as const).map(([lang, label, dir]) => (
                    <label key={lang} className="flex flex-col gap-1.5">
                      <span className="text-xs text-gray-500">Title · {label}</span>
                      <input type="text" value={lang === 'en' ? definition.title : definition.titleHe} dir={dir}
                        disabled={!!busy}
                        aria-label={lang === 'en' ? 'Experiment title in English' : 'Experiment title in Hebrew'}
                        onChange={e => updateTitle(lang, e.target.value)}
                        className="w-full px-4 py-2 bg-gray-800 border border-gray-600 rounded-lg text-sm text-gray-200 outline-none focus:border-purple-400 disabled:opacity-50" />
                    </label>
                  ))}
                </div>
                {(!definition.title.trim() || !definition.titleHe.trim()) && (
                  <p className="text-xs text-amber-400 -mt-2 mb-4">
                    A title is empty — participants who choose that language will see an experiment with no name.
                  </p>
                )}
                <div className="grid md:grid-cols-2 gap-4">
                  {([['en', 'English', 'ltr'], ['he', 'עברית', 'rtl']] as const).map(([lang, label, dir]) => (
                    <label key={lang} className="flex flex-col gap-1.5">
                      <span className="text-xs text-gray-500">{label}</span>
                      {/* Disabled mid-call: a refine reply replaces the whole definition and
                          would silently throw away whatever was typed while it ran. */}
                      <textarea value={definition.instructions[lang]} dir={dir} rows={6} disabled={!!busy}
                        aria-label={lang === 'en' ? 'English instructions' : 'Hebrew instructions'}
                        onChange={e => updateInstructions(lang, e.target.value)}
                        className="w-full px-4 py-3 bg-gray-800 border border-gray-600 rounded-lg text-sm text-gray-200 outline-none focus:border-purple-400 disabled:opacity-50 resize-y" />
                    </label>
                  ))}
                </div>
                {(!definition.instructions.en.trim() || !definition.instructions.he.trim()) && (
                  <p className="text-xs text-amber-400 mt-3">
                    One language is empty — participants who choose it will see no instructions at all.
                  </p>
                )}
                {finishResult && (
                  <p className="text-xs text-amber-400 mt-3">
                    Already published — press Finish &amp; publish again so students see the change.
                  </p>
                )}
              </div>
            )}

            {notes && (
              <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
                <h2 className="font-semibold text-gray-200 mb-2">Notes</h2>
                <p className="text-sm text-gray-300 whitespace-pre-wrap">{notes}</p>
              </div>
            )}

            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <h2 className="font-semibold text-gray-200 mb-1">Refine</h2>
              <p className="text-sm text-gray-400 mb-4">
                Ask for changes in plain language — &ldquo;make the practice 8 trials&rdquo;, &ldquo;the shapes are
                too small on a phone&rdquo;, &ldquo;add a chart of accuracy by participant&rdquo;. Each change
                rewrites the experiment and the preview above rebuilds, so you can try it and ask again.
              </p>

              {messages.length > 0 && (
                <div className="flex flex-col gap-3 mb-4 max-h-96 overflow-auto pr-1">
                  {messages.map((m, i) => (
                    <div key={i} className={`text-sm rounded-2xl px-4 py-3 whitespace-pre-wrap max-w-[85%]
                      ${m.role === 'user'
                        ? 'bg-purple-500/15 border border-purple-400/30 text-purple-100 ml-auto'
                        : 'bg-gray-800 border border-gray-700 text-gray-300'}`}>
                      {m.content}
                      {/* What really changed, read off the definitions — not the reply's claim. */}
                      {m.role === 'assistant' && m.changes && !m.kept && (
                        m.changes.length === 0 ? (
                          <p data-testid="edit-nochange" className="mt-2 text-amber-300 text-xs font-semibold">
                            Nothing in the experiment changed.
                          </p>
                        ) : (
                          <div data-testid="edit-changes" className="mt-2 pt-2 border-t border-gray-700 text-xs text-gray-400">
                            <p className="font-semibold text-gray-300 mb-1">What changed:</p>
                            <ul className="list-disc pl-4 space-y-0.5">
                              {m.changes.map((c, k) => <li key={k}>{c}</li>)}
                            </ul>
                          </div>
                        )
                      )}
                    </div>
                  ))}
                  <div ref={chatEndRef} />
                </div>
              )}

              {stuck && !busy && (
                <div data-testid="edit-stuck" className="mb-4 p-4 rounded-xl border border-amber-400/40 bg-amber-500/10 text-sm text-amber-100">
                  <p className="font-semibold text-amber-300 mb-1">
                    This has been asked {stuck.attempts} times already, and it did not give you what you wanted.
                  </p>
                  <p className="text-amber-100/80 mb-3">
                    Sending it again the same way will most likely miss again — and each try costs a model call. Instead:
                  </p>
                  <div className="flex gap-2 flex-wrap">
                    {undoStack.length > 0 && (
                      <button onClick={undoLastChange} className="px-3 py-1.5 rounded-lg bg-amber-500 hover:bg-amber-400 text-gray-900 font-semibold">
                        Undo the last change
                      </button>
                    )}
                    <button onClick={() => sendChat({ force: true, text: stuck.text, extra: '\n\n[Automatic note: the standard displays have not produced this. Build the part that is not working as a custom display (a script), as the schema describes, and keep everything else as it is.]' })}
                      className="px-3 py-1.5 rounded-lg border border-amber-400/60 hover:bg-amber-500/20 text-amber-100">
                      Try it as a custom display
                    </button>
                    <button onClick={() => sendChat({ force: true, text: stuck.text })}
                      className="px-3 py-1.5 rounded-lg border border-gray-600 hover:border-gray-400 text-gray-300">
                      Send it anyway
                    </button>
                    <button onClick={() => setStuck(null)} className="px-3 py-1.5 rounded-lg text-gray-400 hover:text-gray-200">
                      Cancel
                    </button>
                  </div>
                  <p className="text-xs text-amber-100/60 mt-3">
                    Or describe what is still wrong in different words — what you see, and what you expected instead.
                  </p>
                </div>
              )}

              {undoStack.length > 0 && !busy && !stuck && (
                <div className="mb-3">
                  <button data-testid="edit-undo" onClick={undoLastChange}
                    className="text-xs px-3 py-1.5 rounded-lg border border-gray-600 hover:border-purple-400 text-gray-300">
                    Undo last change
                  </button>
                </div>
              )}

              <form onSubmit={e => { e.preventDefault(); if (!busy) sendChat(); }}
                className="flex gap-3">
                <input value={chatInput} onChange={e => setChatInput(e.target.value)} disabled={!!busy}
                  placeholder="What should change?"
                  className="flex-1 px-4 py-2.5 bg-gray-800 border border-gray-600 rounded-lg text-sm text-gray-200 outline-none focus:border-purple-400 disabled:opacity-50" />
                <button type="submit" disabled={!!busy || !chatInput.trim()} className={BTN_PRIMARY}>
                  <Send className="w-4 h-4" />
                </button>
              </form>
            </div>

            {/* Finish — the database and the homepage, at the end rather than up front. */}
            <div className="bg-gray-900 border border-gray-700 rounded-2xl p-6">
              <div className="flex items-start gap-3 flex-wrap">
                <Database className="w-5 h-5 text-purple-400 flex-shrink-0 mt-0.5" />
                <div className="flex-1 min-w-64">
                  <h2 className="font-semibold text-gray-200 mb-1">Finish</h2>
                  <p className="text-sm text-gray-400">
                    Creates the results table and puts the experiment on the homepage. Run this once you are
                    happy with it — the table is built from the schema as it stands now, so refining afterwards
                    means pressing Finish again.
                  </p>
                </div>
                <button onClick={finish} disabled={!!busy} className={`${BTN_PRIMARY} ml-auto`}>
                  Finish &amp; publish
                </button>
              </div>
              {finishResult && (
                <p className="mt-4 p-3 rounded-lg bg-gray-800 border border-gray-700 text-sm text-gray-300 whitespace-pre-wrap">
                  {finishResult}
                </p>
              )}
              {definition && slugClash(definition.slug, published, editing) && !busy && (
                <button data-testid="publish-elsewhere" onClick={() => moveTo(freeSlug(definition.slug, published))}
                  className="mt-3 px-4 py-2 rounded-lg bg-amber-500 hover:bg-amber-400 text-gray-900 font-semibold">
                  Move it to /run/{freeSlug(definition.slug, published)}
                </button>
              )}
            </div>

            <div className="flex gap-3 flex-wrap">
              <button onClick={() => setStage('spec')} className={BTN}>
                <ArrowLeft className="w-4 h-4 inline mr-1.5 -mt-0.5" />Back to spec
              </button>
              <div className="flex gap-3 flex-wrap ml-auto">
                {/* Distinct from Refine: this throws the generated experiment away and
                    writes it again from scratch, losing every refinement. */}
                <button onClick={generate} disabled={!!busy} title="Discards all refinements and writes the experiment again from the spec"
                  className={BTN}>
                  Start over from spec
                </button>
              </div>
            </div>
          </section>
        )}
      </div>
    </main>
  );
}
