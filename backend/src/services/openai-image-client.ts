import path from 'path';
import fs from 'fs/promises';
import { execFile } from 'child_process';
import { promisify } from 'util';
import OpenAI, { toFile } from 'openai';
import { fal } from '@fal-ai/client';
import { db } from '../db';
import { DATA_RUNS_DIR } from '../paths';
import type { SceneJson, GlobalStyle, FactsJson, ScriptJson } from '../types';

const execFileAsync = promisify(execFile);

// ---------------------------------------------------------------------------
// Composite "start image" generation — OpenAI gpt-image-2 image editing.
//
// For each ugc_creator scene we compose a NEW start frame: the creator photo
// placed inside the experience's venue (using the scene's venue photos + the
// location/aesthetic/visual-direction). Kling then animates THIS frame, instead
// of rigidly animating the raw creator photo (which kept the wrong background).
// ---------------------------------------------------------------------------

// ⚠️ "2.2" isn't an OpenAI version — the newest image model is gpt-image-2.
// Change here if your account exposes a different id (e.g. 'gpt-image-1.5').
const IMAGE_MODEL = 'gpt-image-2';
// OpenAI's portrait max is 1024x1536 (2:3). We crop to 9:16 (864x1536) after, so
// Kling's output — which follows the start-image aspect — stays 9:16.
const IMAGE_SIZE = '1024x1536';
const CROP_W = 864;
const CROP_H = 1536;
// TODO: confirm gpt-image-2 price. Placeholder used for the cost tracker.
const COST_PER_IMAGE = 0.17;

// fal is used only to publish the composite so Kling can fetch it (reuse FAL_KEY).
fal.config({ credentials: process.env.FAL_KEY ?? '' });

// ---------------------------------------------------------------------------
// OpenAI client (lazy init — mirrors elevenlabs/claude clients)
// ---------------------------------------------------------------------------

let client: OpenAI | null = null;

function getClient(): OpenAI {
  if (!client) {
    const apiKey = process.env.OPENAI_API_KEY;
    if (!apiKey) throw new Error('OPENAI_API_KEY is not set');
    client = new OpenAI({ apiKey });
  }
  return client;
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

async function fetchBuffer(url: string): Promise<Buffer> {
  const res = await fetch(url);
  if (!res.ok) throw new Error(`Failed to fetch image (HTTP ${res.status}): ${url}`);
  return Buffer.from(await res.arrayBuffer());
}

/** Upload a local image to fal storage → public URL Kling can read. */
async function uploadImageToFal(localPath: string): Promise<string> {
  const buffer = await fs.readFile(localPath);
  const blob = new Blob([buffer], { type: 'image/png' });
  return fal.storage.upload(blob);
}

function buildCompositePrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  venueKeywords: string[],
  speaking: boolean,
): string {
  const setting = venueKeywords.length ? ` Setting to recreate: ${venueKeywords.join('; ')}.` : '';
  return [
    'Photorealistic vertical portrait frame for a 9:16 UGC travel ad.',
    'Keep the person from the FIRST input image EXACTLY — same face, hair, skin tone, and outfit. Do not change their identity.',
    `Place them naturally on location at ${facts.city} — ${facts.title}, using the other input images as the real setting.${setting}`,
    `${globalStyle.aesthetic}.`,
    speaking
      ? 'The creator faces the camera as if filming a handheld selfie video, mid-sentence, warm and authentic.'
      : 'The creator is present in the scene as a real traveler — a natural, candid moment, not posing.',
    scene.visual_direction,
    'Single cohesive photograph. No text, captions, subtitles, logos, or watermarks anywhere in the frame.',
  ].join(' ');
}

/**
 * Generate one composite start image for a ugc_creator scene and return a public URL.
 * Saves the raw + cropped PNG under data/runs/{adId}/start_images/.
 */
