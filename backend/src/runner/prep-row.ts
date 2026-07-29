/**
 * Manual pipeline runner — pre-video stages for one sheet row.
 *
 * Runs the REAL backend pipeline through content ingestion → script (+ validator) → audio,
 * then stops (video is generated out-of-band via the Higgsfield Seedance MCP).
 * Mirrors orchestrator.runPipelineAsync steps 1–4 exactly.
 *
 * Usage: ts-node src/runner/prep-row.ts   (edit the userInput below per row)
 */
import { db } from '../db';
import { DATA_RUNS_DIR } from '../paths';
import { fetchExperienceFacts } from '../services/headout-client';
import { generateScript } from '../script-engine';
import { generateAllVoSegments } from '../services/elevenlabs-client';
import type { UserInput } from '../types';

function adIdFor(u: UserInput): string {
  const expSlug = String(u.experience_id).replace(/[^a-zA-Z0-9]/g, '').slice(0, 12);
  const angle = u.angle.replace(/[^a-zA-Z0-9]/g, '');
  const hook = u.hook.replace(/[^a-zA-Z0-9_]/g, '');
  const ts = String(Date.now()).slice(-4);
  return `HDO_META_${expSlug}_${angle}_${hook}_UGC_EN_v${ts}`;
}

// Dubai row 1 of the sheet — Aquaventure Waterpark (ID 1870), ALT version (alt angle/hook/secondary persona).
// Brand forced to Headout (new default). 669 reviews (<1000) → no numeric social proof.
const defaultInput: UserInput = {
  experience_id: '1870',
  persona: 'families',
  journey_type: 'pre_trip',
  brand: 'headout',
  angle: 'A2',
  hook: 'outcome',
  video_format: '9:16',
};

// Optional CLI overrides so a batch of rows can be prepped in parallel without
// re-editing this file each time. Brand stays forced to 'headout' (hard rule).
//   ts-node prep-row.ts --exp 1866 --persona first_timers --journey in_trip --angle A3 --hook problem
function inputFromArgv(): UserInput {
  const argv = process.argv.slice(2);
  const flag = (name: string): string | undefined => {
    const i = argv.indexOf(`--${name}`);
    return i >= 0 ? argv[i + 1] : undefined;
  };
  return {
    ...defaultInput,
    experience_id: flag('exp') ?? defaultInput.experience_id,
    persona: flag('persona') ?? defaultInput.persona,
    journey_type: (flag('journey') ?? defaultInput.journey_type) as UserInput['journey_type'],
    angle: flag('angle') ?? defaultInput.angle,
    hook: flag('hook') ?? defaultInput.hook,
    brand: 'headout',
  };
}

const userInput: UserInput = inputFromArgv();

