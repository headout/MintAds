import path from 'path';
import fs from 'fs/promises';
import { existsSync, readFileSync } from 'fs';
import { execFileSync } from 'child_process';
import { createServer } from 'http';
import type { Server } from 'http';
import express from 'express';
import { bundle } from '@remotion/bundler';
import { renderMedia, selectComposition } from '@remotion/renderer';
import { db } from '../db';
import { DATA_RUNS_DIR } from '../paths';
import { unspeakCurrency } from './elevenlabs-client';
import type {
  VideoClipResult,
  VoSegmentResult,
  ScriptJson,
  UserInput,
  OutputFile,
  AssemblyResult,
  FactsJson,
} from '../types';

// ---------------------------------------------------------------------------
// Paths
// ---------------------------------------------------------------------------

const REMOTION_DIR = path.resolve(__dirname, '../../../remotion');
const REMOTION_ENTRY = path.join(REMOTION_DIR, 'src/index.ts');

// ---------------------------------------------------------------------------
// Aspect ratio configs
// ---------------------------------------------------------------------------

const ASPECT_CONFIGS: Record<string, { width: number; height: number }> = {
  '9:16': { width: 1080, height: 1920 },
  '1:1':  { width: 1080, height: 1080 },
  '16:9': { width: 1920, height: 1080 },
};

// ---------------------------------------------------------------------------
// Bundle (initialized once at server startup, reused for all renders)
// ---------------------------------------------------------------------------

let bundleLocation: string | null = null;

export async function initRemotionBundle(): Promise<void> {
  console.log('[remotion] Bundling Remotion composition…');
  bundleLocation = await bundle({
    entryPoint: REMOTION_ENTRY,
    rootDir: REMOTION_DIR,
    onProgress: (p) => {
      if (p % 25 === 0) console.log(`[remotion] Bundle: ${p}%`);
    },
  });
  console.log('[remotion] Bundle ready:', bundleLocation);
}

// ---------------------------------------------------------------------------
// Temporary media HTTP server
//
// Remotion's compositor rejects file:// URLs — only http:// / https:// are
// accepted. We spin up a short-lived Express static server on a random port
// for the duration of each render, then shut it down when rendering is done.
// Files under DATA_RUNS_DIR are served at http://localhost:{port}/media/{rel}.
// ---------------------------------------------------------------------------

interface MediaServer {
  toUrl: (localPath: string) => string;
  close: () => Promise<void>;
}

async function startMediaServer(): Promise<MediaServer> {
  const app = express();
  app.use('/media', express.static(DATA_RUNS_DIR));

  const server: Server = createServer(app);

  return new Promise<MediaServer>((resolve, reject) => {
    server.listen(0, 'localhost', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        server.close();
        return reject(new Error('[remotion] Failed to get media server address'));
      }
      const baseUrl = `http://localhost:${addr.port}`;
      console.log(`[remotion] Media server up at ${baseUrl}/media/`);

      resolve({
        toUrl: (localPath: string) => {
          const rel = path.relative(DATA_RUNS_DIR, localPath).replace(/\\/g, '/');
          return `${baseUrl}/media/${rel}`;
        },
        close: () =>
          new Promise<void>((res, rej) =>
            server.close(err => (err ? rej(err) : res())),
          ),
      });
    });
    server.on('error', reject);
  });
}

// ---------------------------------------------------------------------------
// DB stage log helpers
// ---------------------------------------------------------------------------

async function openStageLog(runId: number, adId: string, params: object): Promise<number> {
  const res = await db.query(
    `INSERT INTO stage_logs (run_id, ad_id, stage, status, service, cost_usd, params)
     VALUES ($1, $2, 'assembly', 'in_progress', 'remotion', 0, $3)
     RETURNING id`,
    [runId, adId, JSON.stringify(params)],
  );
  return res.rows[0].id as number;
}

async function closeStageLog(logId: number, durationMs: number, result: object): Promise<void> {
  await db.query(
    `UPDATE stage_logs
     SET status='completed', completed_at=NOW(), duration_ms=$1, cost_usd=0, result=$2
     WHERE id=$3`,
    [durationMs, JSON.stringify(result), logId],
  );
}

async function failStageLog(logId: number, durationMs: number, error: string): Promise<void> {
  await db.query(
    `UPDATE stage_logs
     SET status='failed', completed_at=NOW(), duration_ms=$1, result=$2
     WHERE id=$3`,
    [durationMs, JSON.stringify({ error }), logId],
  );
}

// ---------------------------------------------------------------------------
// assembleAd — called by the orchestrator after video + audio are complete
// ---------------------------------------------------------------------------