async function generateStartImage(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  creatorPhotoUrl: string,
  adId: string,
): Promise<string> {
  const venueRefs = scene.photo_reference_indices
    .map((idx) => ({ url: facts.photos[idx]?.url, keyword: facts.photos[idx]?.keyword ?? 'venue' }))
    .filter((r): r is { url: string; keyword: string } => Boolean(r.url));
  const venueKeywords = venueRefs.map((r) => r.keyword);

  // Download creator + venue photos into memory and wrap as uploadable files.
  const creatorBuf = await fetchBuffer(creatorPhotoUrl);
  const venueBufs = await Promise.all(venueRefs.map((r) => fetchBuffer(r.url)));
  const images = [
    await toFile(creatorBuf, 'creator.png', { type: 'image/png' }),
    ...(await Promise.all(
      venueBufs.map((b, i) => toFile(b, `venue_${i + 1}.png`, { type: 'image/png' })),
    )),
  ];

  const prompt = buildCompositePrompt(scene, globalStyle, facts, venueKeywords, scene.lip_sync);
  console.log(
    `[openai-image] Scene ${scene.scene_id}: composing creator + ${venueRefs.length} venue photo(s) via ${IMAGE_MODEL}`,
  );

  const res = await getClient().images.edit({
    model: IMAGE_MODEL,
    image: images,
    prompt,
    size: IMAGE_SIZE,
    quality: 'high',
    // NOTE: gpt-image-2 rejects `input_fidelity` (400). The prompt itself carries the
    // "keep the person EXACTLY" instruction. To force high-fidelity likeness, switch
    // IMAGE_MODEL to 'gpt-image-1.5' and re-add `input_fidelity: 'high'`.
    n: 1,
  });

  const b64 = res.data?.[0]?.b64_json;
  if (!b64) throw new Error(`Scene ${scene.scene_id}: gpt-image returned no image data`);

  const dir = path.join(DATA_RUNS_DIR, adId, 'start_images');
  await fs.mkdir(dir, { recursive: true });
  const pad = String(scene.scene_id).padStart(3, '0');
  const rawPath = path.join(dir, `scene_${pad}_raw.png`);
  const outPath = path.join(dir, `scene_${pad}.png`);
  await fs.writeFile(rawPath, Buffer.from(b64, 'base64'));

  // Crop 1024x1536 (2:3) → 864x1536 (9:16), centered, so Kling emits 9:16.
  await execFileAsync('ffmpeg', ['-y', '-i', rawPath, '-vf', `crop=${CROP_W}:${CROP_H}`, outPath]);

  const url = await uploadImageToFal(outPath);
  console.log(`[openai-image] Scene ${scene.scene_id}: composite ready → ${url}`);
  return url;
}

// ---------------------------------------------------------------------------
// DB stage log helpers (mirrors fal-client / elevenlabs-client pattern)
// ---------------------------------------------------------------------------

async function openStageLog(runId: number, adId: string, stage: string, params: object): Promise<number> {
  const res = await db.query(
    `INSERT INTO stage_logs (run_id, ad_id, stage, status, service, model, cost_usd, params)
     VALUES ($1, $2, $3, 'in_progress', 'openai_image', $4, 0, $5)
     RETURNING id`,
    [runId, adId, stage, IMAGE_MODEL, JSON.stringify(params)],
  );
  return res.rows[0].id as number;
}

async function closeStageLog(logId: number, durationMs: number, costUsd: number, result: object): Promise<void> {
  await db.query(
    `UPDATE stage_logs SET status='completed', completed_at=NOW(), duration_ms=$1, cost_usd=$2, result=$3 WHERE id=$4`,
    [durationMs, costUsd, JSON.stringify(result), logId],
  );
}

async function failStageLog(logId: number, durationMs: number, error: string): Promise<void> {
  await db.query(
    `UPDATE stage_logs SET status='failed', completed_at=NOW(), duration_ms=$1, result=$2 WHERE id=$3`,
    [durationMs, JSON.stringify({ error }), logId],
  );
}

// ---------------------------------------------------------------------------
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate composite start images for every ugc_creator scene, in parallel.
 * Returns a Map of scene_id → public composite URL. Scenes that fail (or when
 * OPENAI_API_KEY / CREATOR_PHOTO_URL are unset) are simply absent from the map,
 * and their Kling call falls back to the raw creator photo. This step never
 * throws — it is an enhancement with a graceful fallback, not a hard gate.
 */
