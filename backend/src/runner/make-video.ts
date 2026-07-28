/**
 * Manual pipeline runner — assembly stage.
 *
 * Drives the REAL backend assembly (initRemotionBundle → assembleAd → exportAndFinalize)
 * for a run whose clips were generated out-of-band via the Higgsfield Seedance MCP
 * (because there is no fal.ai API path we can call here). Everything else — script,
 * VO, facts, Remotion composition, DB stage logging, cost/export — is the stock pipeline.
 *
 * Usage: ts-node src/runner/make-video.ts <ad_id>
 */
import { execFileSync } from 'child_process';
import fs from 'fs';
import path from 'path';
import { db } from '../db';                 // side-effect: loads repo/.env
import { DATA_RUNS_DIR, UGC_CAMPAIGN_DIR } from '../paths';
import { initRemotionBundle, assembleAd } from '../services/remotion-client';
import { exportAndFinalize } from '../orchestrator';
import type {
  ScriptJson, FactsJson, ClaimReport, UserInput,
  VideoClipResult, VoSegmentResult, SceneJson,
} from '../types';

function probeDuration(file: string): number {
  const out = execFileSync('ffprobe', [
    '-v', 'error', '-show_entries', 'format=duration',
    '-of', 'default=noprint_wrappers=1:nokey=1', file,
  ]).toString().trim();
  const n = parseFloat(out);
  if (isNaN(n)) throw new Error(`ffprobe could not read duration: ${file}`);
  return n;
}

function must(file: string): string {
  if (!fs.existsSync(file)) throw new Error(`Required file missing: ${file}`);
  return file;
}

// Master audio normalization: gentle evener (dynaudnorm) then EBU R128 two-pass
// loudness target. Writes to a temp file then replaces the original in place.
// Never crashes the run — logs and leaves the un-normalized file on failure.
function normalizeLoudness(file: string): void {
  const tmp = `${file}.norm.mp4`;
  try {
    execFileSync('ffmpeg', [
      '-y', '-i', file,
      '-af', 'dynaudnorm=f=200,loudnorm=I=-14:TP=-1.5:LRA=11',
      '-c:v', 'copy', tmp,
    ]);
    fs.renameSync(tmp, file);
    console.log(`[runner] loudness-normalized → ${file}`);
  } catch (e) {
    console.warn('[runner] loudness normalization failed (using un-normalized file):', (e as Error).message);
    try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch { /* noop */ }
  }
}