/**
 * Composite all clips + VO segments into final MP4 files via Remotion.
 *
 * Clips may be passed in any order — sorted by scene_id internally.
 * Starts a temporary HTTP server to serve local media files (Remotion's
 * compositor requires http:// URLs; file:// is not supported).
 * Renders once per requested aspect ratio (9:16 master + optional 1:1 / 16:9).
 * Assembly cost is $0.00 — self-hosted, CPU-only.
 */
// ---------------------------------------------------------------------------
// Subtitles — build phrase cues from ElevenLabs char-level alignment (vo_NNN.align.json)
// ---------------------------------------------------------------------------

interface AlignFile { text?: string; characters: string[]; startTimes: number[]; endTimes: number[] }
interface SubCue { text: string; startSec: number; endSec: number; highlight?: string }

// Pick the single payoff token in a chunk to color-accent: a currency amount
// (€/£/$/AED + digits), a bare number (27,000 / 4.7), or an ALL-CAPS/superlative
// word. Returns the earliest-positioned match across categories; else undefined.
const SUPERLATIVE_RE = /\b(?:best|worst|most|least|top|only|first|last|largest|smallest|biggest|fastest|slowest|highest|lowest|greatest|oldest|newest|cheapest|closest)\b/i;
function pickHighlight(text: string): string | undefined {
  const patterns: RegExp[] = [
    /(?:€|£|\$|AED)\s?\d[\d.,]*/i, // currency amount
    /\b\d[\d.,]*\b/,               // bare number (e.g. 27,000 / 4.7)
    /\b[A-Z]{2,}\b/,               // ALL-CAPS word
    SUPERLATIVE_RE,                // superlative word
  ];
  let bestIdx = Infinity;
  let bestTok: string | undefined;
  for (const re of patterns) {
    const m = re.exec(text);
    if (m && m.index < bestIdx) { bestIdx = m.index; bestTok = m[0].trim(); }
  }
  return bestTok;
}

function wordsFromAlign(a: AlignFile): Array<{ word: string; start: number; end: number }> {
  const words: Array<{ word: string; start: number; end: number }> = [];
  let cur = '';
  let curStart: number | null = null;
  let lastEnd = 0;
  for (let i = 0; i < a.characters.length; i++) {
    const ch = a.characters[i];
    const st = a.startTimes[i] ?? lastEnd;
    const en = a.endTimes[i] ?? st;
    if (/\s/.test(ch)) {
      if (cur) { words.push({ word: cur, start: curStart ?? lastEnd, end: lastEnd }); cur = ''; curStart = null; }
    } else {
      if (!cur) curStart = st;
      cur += ch;
      lastEnd = en;
    }
  }
  if (cur) words.push({ word: cur, start: curStart ?? lastEnd, end: lastEnd });
  return words;
}

// Group words into short kinetic caption chunks: 3 words (hard max 4), or break on
// sentence/clause punctuation. Each cue carries an optional highlight payoff token.
function groupWords(words: Array<{ word: string; start: number; end: number }>, offsetSec: number, maxEndSec: number): SubCue[] {
  const cues: SubCue[] = [];
  let buf: string[] = [];
  let start: number | null = null;
  let end = 0;
  const flush = () => {
    if (buf.length) {
      const startSec = (start ?? 0) + offsetSec;
      // Clamp cue end to the scene's own end on the global timeline; drop cues that vanish.
      const endSec = Math.min(end + offsetSec, maxEndSec);
      if (endSec > startSec) {
        const text = unspeakCurrency(buf.join(' '));
        cues.push({ text, startSec, endSec, highlight: pickHighlight(text) });
      }
      buf = []; start = null;
    }
  };
  for (const w of words) {
    if (!buf.length) start = w.start;
    buf.push(w.word);
    end = w.end;
    // Short chunks: flush at 3 words (hard max 4) or on trailing punctuation.
    if (buf.length >= 3 || /[.?!—,:;]$/.test(w.word)) flush();
  }
  flush();
  return cues;
}