export async function generateStartImages(
  scenes: SceneJson[],
  script: ScriptJson,
  facts: FactsJson,
  runId: number,
  adId: string,
): Promise<Map<number, string>> {
  const map = new Map<number, string>();
  const ugc = scenes.filter((s) => s.shot_type === 'ugc_creator');
  if (ugc.length === 0) return map;

  const creatorPhotoUrl = process.env.CREATOR_PHOTO_URL?.trim() || null;
  if (!creatorPhotoUrl) {
    console.warn('[openai-image] CREATOR_PHOTO_URL not set — skipping composites; Kling uses fallback');
    return map;
  }
  if (!process.env.OPENAI_API_KEY) {
    console.warn('[openai-image] OPENAI_API_KEY not set — skipping composites; Kling uses the raw creator photo');
    return map;
  }

  console.log(`[openai-image] Generating ${ugc.length} composite start image(s) in parallel`);

  const results = await Promise.allSettled(
    ugc.map(async (scene) => {
      const stage = `image_gen_scene_${scene.scene_id}`;
      const logId = await openStageLog(runId, adId, stage, {
        scene_id: scene.scene_id,
        beat: scene.beat,
        lip_sync: scene.lip_sync,
        venue_photo_count: scene.photo_reference_indices.length,
      });
      const t = Date.now();
      try {
        const url = await generateStartImage(
          scene,
          script.video_script.global_style,
          facts,
          creatorPhotoUrl,
          adId,
        );
        await closeStageLog(logId, Date.now() - t, COST_PER_IMAGE, { url });
        return { scene_id: scene.scene_id, url };
      } catch (err) {
        await failStageLog(logId, Date.now() - t, (err as Error).message);
        throw err;
      }
    }),
  );

  let cost = 0;
  for (const r of results) {
    if (r.status === 'fulfilled') {
      map.set(r.value.scene_id, r.value.url);
      cost += COST_PER_IMAGE;
    }
  }

  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    console.warn(
      `[openai-image] ${failed.length}/${ugc.length} composite(s) failed — those scenes fall back to the raw creator photo`,
    );
  }

  if (cost > 0) {
    await db.query('UPDATE runs SET total_cost_usd = total_cost_usd + $1 WHERE id = $2', [cost, runId]);
  }

  console.log(`[openai-image] ${map.size}/${ugc.length} composite(s) ready`);
  return map;
}

// ---------------------------------------------------------------------------
// End-card generation — gpt-image renders the branded 9:16 closing frame.
//
// Reproduces an approved design (backend/assets/end-card-reference.png) as the
// layout/branding template, drops in the run's real venue photo + the Headout
// logo, and bakes in the experience title + star rating. Used only for the 9:16
// render; 1:1/16:9 keep the React EndCard. Graceful: returns null (→ React
// EndCard fallback) when OPENAI_API_KEY is unset or generation fails.
// ---------------------------------------------------------------------------

// Local template assets. Resolved from backend/src/services/ at runtime.
const END_CARD_REFERENCE_PATH = path.resolve(__dirname, '../../assets/end-card-reference.png');
const HEADOUT_LOGO_PATH = path.resolve(__dirname, '../../../remotion/public/headout-logo.png');
const HEADOUT_PURPLE = '#7700FF';
// Aerial/overhead shots read poorly inside the end-card polygon — prefer a ground-level hero.
// (Mirrors the hero-photo heuristic in remotion-client.ts.)
const AERIAL_PATTERN = /aerial|panoramic from top|overhead|bird'?s?\s*eye|from above|drone|view from|roman forum and palatine/i;

/**
 * Faithfully shorten a long experience title into a punchy end-card label. Used only when the
 * script engine did not supply end_card.short_title. Keeps the leading landmark/experience name,
 * never invents wording.
 */
function shortenTitle(title: string): string {
  const trimmed = (title ?? '').trim();
  if (!trimmed) return 'Book your experience';
  // Cut at the first natural boundary (comma/colon/dash/pipe), then cap length.
  let short = trimmed.split(/[,:–—|]/)[0].trim();
  if (short.length > 34) short = `${short.slice(0, 31).trim()}…`;
  return short;
}