async function main() {
  const adId = process.argv[2] || 'HDO_META_10209_A5_social_proof_UGC_EN_v5771';
  const runDir = path.join(DATA_RUNS_DIR, adId);
  console.log(`[runner] DATA_RUNS_DIR = ${DATA_RUNS_DIR}`);
  console.log(`[runner] run dir       = ${runDir}`);

  // Load stock pipeline artifacts
  const facts = JSON.parse(fs.readFileSync(must(path.join(runDir, 'facts.json')), 'utf-8')) as FactsJson;
  const script = JSON.parse(fs.readFileSync(must(path.join(runDir, 'script.json')), 'utf-8')) as ScriptJson;
  const claimReport = JSON.parse(fs.readFileSync(must(path.join(runDir, 'claim_report.json')), 'utf-8')) as ClaimReport;

  // Resolve the DB run row (angle_id/hook_id/persona etc. drive naming — do NOT hardcode)
  const runRes = await db.query(
    'SELECT id, angle_id, hook_id, persona, journey_type, brand FROM runs WHERE ad_id = $1',
    [adId],
  );
  if (!runRes.rows[0]) throw new Error(`No DB run row for ad_id ${adId}`);
  const runRow = runRes.rows[0];
  const runId: number = runRow.id;
  console.log(`[runner] run_id = ${runId}`);

  const contentScenes = script.video_script.scenes.filter((s: SceneJson) => s.beat !== 'cta');

  // Build clips from clips/clip_00N.mp4 (durations = actual file length)
  const clips: VideoClipResult[] = contentScenes.map((s: SceneJson) => {
    const file = must(path.join(runDir, 'clips', `clip_${String(s.scene_id).padStart(3, '0')}.mp4`));
    return {
      scene_id: s.scene_id,
      beat: s.beat,
      shot_type: s.shot_type,
      file_path: file,
      remote_url: '',
      duration_sec: Math.round(probeDuration(file) * 100) / 100,
    };
  });

  // Build VO segments from vo_00N.mp3 (overlaid on every scene)
  const voSegments: VoSegmentResult[] = script.audio_script.vo_segments.map((seg) => {
    const file = must(path.join(runDir, `vo_${String(seg.scene_id).padStart(3, '0')}.mp3`));
    return {
      scene_id: seg.scene_id,
      file_path: file,
      duration_sec: Math.round(probeDuration(file) * 100) / 100,
      characters: seg.vo_text.length,
    };
  });

  console.log('[runner] clips:', clips.map(c => `s${c.scene_id}:${c.duration_sec}s`).join(', '));
  console.log('[runner] vo:   ', voSegments.map(v => `s${v.scene_id}:${v.duration_sec}s`).join(', '));

  const userInput: UserInput = {
    experience_id: String(script.metadata?.experience_id ?? facts.experience_id),
    persona: runRow.persona ?? script.metadata?.persona ?? 'families',
    journey_type: (runRow.journey_type ?? script.metadata?.journey_type ?? 'pre_trip') as UserInput['journey_type'],
    brand: (runRow.brand ?? script.metadata?.brand ?? 'headout') as UserInput['brand'],
    angle: runRow.angle_id ?? 'A5',
    hook: runRow.hook_id ?? 'social_proof',
    video_format: (script.metadata?.video_format ?? '9:16') as UserInput['video_format'],
  };

  console.log('[runner] bundling Remotion…');
  await initRemotionBundle();

  console.log('[runner] assembling…');
  const assembly = await assembleAd(clips, voSegments, script, userInput, runId, adId);
  console.log('[runner] assembly files:', assembly.files.map(f => f.file_path).join(', '));

  console.log('[runner] export + finalize…');
  await exportAndFinalize(assembly, script, facts, claimReport, runId, adId);
  await db.query(`UPDATE runs SET status='completed', current_stage=NULL WHERE id=$1`, [runId]);

  // Dual render: assembleAd now emits TWO 9x16 mp4s — music (output/9x16.mp4)
  // and no-music (output/9x16_nomusic.mp4). Locate both defensively: prefer the
  // paths returned in assembly.files, else glob output/9x16*.mp4.
  const outputDir = path.join(DATA_RUNS_DIR, adId, 'output');
  const isNoMusic = (f: string) => /9x16_nomusic\.mp4$/i.test(f);
  const is9x16 = (f: string) => /9x16(_nomusic)?\.mp4$/i.test(path.basename(f));

  const filesFromAssembly = assembly.files
    .map(f => f.file_path)
    .filter(f => is9x16(f));
  let candidateFiles = filesFromAssembly.length
    ? Array.from(new Set(filesFromAssembly))
    : (fs.existsSync(outputDir)
        ? fs.readdirSync(outputDir).filter(is9x16).map(f => path.join(outputDir, f))
        : []);

  const musicFile = candidateFiles.find(f => !isNoMusic(f));
  const noMusicFile = candidateFiles.find(isNoMusic);

  if (!musicFile) throw new Error(`No music 9x16 mp4 found in ${outputDir}`);
  if (!noMusicFile) console.warn('[runner] no-music 9x16 mp4 missing — processing music file only');

  // Master audio normalization on each assembled output, in place.
  normalizeLoudness(musicFile);
  if (noMusicFile) normalizeLoudness(noMusicFile);

  // Collect the finished ads into the repo-relative "UGC Campaign/<City>/".
  // The raw data/runs/<adId>/output/9x16*.mp4 stay in place as the source.
  // <niceName> is the base (no extension); we append _music / _nomusic suffixes.
  const slug = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
  const city = facts.city || 'Unknown';
  const expName = facts.short_title || facts.title;
  const niceName = `${slug(expName)}_${facts.experience_id}_${userInput.angle}_${userInput.hook}_${userInput.persona}`;
  const cityDir = path.join(UGC_CAMPAIGN_DIR, slug(city));
  try {
    fs.mkdirSync(cityDir, { recursive: true });
    const musicDest = path.join(cityDir, `${niceName}_music.mp4`);
    fs.copyFileSync(musicFile, musicDest);
    console.log(`[runner] campaign copy → ${musicDest}`);
    if (noMusicFile) {
      const noMusicDest = path.join(cityDir, `${niceName}_nomusic.mp4`);
      fs.copyFileSync(noMusicFile, noMusicDest);
      console.log(`[runner] campaign copy → ${noMusicDest}`);
    }
  } catch (e) {
    console.warn('[runner] campaign-copy failed:', (e as Error).message);
  }

  console.log('[runner] DONE ✅');
  await db.end();
}

main().catch(async (err) => {
  console.error('[runner] FAILED:', err?.message ?? err);
  try { await db.end(); } catch { /* noop */ }
  process.exit(1);
});