async function main() {
  const adId = adIdFor(userInput);
  const runRes = await db.query(
    `INSERT INTO runs
       (ad_id, experience_id, persona, journey_type, brand, angle_id, hook_id,
        video_format, additional_details, status, current_stage)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending','content_ingestion')
     RETURNING id`,
    [adId, userInput.experience_id, userInput.persona, userInput.journey_type, userInput.brand,
     userInput.angle, userInput.hook, userInput.video_format, null],
  );
  const runId: number = runRes.rows[0].id;
  console.log(`[prep] adId=${adId} runId=${runId}`);

  console.log('[prep] content ingestion…');
  const facts = await fetchExperienceFacts(userInput.experience_id, runId, adId);
  console.log(`[prep] facts: "${facts.title}" | rating ${facts.rating} | reviews ${facts.review_count} | price ${facts.price?.display}`);

  const [angleRow, hookRow] = await Promise.all([
    db.query('SELECT id, name, description, example_line, sub_format, journey, brand_lean FROM angles WHERE id = $1', [userInput.angle]),
    db.query('SELECT id, name, template, description FROM hooks WHERE id = $1', [userInput.hook]),
  ]);
  if (!angleRow.rows[0]) throw new Error(`Angle '${userInput.angle}' not found in DB`);
  if (!hookRow.rows[0]) throw new Error(`Hook '${userInput.hook}' not found in DB`);

  console.log('[prep] script generation + validation (claim checks ON)…');
  const { script, claim_report } = await generateScript(facts, userInput, angleRow.rows[0], hookRow.rows[0], runId, adId);
  console.log(`[prep] script OK — ${script.video_script.scenes.length} scenes; claims ${claim_report.verified_claims}/${claim_report.total_claims} verified`);

  console.log('[prep] audio (ElevenLabs)…');
  const vo = await generateAllVoSegments(script, adId, runId);
  console.log(`[prep] audio OK — ${vo.length} VO segments`);

  // Planned-vs-actual pacing report. Each clip is generated at ceil(actual VO seconds), so any
  // drift here is drift in the finished ad's shape — worth seeing before spending on clips.
  const planned = new Map(script.audio_script.vo_segments.map(s => [s.scene_id, s.target_duration_sec]));
  let plannedTotal = 0;
  let actualTotal = 0;
  const drifted: string[] = [];
  for (const seg of vo) {
    const p = planned.get(seg.scene_id) ?? 0;
    plannedTotal += p;
    actualTotal += seg.duration_sec;
    const d = seg.duration_sec - p;
    if (Math.abs(d) >= 1.5) drifted.push(`s${seg.scene_id} ${p}s→${seg.duration_sec.toFixed(1)}s`);
  }
  // The clip lengths the assembly will actually use: ceil(actual VO), floored at Seedance's 4s min.
  const clipShape = [...vo]
    .sort((a, b) => a.scene_id - b.scene_id)
    .map(s => Math.max(4, Math.ceil(s.duration_sec)));
  const clipTotal = clipShape.reduce((n, c) => n + c, 0);
  const spread = Math.max(...clipShape) / Math.min(...clipShape);

  console.log(
    `[prep] pacing: planned ${plannedTotal}s vs actual ${actualTotal.toFixed(1)}s | ` +
    `clip shape [${clipShape.join(', ')}] = ${clipTotal}s + 4s end card = ${clipTotal + 4}s | ` +
    `spread ${spread.toFixed(2)}×`,
  );
  if (drifted.length) console.warn(`[prep] ⚠ VO drift ≥1.5s on: ${drifted.join(', ')}`);

  // SHAPE GATE. Scene lengths come from actual TTS output, which varies 14–18 chars/sec and so
  // cannot be fully predicted from the script. Validating the plan is not enough — this checks
  // what the ad will REALLY be and fails BEFORE any Seedance credits are spent, so the caller can
  // simply re-run prep for a fresh draw. Thresholds are slightly looser than the script-side rules
  // to allow for normal TTS variance.
  const MAX_SPREAD = 1.6;
  const MIN_TOTAL = 26;
  const MAX_TOTAL = 36;
  const problems: string[] = [];
  if (spread > MAX_SPREAD)
    problems.push(`clip-length spread ${spread.toFixed(2)}× exceeds ${MAX_SPREAD}× (shape [${clipShape.join(', ')}]) — the long scenes will drag`);
  if (clipTotal < MIN_TOTAL || clipTotal > MAX_TOTAL)
    problems.push(`content total ${clipTotal}s is outside ${MIN_TOTAL}–${MAX_TOTAL}s`);
  if (problems.length) {
    throw new Error(
      `Pacing shape gate failed (no clips generated, nothing wasted):\n  • ${problems.join('\n  • ')}\n` +
      `Re-run prep for a fresh script draw.`,
    );
  }
  console.log('[prep] pacing shape gate PASSED ✅');

  console.log(`[prep] DONE ✅  run dir: ${DATA_RUNS_DIR}/${adId}`);
  await db.end();
}

main().catch(async (err) => {
  console.error('[prep] FAILED:', err?.message ?? err);
  try { await db.end(); } catch { /* noop */ }
  process.exit(1);
});