function buildEndCardPrompt(displayName: string, ratingText: string): string {
  return [
    'Reproduce the branded 9:16 vertical end-card design in the FIRST input image EXACTLY — same layout, proportions, and branding.',
    `Solid Headout purple background (${HEADOUT_PURPLE}).`,
    'TOP-LEFT: the Headout logo (use the SECOND input image — leaf/blimp icon + "headout" wordmark, in white). The logo MUST be present at the top.',
    'Below the logo: a large, bold, white experience title.',
    'Directly under the title: a gold star rating row (filled gold stars + the numeric rating).',
    'A large rounded-corner polygon panel (its top edge angled, like a soft shield/pentagon) containing a venue photo — use the THIRD input image as this photo, filling the panel; do not alter its content.',
    'Near the bottom: a white rounded pill button with dark bold text reading "Book now".',
    '',
    `Set the title text to exactly: "${displayName}"`,
    `Set the rating to gold stars followed by "${ratingText}".`,
    'The button text is exactly "Book now".',
    'Render every text string above crisply and correctly spelled. Keep all content within safe margins away from the edges. Do NOT add prices, dates, review counts, or any other text, UI elements, or watermarks.',
  ].join('\n');
}

/**
 * Generate the branded 9:16 end-card image and return its local PNG path (or null on any failure,
 * so the run falls back to the React EndCard). Saves to data/runs/{adId}/end_card.png.
 */
export async function generateEndCardImage(
  script: ScriptJson,
  facts: FactsJson,
  runId: number,
  adId: string,
): Promise<string | null> {
  if (!process.env.OPENAI_API_KEY) {
    console.warn('[openai-image] OPENAI_API_KEY not set — skipping end-card generation; using React EndCard');
    return null;
  }

  const hero = facts.photos.find((p) => !AERIAL_PATTERN.test(p.keyword) && !AERIAL_PATTERN.test(p.alt))
    ?? facts.photos[0];
  if (!hero?.url) {
    console.warn('[openai-image] No venue photo available — skipping end-card generation; using React EndCard');
    return null;
  }

  const displayName = script.end_card.short_title?.trim() || shortenTitle(facts.short_title ?? facts.title);
  const ratingText = facts.rating != null ? String(facts.rating) : script.end_card.rating_display;

  const stage = 'end_card_gen';
  const logId = await openStageLog(runId, adId, stage, { display_name: displayName, rating: ratingText });
  const t = Date.now();
  try {
    const [templateBuf, logoBuf, venueBuf] = await Promise.all([
      fs.readFile(END_CARD_REFERENCE_PATH),
      fs.readFile(HEADOUT_LOGO_PATH),
      fetchBuffer(hero.url),
    ]);
    const images = [
      await toFile(templateBuf, 'template.png', { type: 'image/png' }),
      await toFile(logoBuf, 'logo.png', { type: 'image/png' }),
      await toFile(venueBuf, 'venue.png', { type: 'image/png' }),
    ];

    const prompt = buildEndCardPrompt(displayName, ratingText);
    console.log(`[openai-image] Generating end card "${displayName}" (${ratingText}) via ${IMAGE_MODEL}`);

    const res = await getClient().images.edit({
      model: IMAGE_MODEL,
      image: images,
      prompt,
      size: IMAGE_SIZE,
      quality: 'high',
      n: 1,
    });

    const b64 = res.data?.[0]?.b64_json;
    if (!b64) throw new Error('gpt-image returned no image data for end card');

    const outPath = path.join(DATA_RUNS_DIR, adId, 'end_card.png');
    await fs.mkdir(path.dirname(outPath), { recursive: true });
    await fs.writeFile(outPath, Buffer.from(b64, 'base64'));

    await closeStageLog(logId, Date.now() - t, COST_PER_IMAGE, { path: outPath, display_name: displayName });
    await db.query('UPDATE runs SET total_cost_usd = total_cost_usd + $1 WHERE id = $2', [COST_PER_IMAGE, runId]);
    console.log(`[openai-image] End card ready → ${outPath}`);
    return outPath;
  } catch (err) {
    await failStageLog(logId, Date.now() - t, (err as Error).message);
    console.warn(`[openai-image] End-card generation failed (${(err as Error).message}) — using React EndCard`);
    return null;
  }
}
