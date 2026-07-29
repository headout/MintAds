/**
 * Manual pipeline runner — regenerate VO for an existing run.
 *
 * Use after hand-editing vo_text in a run's script.json (e.g. to strip a claim the
 * campaign row bars). Re-synthesizes every VO segment via the stock ElevenLabs client
 * so the mp3s, alignment JSON, and subtitle timings stay consistent with the script.
 *
 * Usage: ts-node src/runner/revo.ts <ad_id>
 */
import fs from 'fs';
import path from 'path';
import { db } from '../db';
import { DATA_RUNS_DIR } from '../paths';
import { generateAllVoSegments } from '../services/elevenlabs-client';
import type { ScriptJson } from '../types';

async function main() {
  const adId = process.argv[2];
  if (!adId) throw new Error('usage: ts-node src/runner/revo.ts <ad_id>');

  const scriptPath = path.join(DATA_RUNS_DIR, adId, 'script.json');
  if (!fs.existsSync(scriptPath)) throw new Error(`No script.json for ${adId}`);
  const script = JSON.parse(fs.readFileSync(scriptPath, 'utf-8')) as ScriptJson;

  const runRes = await db.query('SELECT id FROM runs WHERE ad_id = $1', [adId]);
  if (!runRes.rows[0]) throw new Error(`No DB run row for ad_id ${adId}`);
  const runId: number = runRes.rows[0].id;

  console.log(`[revo] ${adId} (run ${runId}) — regenerating ${script.audio_script.vo_segments.length} VO segments`);
  const vo = await generateAllVoSegments(script, adId, runId);
  console.log(`[revo] DONE ✅ ${vo.length} segments: ${vo.map(v => `s${v.scene_id}:${v.duration_sec}s`).join(', ')}`);
  await db.end();
}

main().catch(async (err) => {
  console.error('[revo] FAILED:', err?.message ?? err);
  try { await db.end(); } catch { /* noop */ }
  process.exit(1);
});