export async function assembleAd(
  clips: VideoClipResult[],
  voSegments: VoSegmentResult[],
  script: ScriptJson,
  userInput: UserInput,
  runId: number,
  adId: string,
): Promise<AssemblyResult> {
  if (!bundleLocation) {
    throw new Error('Remotion bundle not initialized — call initRemotionBundle() at server startup.');
  }

  const fps = 30;
  const t = Date.now();

  const logId = await openStageLog(runId, adId, {
    clip_count: clips.length,
    vo_count: voSegments.length,
    video_format: userInput.video_format,
  });

  // Start media server — must stay alive for the full render duration
  const mediaServer = await startMediaServer();

  try {
    // Sort clips by scene_id — order drives cumulative frame offset calculation
    const sortedClips = [...clips].sort((a, b) => a.scene_id - b.scene_id);

    // On-screen duration of a clip = what AdComposition actually shows. The hook is
    // trimmed to <3s (matches AdComposition's HOOK_MAX); everything else plays full length.
    // Keep this in lockstep with remotion/src/AdComposition.tsx (hook = min(clip, 2.6s), end card = 2s).
    const HOOK_MAX_SEC = 2.6;
    const onScreenSec = (c: VideoClipResult) =>
      c.beat === 'hook' ? Math.min(c.duration_sec, HOOK_MAX_SEC) : c.duration_sec;

    // Build sceneId → cumulative startSec map for subtitle/overlay timing (on the on-screen timeline)
    let accSec = 0;
    const sceneStartSec = new Map<number, number>();
    for (const clip of sortedClips) {
      sceneStartSec.set(clip.scene_id, accSec);
      accSec += onScreenSec(clip);
    }

    // Build subtitle cues from per-scene char alignment, offset onto the global timeline.
    const subtitles: SubCue[] = [];
    for (const clip of sortedClips) {
      const alignPath = path.join(DATA_RUNS_DIR, adId, `vo_${String(clip.scene_id).padStart(3, '0')}.align.json`);
      if (!existsSync(alignPath)) continue;
      try {
        const a = JSON.parse(readFileSync(alignPath, 'utf-8')) as AlignFile;
        const sceneStart = sceneStartSec.get(clip.scene_id) ?? 0;
        subtitles.push(...groupWords(wordsFromAlign(a), sceneStart, sceneStart + onScreenSec(clip)));
      } catch { /* skip malformed alignment */ }
    }

    // Total frames: sum per-clip rounded frames to match the composition's own accumulation.
    // Rounding once over the total sum diverges from the composition by up to N frames.
    const contentFrames = sortedClips.reduce(
      (sum, c) => sum + Math.round(onScreenSec(c) * fps),
      0,
    );
    const endCardFrames = Math.round(2 * fps); // end card trimmed 4s → 2s (matches AdComposition)
    const totalFrames = contentFrames + endCardFrames;
    const totalDurationSec = totalFrames / fps;

    // Text overlays anchored to actual clip timing (not script target durations)
    const textOverlays: Array<{
      text: string;
      keyword: string;
      keywordColor: string;
      position: 'top' | 'center' | 'bottom';
      startSec: number;
      durationSec: number;
    }> = [];
    for (const scene of script.video_script.scenes) {
      if (scene.beat === 'cta' || !scene.text_overlay) continue;
      const startSec = sceneStartSec.get(scene.scene_id);
      if (startSec === undefined) continue; // clip missing — skip overlay
      textOverlays.push({
        text: scene.text_overlay.text,
        keyword: scene.text_overlay.keyword,
        keywordColor: scene.text_overlay.keywordColor,
        position: scene.text_overlay.position,
        startSec,
        durationSec: scene.duration_sec,
      });
    }

    // Extract a ground-level photo and title from facts.json for the end card
    let experienceImageSrc: string | undefined;
    let experienceName: string | undefined;
    try {
      const normalizedRoot = path.resolve(DATA_RUNS_DIR);
      const factsPath = path.resolve(DATA_RUNS_DIR, adId, 'facts.json');
      if (!factsPath.startsWith(normalizedRoot + path.sep)) {
        throw new Error(`Unsafe facts.json path for adId: ${adId}`);
      }
      const factsRaw = JSON.parse(
        await fs.readFile(factsPath, 'utf-8'),
      ) as FactsJson;
      experienceName = factsRaw.short_title ?? factsRaw.title;
      // End-card hero = the Headout headline photo (photos[0]) to match the reference design.
      experienceImageSrc = factsRaw.photos[0]?.url;
    } catch {
      // non-fatal — end card renders without photo
    }

    // GPT-generated end card image (if present) replaces the Remotion <EndCard> component.
    const endCardPngPath = path.join(DATA_RUNS_DIR, adId, 'end_card.png');
    const endCardImageSrc = existsSync(endCardPngPath)
      ? mediaServer.toUrl(endCardPngPath)
      : undefined;

    // Sample the GPT card's purple near the title band so the Remotion overlay can lay a
    // matching panel over any stray text GPT baked in, then draw the correct logo/title/rating.
    let endCardPanelColor: string | undefined;
    if (endCardImageSrc) {
      try {
        const raw = execFileSync('ffmpeg', [
          '-loglevel', 'error', '-i', endCardPngPath,
          '-vf', 'crop=1080:4:0:300,scale=1:1', '-frames:v', '1',
          '-f', 'rawvideo', '-pix_fmt', 'rgb24', 'pipe:1',
        ]);
        if (raw && raw.length >= 3) endCardPanelColor = '#' + Buffer.from(raw).subarray(0, 3).toString('hex');
      } catch { /* no panel if sampling fails */ }
    }

    // Build inputProps — shape must match AdProps in remotion/src/AdComposition.tsx
    const inputProps = {
      clips: sortedClips.map(c => {
        const scene = script.video_script.scenes.find(sc => sc.scene_id === c.scene_id);
        return {
          src: mediaServer.toUrl(c.file_path),
          durationSec: c.duration_sec,
          beat: c.beat,
          sceneId: c.scene_id,
          lipSync: scene?.lip_sync === true,
        };
      }),
      voSegments: [...voSegments]
        .sort((a, b) => a.scene_id - b.scene_id)
        .map(s => {
          const scene = script.video_script.scenes.find(sc => sc.scene_id === s.scene_id);
          return {
            sceneId: s.scene_id,
            filePath: mediaServer.toUrl(s.file_path),
            durationSec: s.duration_sec,
            lipSync: scene?.lip_sync === true,
          };
        }),
      textOverlays,
      bgMusicTheme: script.video_script.global_style.bg_music_theme ?? undefined,
      endCard: {
        priceDisplay: script.end_card.price_display,
        ratingDisplay: script.end_card.rating_display,
        reviewCountDisplay: script.end_card.review_count_display,
        ctaText: script.end_card.cta_text,
        brandLogo: script.end_card.brand_logo,
        cancellationText: script.end_card.cancellation_text ?? null,
        usps: script.end_card?.usps ?? [],
        experienceImageSrc,
        experienceName,
      },
      endCardImageSrc,
      endCardPanelColor,
      subtitles,
      hookTextOverlay: script.hook_text_overlay ?? null,
      fps,
    };

    // Determine which aspect ratios to render
    const formats = userInput.video_format === 'all'
      ? ['9:16', '1:1', '16:9']
      : [userInput.video_format];

    const outputDir = path.join(DATA_RUNS_DIR, adId, 'output');
    await fs.mkdir(outputDir, { recursive: true });

    // Resolve composition once — all formats share the same inputProps and composition id
    const baseComposition = await selectComposition({
      serveUrl: bundleLocation,
      id: 'AdComposition',
      inputProps,
    });

    const outputFiles: OutputFile[] = [];

    // Dual render: every format is rendered TWICE — once with the music bed
    // (suffix '') and once without (suffix '_nomusic', SFX + VO only). Only
    // inputProps.musicEnabled and the output filename differ between passes.
    const musicVariants = [
      { music: true, suffix: '' },
      { music: false, suffix: '_nomusic' },
    ];

    for (const format of formats) {
      const { width, height } = ASPECT_CONFIGS[format];

      for (const variant of musicVariants) {
        const filename = `${format.replace(':', 'x')}${variant.suffix}.mp4`;
        const outputPath = path.join(outputDir, filename);
        const variantProps = { ...inputProps, musicEnabled: variant.music };
        const label = `${format}${variant.suffix}`;

        console.log(`[remotion] Rendering ${label} (${width}×${height})…`);
        const tFmt = Date.now();

        await renderMedia({
          composition: {
            ...baseComposition,
            width,
            height,
            durationInFrames: totalFrames,
            fps,
          },
          serveUrl: bundleLocation,
          codec: 'h264',
          outputLocation: outputPath,
          inputProps: variantProps,
          onProgress: ({ progress }) => {
            const pct = Math.round(progress * 100);
            if (pct % 25 === 0) console.log(`[remotion] ${label}: ${pct}%`);
          },
        });

        const stats = await fs.stat(outputPath);
        if (stats.size === 0) {
          throw new Error(`Rendered ${label} output is 0 bytes — assembly failed`);
        }

        const elapsed = ((Date.now() - tFmt) / 1000).toFixed(1);
        const mb = (stats.size / 1024 / 1024).toFixed(1);
        console.log(`[remotion] ${label} done in ${elapsed}s — ${mb} MB → ${filename}`);

        outputFiles.push({
          format,
          file_path: outputPath,
          file_size: stats.size,
          duration_sec: totalDurationSec,
        });
      }
    }

    await closeStageLog(logId, Date.now() - t, {
      formats_rendered: formats,
      output_files: outputFiles.length,
      total_duration_sec: totalDurationSec,
    });

    return { files: outputFiles };

  } catch (err) {
    await failStageLog(logId, Date.now() - t, (err as Error).message);
    throw err;

  } finally {
    await mediaServer.close();
  }
}
