import path from 'path';
import fs from 'fs/promises';
import { createWriteStream } from 'fs';
import https from 'https';
import http from 'http';
import { fal } from '@fal-ai/client';
import { db } from '../db';
import { DATA_RUNS_DIR } from '../paths';
import type {
  SceneJson,
  GlobalStyle,
  FactsJson,
  ScriptJson,
  VideoClipResult,
  VoSegmentResult,
} from '../types';

// ---------------------------------------------------------------------------
// Endpoints + costs
// ---------------------------------------------------------------------------

const ENDPOINT_REFERENCE = 'bytedance/seedance-2.0/fast/reference-to-video';
const ENDPOINT_IMAGE = 'bytedance/seedance-2.0/fast/image-to-video';

// Character (ugc_creator) scenes are generated with Kling V3 on fal instead of Seedance:
// image-to-video from the creator photo, plus a second lip-sync pass for talking-head
// scenes. Non-character scenes (b_roll / pov / experience_detail) stay on Seedance.
// NOTE: Kling image-to-video has no aspect_ratio param — output follows the start image,
// so CREATOR_PHOTO_URL must be 9:16 for 9:16 ads.
const KLING_I2V = 'fal-ai/kling-video/v3/pro/image-to-video';
const KLING_LIPSYNC = 'fal-ai/kling-video/lipsync/audio-to-video';
// Wan 2.5 (Alibaba) — tier-3 fallback for NON-talking shots when both Seedance and Kling fail.
// image_url + prompt; duration is a fixed '5' | '10' string; silent (no VO lip-sync). Output
// aspect follows the input image, but Remotion renders clips objectFit:cover → fills 9:16.
const WAN_I2V = 'fal-ai/wan-25-preview/image-to-video';
// Kling lip-sync accepts an input video of at most 10s — talking-head clips are clamped
// to this (vs Seedance's 15s cap).
const KLING_LIPSYNC_MAX_SEC = 10;

// Kling V3's `duration` is a string-literal union (3–15s). Coerce our integer seconds
// into a valid, in-range literal for the SDK's typed input.
type KlingDuration = '3' | '4' | '5' | '6' | '7' | '8' | '9' | '10' | '11' | '12' | '13' | '14' | '15';
const klingDuration = (n: number): KlingDuration =>
  String(Math.min(Math.max(Math.round(n), 3), 15)) as KlingDuration;

// $0.2419/sec — Seedance rate. Used as an approximation for Kling too; Kling pricing
// differs and lip-sync scenes make two calls. TODO: per-provider cost once confirmed.
const COST_PER_SEC = 0.2419;

// ---------------------------------------------------------------------------
// Init
// ---------------------------------------------------------------------------

fal.config({ credentials: process.env.FAL_KEY ?? '' });

// ---------------------------------------------------------------------------
// Audio upload — lip-sync scenes need the VO file as a CDN URL for fal.ai
// ---------------------------------------------------------------------------

async function uploadAudioToFal(localPath: string): Promise<string> {
  const buffer = await fs.readFile(localPath);
  const blob = new Blob([buffer], { type: 'audio/mpeg' });
  console.log(`[fal] Uploading VO segment to fal storage: ${path.basename(localPath)}`);
  const url = await fal.storage.upload(blob);
  console.log(`[fal] Audio upload complete → ${url}`);
  return url;
}

// ---------------------------------------------------------------------------
// Cinematic grade suffixes — appended per beat to reinforce the color/lighting
// brief without relying on Claude to write it into every visual_direction.
// ---------------------------------------------------------------------------

function beatGrade(beat: string, shotType: string): string {
  if (beat === 'hook') {
    return 'Harsh midday sun softened — no hard shadows on faces. Slight atmospheric haze in background. Sky slightly overexposed for a summer travel feel. Ground: warm concrete tones, not grey.';
  }
  if (beat === 'payoff') {
    return 'Golden hour light. Subtle organic lens flare — warm edge highlights kissing the subject. Warmth pushed to maximum natural — feels like a memory, not a photo.';
  }
  // body / any non-lip-sync shot or b-roll/pov/experience_detail
  if (shotType === 'b_roll' || shotType === 'pov' || shotType === 'experience_detail') {
    return 'Slow rack focus from foreground detail to background. Shallow depth of field. Colors slightly muted — desaturated greens, warm stone tones. Feels like a travel magazine, not a tourist snapshot.';
  }
  // body ugc_creator
  return 'Warm tungsten mixed with natural window light, shadows lifted never crushed. Mood: alive and excited, not dark. Moving handheld — natural micro-shake, not stabilised.';
}

// ---------------------------------------------------------------------------
// Prompt builders — one per routing path
// ---------------------------------------------------------------------------

/**
 * ugc_creator + lip_sync:true — creator speaks to camera, mouth synced to @Audio1.
 */
function buildLipSyncCreatorPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  imageUrls: string[],
  hasCreatorPhoto: boolean,
): string {
  const lines: string[] = [];

  if (hasCreatorPhoto) {
    lines.push(
      `@Image1 is the creator — maintain their exact appearance (face, hair, outfit, body type) throughout.`,
    );
    for (let i = 1; i < imageUrls.length; i++) {
      const idx = scene.photo_reference_indices[i - 1];
      const kw = facts.photos[idx]?.keyword ?? 'venue';
      lines.push(`@Image${i + 1} shows: ${kw}.`);
    }
  } else {
    for (let i = 0; i < imageUrls.length; i++) {
      const idx = scene.photo_reference_indices[i];
      const kw = facts.photos[idx]?.keyword ?? 'venue';
      lines.push(`@Image${i + 1} shows: ${kw}.`);
    }
  }
  lines.push(
    `@Audio1 is the creator's voiceover — lip-sync the creator's mouth to this audio exactly.`,
  );
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Creator: ${globalStyle.creator_description}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  lines.push(`Creator speaks directly to camera. Lip movements MUST match @Audio1.`);
  lines.push(
    'Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.',
  );
  lines.push(
    'All scenes share the same visual theme and color grade to cut together seamlessly.',
  );
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

/**
 * ugc_creator + lip_sync:false — creator present but reacting, not speaking.
 */
function buildReactionCreatorPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  imageUrls: string[],
  hasCreatorPhoto: boolean,
): string {
  const lines: string[] = [];

  if (hasCreatorPhoto) {
    lines.push(
      `@Image1 is the creator — maintain their exact appearance (face, hair, outfit, body type) throughout.`,
    );
    for (let i = 1; i < imageUrls.length; i++) {
      const idx = scene.photo_reference_indices[i - 1];
      const kw = facts.photos[idx]?.keyword ?? 'venue';
      lines.push(`@Image${i + 1} shows: ${kw}.`);
    }
  } else {
    for (let i = 0; i < imageUrls.length; i++) {
      const idx = scene.photo_reference_indices[i];
      const kw = facts.photos[idx]?.keyword ?? 'venue';
      lines.push(`@Image${i + 1} shows: ${kw}.`);
    }
  }
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Creator: ${globalStyle.creator_description}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  lines.push(
    'Creator is visible but NOT speaking. Natural authentic reactions only — genuine awe, wonder, walking.',
  );
  lines.push(
    'No winking, no exaggerated gestures, no theatrical expressions. Real person, real moment.',
  );
  lines.push(
    'Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.',
  );
  lines.push(
    'All scenes share the same visual theme and color grade to cut together seamlessly.',
  );
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

/**
 * b_roll — reference-to-video with 1–2 venue photos.
 * Each photo gets a proper @ImageN reference since all URLs are actually passed.
 */
function buildBrollPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  imageUrls: string[],
): string {
  const lines: string[] = [];
  for (let i = 0; i < imageUrls.length; i++) {
    const idx = scene.photo_reference_indices[i];
    const kw = facts.photos[idx]?.keyword ?? 'venue';
    lines.push(`@Image${i + 1} shows: ${kw}.`);
  }
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  lines.push('No person in frame. Cinematic footage only.');
  lines.push(
    'Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.',
  );
  lines.push(
    'All scenes share the same visual theme and color grade to cut together seamlessly.',
  );
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

/**
 * pov | experience_detail — image-to-video, single venue photo.
 */
function buildSingleShotPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  primaryIdx: number,
): string {
  const kw = facts.photos[primaryIdx]?.keyword ?? 'venue';
  const lines: string[] = [];
  lines.push(`@Image1 shows: ${kw}.`);
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  lines.push('No person in frame. Cinematic footage only.');
  lines.push(
    'Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.',
  );
  lines.push(
    'All scenes share the same visual theme and color grade to cut together seamlessly.',
  );
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

/**
 * Kling V3 character scene (ugc_creator). The creator photo is the `start_image`; the
 * venue photos are passed as Kling `elements` and referenced here as @Element1, @Element2…
 * Every element passed in the request MUST be named in the prompt or the model gets confused.
 */
function buildKlingCharacterPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  speaking: boolean,
  venueKeywords: string[],
): string {
  const lines: string[] = [];
  lines.push('The creator (from the start image) is the person in the video — keep their exact appearance throughout.');
  venueKeywords.forEach((kw, i) => {
    lines.push(`@Element${i + 1} shows: ${kw}. Place the creator naturally within this setting.`);
  });
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Creator: ${globalStyle.creator_description}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  if (speaking) {
    lines.push('Creator speaks directly to camera — natural mouth movement, warm authentic expression.');
  } else {
    lines.push(
      'Creator is visible but NOT speaking. Natural authentic reactions only — genuine awe, wonder, walking. No winking, no theatrical gestures.',
    );
  }
  lines.push('Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.');
  lines.push('All scenes share the same visual theme and color grade to cut together seamlessly.');
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// Imageless creator personas (Seedance path only)
// ---------------------------------------------------------------------------

/**
 * When the "Creator video model" is Seedance, we CANNOT feed a real-person photo (fal Seedance
 * returns 422 content_policy_violation for real-person likenesses). Instead the on-camera creator
 * is generated entirely from text: this map turns the selected persona (the same 8 personas used
 * across the platform) into a full physical description of a synthetic UGC creator. Kept in sync
 * with the persona → outfit/energy guide in script-engine.ts. Editable here without a DB change.
 */
const CREATOR_PERSONA_PROMPTS: Record<string, string> = {
  history_geeks:
    'A curious man in his early 30s, average build, wearing smart-casual explorer clothes (chinos and a light linen shirt), short tidy hair, calm and reverent energy, speaks thoughtfully.',
  art_culture_lovers:
    'A stylish woman in her late 20s, slim build, dressed in a tasteful minimal outfit with a scarf, elegant and observant, warm thoughtful expression.',
  first_timers:
    'A cheerful young woman in her mid-20s, casual practical tourist look (comfortable top, crossbody bag, sneakers), wide-eyed and excited energy.',
  couples:
    'A warm man in his early 30s on a relaxed date day, smart-casual outfit, joyful affectionate energy, occasionally glancing toward a partner just off camera.',
  solo_travellers:
    'An independent woman in her late 20s, lightweight casual adventure wear with a small daypack, confident and easygoing energy.',
  families:
    'A friendly parent in their mid-30s, comfortable practical outfit, warm inclusive and reassuring energy.',
  luxe_lovers:
    'A polished woman in her early 30s, elevated minimal outfit in neutral tones, effortlessly stylish and composed, subtle confident energy.',
  thrill_seekers:
    'An energetic man in his mid-20s, athletic adventure gear, bold high-energy presence with animated expressions.',
};

const DEFAULT_CREATOR_PROMPT =
  'A friendly, relatable traveller in their late 20s to early 30s, casual everyday outfit, warm and natural energy, speaks authentically to camera.';

/**
 * Seedance imageless creator prompt: the person comes from the persona text (NOT the photo-anchored
 * global_style.creator_description, which would contradict an imageless generation). Venue photos are
 * passed as @Image1..N so the real location stays on screen; the creator is placed within it.
 */
function buildSeedancePersonaCreatorPrompt(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  creatorPersonaPrompt: string,
  venueKeywords: string[],
  speaking: boolean,
): string {
  const lines: string[] = [];
  lines.push(`Create the on-camera creator from this description — keep them consistent throughout: ${creatorPersonaPrompt}`);
  venueKeywords.forEach((kw, i) => {
    lines.push(`@Image${i + 1} shows: ${kw}. Place the creator naturally within this real setting.`);
  });
  lines.push('');
  lines.push(`${globalStyle.aesthetic}.`);
  lines.push(`Location: ${facts.city} — ${facts.title}.`);
  if (speaking) {
    lines.push('The creator speaks directly to camera — natural mouth movement, warm authentic expression.');
  } else {
    lines.push(
      'The creator is visible but NOT speaking. Natural authentic reactions only — genuine awe, wonder, walking. No winking, no theatrical gestures.',
    );
  }
  lines.push('Do NOT embed any text, captions, subtitles, titles, or watermarks in the frame.');
  lines.push('All scenes share the same visual theme and color grade to cut together seamlessly.');
  lines.push('---');
  lines.push(scene.visual_direction);
  lines.push(beatGrade(scene.beat, scene.shot_type));
  return lines.join('\n');
}

// ---------------------------------------------------------------------------
// File download
// ---------------------------------------------------------------------------

async function downloadFile(url: string, localPath: string): Promise<void> {
  await fs.mkdir(path.dirname(localPath), { recursive: true });

  return new Promise((resolve, reject) => {
    const file = createWriteStream(localPath);
    const transport = url.startsWith('https') ? https : http;

    transport
      .get(url, (response) => {
        const status = response.statusCode ?? 0;
        // Follow redirects (301/302/303/307/308)
        if (status >= 300 && status < 400 && response.headers.location) {
          file.close();
          downloadFile(response.headers.location, localPath).then(resolve).catch(reject);
          return;
        }
        if (status >= 400) {
          file.close();
          fs.unlink(localPath).catch(() => {});
          reject(new Error(`Download failed: HTTP ${status} for ${url}`));
          return;
        }
        response.pipe(file);
        file.on('finish', () => {
          file.close();
          resolve();
        });
      })
      .on('error', async (err) => {
        await fs.unlink(localPath).catch(() => {});
        reject(err);
      });
  });
}

// ---------------------------------------------------------------------------
// Single-scene generation
// ---------------------------------------------------------------------------

/**
 * Seedance creator scene (chosen via the "Creator video model" form dropdown). IMAGELESS of the
 * person: fal Seedance blocks real-person likenesses, so we feed ONLY the venue photos as reference
 * and generate the on-camera creator from the persona text prompt. Seedance drives lip-sync natively
 * from `audio_urls` in one call — no 10s cap and no second pass, unlike Kling.
 */
async function generateSeedanceCreatorClip(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  creatorPersonaPrompt: string,
  localPath: string,
  adId: string,
  clipDurationSec: number,
  voSegmentPath?: string,
): Promise<VideoClipResult> {
  // Venue photos only — NO person image (that is what trips Seedance's content policy).
  const venueRefs = scene.photo_reference_indices
    .map((idx) => ({ url: facts.photos[idx]?.url, keyword: facts.photos[idx]?.keyword ?? 'venue' }))
    .filter((r): r is { url: string; keyword: string } => Boolean(r.url));
  const imageUrls = venueRefs.map((r) => r.url);
  if (imageUrls.length === 0) {
    throw new Error(
      `Scene ${scene.scene_id}: no venue photos available for imageless seedance ugc_creator`,
    );
  }

  const isLipSync = Boolean(scene.lip_sync && voSegmentPath);

  const prompt = buildSeedancePersonaCreatorPrompt(
    scene, globalStyle, facts, creatorPersonaPrompt, venueRefs.map((r) => r.keyword), isLipSync,
  );

  console.log(
    `[fal] Scene ${scene.scene_id} (ugc_creator, ${isLipSync ? 'lip_sync' : 'reaction'}) → Seedance reference-to-video (imageless persona) | ${imageUrls.length} venue image(s)${isLipSync ? ' + audio' : ''} | ${clipDurationSec}s`,
  );

  const audioUrls = isLipSync ? [await uploadAudioToFal(voSegmentPath!)] : undefined;

  let result: { data: { video: { url: string } } };
  try {
    result = (await fal.subscribe(ENDPOINT_REFERENCE, {
      input: {
        prompt,
        image_urls: imageUrls,
        resolution: '720p',
        duration: String(clipDurationSec),
        aspect_ratio: '9:16',
        generate_audio: isLipSync, // Seedance uses this to drive lip-sync from audio_urls
        bitrate_mode: 'standard',
        end_user_id: 'mintads-headout',
        ...(audioUrls ? { audio_urls: audioUrls } : {}),
      },
      logs: true,
      onQueueUpdate: (update) => {
        if (update.status === 'IN_PROGRESS') {
          process.stdout.write(`\r[fal] Scene ${scene.scene_id} (seedance creator): in progress...`);
        }
      },
    })) as typeof result;
  } catch (err) {
    // No inline fallback — generateClip's model chain advances to the next tier on any failure.
    throw err;
  }

  const videoUrl = result.data?.video?.url;
  if (!videoUrl) throw new Error(`Scene ${scene.scene_id}: Seedance returned no video URL`);
  await downloadFile(videoUrl, localPath);
  const stats = await fs.stat(localPath);
  if (stats.size === 0) throw new Error(`Scene ${scene.scene_id}: downloaded clip is 0 bytes`);

  return {
    scene_id: scene.scene_id,
    beat: scene.beat,
    shot_type: scene.shot_type,
    file_path: localPath,
    remote_url: videoUrl,
    duration_sec: clipDurationSec,
    model_used: 'seedance',
  };
}

// ---------------------------------------------------------------------------
// Per-model clip generators — each is one tier of the fallback chain in
// generateClip. Each returns a finished VideoClipResult or throws; the chain
// tries them in order and advances on any error.
// ---------------------------------------------------------------------------

/** Download the produced clip, validate it, and shape the VideoClipResult (tags which model won). */
async function finalizeClip(
  scene: SceneJson,
  videoUrl: string | undefined,
  localPath: string,
  durationSec: number,
  modelUsed: string,
): Promise<VideoClipResult> {
  if (!videoUrl) throw new Error(`Scene ${scene.scene_id}: ${modelUsed} returned no video URL`);
  await downloadFile(videoUrl, localPath);
  const stats = await fs.stat(localPath);
  if (stats.size === 0) throw new Error(`Scene ${scene.scene_id}: ${modelUsed} clip is 0 bytes`);
  return {
    scene_id: scene.scene_id,
    beat: scene.beat,
    shot_type: scene.shot_type,
    file_path: localPath,
    remote_url: videoUrl,
    duration_sec: durationSec,
    model_used: modelUsed,
  };
}

/** Tier: Seedance reference-to-video for b_roll (1–2 venue photos). */
async function generateSeedanceBrollClip(
  scene: SceneJson, globalStyle: GlobalStyle, facts: FactsJson, clipDurationSec: number, localPath: string,
): Promise<VideoClipResult> {
  const venueUrls = scene.photo_reference_indices
    .map((idx) => facts.photos[idx]?.url)
    .filter((u): u is string => Boolean(u));
  if (venueUrls.length === 0) throw new Error(`Scene ${scene.scene_id}: no venue photos for b_roll`);
  const prompt = buildBrollPrompt(scene, globalStyle, facts, venueUrls);
  console.log(`[fal] Scene ${scene.scene_id} (b_roll) → Seedance reference-to-video | ${venueUrls.length} image(s) | ${clipDurationSec}s`);
  const result = (await fal.subscribe(ENDPOINT_REFERENCE, {
    input: {
      prompt, image_urls: venueUrls, resolution: '720p', duration: String(clipDurationSec),
      aspect_ratio: '9:16', generate_audio: false, bitrate_mode: 'standard', end_user_id: 'mintads-headout',
    },
    logs: true,
    onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (b_roll seedance): in progress...`); },
  })) as { data: { video: { url: string } } };
  return finalizeClip(scene, result.data?.video?.url, localPath, clipDurationSec, 'seedance');
}

/** Tier: Seedance image-to-video for pov / experience_detail (single venue photo). */
async function generateSeedanceImageClip(
  scene: SceneJson, globalStyle: GlobalStyle, facts: FactsJson, clipDurationSec: number, localPath: string,
): Promise<VideoClipResult> {
  const primaryIdx = scene.photo_reference_indices[0] ?? 0;
  const imageUrl = facts.photos[primaryIdx]?.url ?? facts.photos[0]?.url;
  if (!imageUrl) throw new Error(`Scene ${scene.scene_id}: no venue photo available`);
  const prompt = buildSingleShotPrompt(scene, globalStyle, facts, primaryIdx);
  console.log(`[fal] Scene ${scene.scene_id} (${scene.shot_type}) → Seedance image-to-video | 1 image | ${clipDurationSec}s`);
  const result = (await fal.subscribe(ENDPOINT_IMAGE, {
    input: {
      prompt, image_url: imageUrl, resolution: '720p', duration: String(clipDurationSec),
      aspect_ratio: '9:16', generate_audio: false, bitrate_mode: 'standard',
    },
    logs: true,
    onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (seedance i2v): in progress...`); },
  })) as { data: { video: { url: string } } };
  return finalizeClip(scene, result.data?.video?.url, localPath, clipDurationSec, 'seedance');
}

/**
 * Tier: Kling V3 creator scene. The composite (else raw creator photo) is the start image;
 * talking-head scenes get the 2-step lip-sync pass (capped at KLING_LIPSYNC_MAX_SEC).
 */
async function generateKlingCreatorClip(
  scene: SceneJson, globalStyle: GlobalStyle, facts: FactsJson,
  creatorPhotoUrl: string | null, compositeUrl: string | null,
  voSegmentPath: string | undefined, voDurationSec: number | undefined,
  clipDurationSec: number, localPath: string,
): Promise<VideoClipResult> {
  const startImageUrl = compositeUrl ?? creatorPhotoUrl;
  if (!startImageUrl) throw new Error(`Scene ${scene.scene_id}: Kling creator needs a composite or CREATOR_PHOTO_URL`);
  const usingComposite = Boolean(compositeUrl);
  const venueRefs = usingComposite
    ? []
    : scene.photo_reference_indices
        .map((idx) => ({ url: facts.photos[idx]?.url, keyword: facts.photos[idx]?.keyword ?? 'venue' }))
        .filter((r): r is { url: string; keyword: string } => Boolean(r.url));
  const venueElements = venueRefs.map((r) => ({ frontal_image_url: r.url, reference_image_urls: [r.url] }));
  const venueKeywords = venueRefs.map((r) => r.keyword);

  if (scene.lip_sync && voSegmentPath) {
    const lipDur = Math.min(clipDurationSec, KLING_LIPSYNC_MAX_SEC);
    if (voDurationSec && voDurationSec > KLING_LIPSYNC_MAX_SEC) {
      console.warn(`[fal] Scene ${scene.scene_id}: VO is ${voDurationSec.toFixed(1)}s but Kling lip-sync caps at ${KLING_LIPSYNC_MAX_SEC}s — clip truncated to ${lipDur}s`);
    }
    const prompt = buildKlingCharacterPrompt(scene, globalStyle, facts, true, venueKeywords);
    console.log(`[fal] Scene ${scene.scene_id} (ugc_creator, lip_sync) → Kling v3 i2v + lipsync | ${lipDur}s`);
    const base = (await fal.subscribe(KLING_I2V, {
      input: { prompt, start_image_url: startImageUrl, duration: klingDuration(lipDur), generate_audio: false, elements: venueElements },
      logs: true,
      onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (kling base): in progress...`); },
    })) as { data: { video: { url: string } } };
    const baseUrl = base.data?.video?.url;
    if (!baseUrl) throw new Error(`Scene ${scene.scene_id}: Kling base clip returned no video URL`);
    const audioUrl = await uploadAudioToFal(voSegmentPath);
    console.log(`\n[fal] Scene ${scene.scene_id}: lip-syncing to VO...`);
    const result = (await fal.subscribe(KLING_LIPSYNC, {
      input: { video_url: baseUrl, audio_url: audioUrl },
      logs: true,
      onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (kling lipsync): in progress...`); },
    })) as { data: { video: { url: string } } };
    return finalizeClip(scene, result.data?.video?.url, localPath, lipDur, 'kling');
  }

  const prompt = buildKlingCharacterPrompt(scene, globalStyle, facts, false, venueKeywords);
  console.log(`[fal] Scene ${scene.scene_id} (ugc_creator, reaction) → Kling v3 i2v | ${clipDurationSec}s`);
  const result = (await fal.subscribe(KLING_I2V, {
    input: { prompt, start_image_url: startImageUrl, duration: klingDuration(clipDurationSec), generate_audio: false, elements: venueElements },
    logs: true,
    onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (kling reaction): in progress...`); },
  })) as { data: { video: { url: string } } };
  return finalizeClip(scene, result.data?.video?.url, localPath, clipDurationSec, 'kling');
}

/**
 * Tier: Kling V3 image-to-video animating a single venue photo (no person). Fallback for
 * non-creator shots — Kling does NOT block real people, so it rescues Seedance's 422s.
 */
async function generateKlingVenueClip(
  scene: SceneJson, globalStyle: GlobalStyle, facts: FactsJson, venuePhotoUrl: string, clipDurationSec: number, localPath: string,
): Promise<VideoClipResult> {
  const primaryIdx = scene.photo_reference_indices[0] ?? 0;
  const prompt = buildSingleShotPrompt(scene, globalStyle, facts, primaryIdx);
  console.log(`[fal] Scene ${scene.scene_id} (${scene.shot_type}) → Kling v3 i2v (venue photo) | ${clipDurationSec}s`);
  const result = (await fal.subscribe(KLING_I2V, {
    input: { prompt, start_image_url: venuePhotoUrl, duration: klingDuration(clipDurationSec), generate_audio: false },
    logs: true,
    onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (kling venue): in progress...`); },
  })) as { data: { video: { url: string } } };
  return finalizeClip(scene, result.data?.video?.url, localPath, clipDurationSec, 'kling');
}

/**
 * Tier: Wan 2.5 image-to-video — final fallback for NON-talking shots. Duration is fixed to
 * 5s or 10s and the clip is silent (the ElevenLabs VO plays on Remotion's separate track).
 */
async function generateWanClip(
  scene: SceneJson, globalStyle: GlobalStyle, facts: FactsJson, imageUrl: string, clipDurationSec: number, localPath: string,
): Promise<VideoClipResult> {
  const primaryIdx = scene.photo_reference_indices[0] ?? 0;
  const prompt = buildSingleShotPrompt(scene, globalStyle, facts, primaryIdx);
  const wanDuration = clipDurationSec <= 5 ? '5' : '10';
  console.log(`[fal] Scene ${scene.scene_id} (${scene.shot_type}) → Wan 2.5 i2v | ${wanDuration}s`);
  const result = (await fal.subscribe(WAN_I2V, {
    input: { prompt, image_url: imageUrl, duration: wanDuration, resolution: '720p' },
    logs: true,
    onQueueUpdate: (u) => { if (u.status === 'IN_PROGRESS') process.stdout.write(`\r[fal] Scene ${scene.scene_id} (wan): in progress...`); },
  })) as { data: { video: { url: string } } };
  return finalizeClip(scene, result.data?.video?.url, localPath, Number(wanDuration), 'wan');
}

async function generateClip(
  scene: SceneJson,
  globalStyle: GlobalStyle,
  facts: FactsJson,
  creatorPhotoUrl: string | null,
  adId: string,
  voSegmentPath?: string,  // local MP3 path — provided for lip_sync: true scenes
  voDurationSec?: number,  // actual ElevenLabs output duration — drives clip length for all scenes
  compositeUrl?: string,   // pre-generated creator-in-venue start image (gpt-image-2); preferred over the raw creator photo
  creatorModel: 'seedance' | 'kling' = 'kling', // which model animates this ugc_creator scene
  creatorPersonaPrompt: string = DEFAULT_CREATOR_PROMPT, // persona → synthetic-creator description (Seedance imageless path only)
): Promise<VideoClipResult> {
  // Audio is the master clock. Use the actual VO duration (ceil'd to the nearest
  // integer second fal.ai accepts) instead of Claude's target. This guarantees
  // the clip is always exactly as long as the audio, eliminating overlap in Remotion.
  // fal.ai hard cap is 15s. Clamp so an overlong VO never causes Unprocessable Entity.
  const clipDurationSec = voDurationSec ? Math.min(Math.max(Math.ceil(voDurationSec), 4), 15) : scene.duration_sec;
  const localPath = path.join(
    DATA_RUNS_DIR,
    adId,
    'clips',
    `clip_${String(scene.scene_id).padStart(3, '0')}.mp4`,
  );
  const venuePhoto = facts.photos[scene.photo_reference_indices[0] ?? 0]?.url ?? facts.photos[0]?.url ?? null;

  // Ordered model fallback chain: try each tier until one succeeds; advance on ANY error.
  // Talking (lip-sync) scenes never include Wan — it can't lip-sync to the ElevenLabs VO.
  const attempts: Array<{ model: string; run: () => Promise<VideoClipResult> }> = [];

  if (scene.shot_type === 'ugc_creator') {
    const seedance = {
      model: 'seedance',
      run: () => generateSeedanceCreatorClip(scene, globalStyle, facts, creatorPersonaPrompt, localPath, adId, clipDurationSec, voSegmentPath),
    };
    const kling = {
      model: 'kling',
      run: () => generateKlingCreatorClip(scene, globalStyle, facts, creatorPhotoUrl, compositeUrl ?? null, voSegmentPath, voDurationSec, clipDurationSec, localPath),
    };
    // Primary follows the "Creator video model" dropdown; the other model is tier 2.
    if (creatorModel === 'seedance') attempts.push(seedance, kling);
    else attempts.push(kling, seedance);
    // Wan tier 3 — reaction (non-talking) creator scenes only.
    if (!scene.lip_sync) {
      const wanImg = compositeUrl ?? creatorPhotoUrl ?? venuePhoto;
      if (wanImg) attempts.push({ model: 'wan', run: () => generateWanClip(scene, globalStyle, facts, wanImg, clipDurationSec, localPath) });
    }
  } else if (scene.shot_type === 'b_roll') {
    attempts.push({ model: 'seedance', run: () => generateSeedanceBrollClip(scene, globalStyle, facts, clipDurationSec, localPath) });
    if (venuePhoto) {
      attempts.push({ model: 'kling', run: () => generateKlingVenueClip(scene, globalStyle, facts, venuePhoto, clipDurationSec, localPath) });
      attempts.push({ model: 'wan', run: () => generateWanClip(scene, globalStyle, facts, venuePhoto, clipDurationSec, localPath) });
    }
  } else {
    // pov | experience_detail
    attempts.push({ model: 'seedance', run: () => generateSeedanceImageClip(scene, globalStyle, facts, clipDurationSec, localPath) });
    if (venuePhoto) {
      attempts.push({ model: 'kling', run: () => generateKlingVenueClip(scene, globalStyle, facts, venuePhoto, clipDurationSec, localPath) });
      attempts.push({ model: 'wan', run: () => generateWanClip(scene, globalStyle, facts, venuePhoto, clipDurationSec, localPath) });
    }
  }

  let lastErr: unknown;
  for (let i = 0; i < attempts.length; i++) {
    try {
      const clip = await attempts[i].run();
      if (i > 0) console.log(`[fal] Scene ${scene.scene_id}: recovered on tier ${i + 1} via ${attempts[i].model}`);
      return clip;
    } catch (err) {
      lastErr = err;
      const next = i < attempts.length - 1 ? ` — trying ${attempts[i + 1].model}` : '';
      console.warn(`[fal] Scene ${scene.scene_id}: ${attempts[i].model} failed (${(err as Error).message})${next}`);
    }
  }
  throw lastErr instanceof Error ? lastErr : new Error(`Scene ${scene.scene_id}: all video models failed`);
}

// ---------------------------------------------------------------------------
// DB stage log helpers
// ---------------------------------------------------------------------------

async function openStageLog(
  runId: number,
  adId: string,
  stage: string,
  params: object,
): Promise<number> {
  const res = await db.query(
    `INSERT INTO stage_logs (run_id, ad_id, stage, status, service, cost_usd, params)
     VALUES ($1, $2, $3, 'in_progress', 'fal_seedance', 0, $4)
     RETURNING id`,
    [runId, adId, stage, JSON.stringify(params)],
  );
  return res.rows[0].id as number;
}

async function closeStageLog(
  logId: number,
  durationMs: number,
  costUsd: number,
  result: object,
): Promise<void> {
  await db.query(
    `UPDATE stage_logs
     SET status='completed', completed_at=NOW(), duration_ms=$1, cost_usd=$2, result=$3
     WHERE id=$4`,
    [durationMs, costUsd, JSON.stringify(result), logId],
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
// Public API
// ---------------------------------------------------------------------------

/**
 * Generate video clips for a given set of scenes in parallel.
 *
 * Used by the orchestrator in two waves:
 *  - Wave 1: non-lip-sync scenes (voSegments omitted) — runs parallel with audio gen
 *  - Wave 2: lip-sync scenes (voSegments provided) — runs after audio gen completes
 *
 * @param scenes  The scenes to generate (pre-filtered: non-cta, and either lip_sync or not)
 * @param script  Full script (for global_style)
 * @param facts   Experience facts (for photo URLs + metadata)
 * @param runId   DB run ID for stage logging
 * @param adId    Ad ID string for filesystem paths + stage logging
 * @param voSegments  Optional VO segment results keyed by scene_id — required for lip-sync scenes
 * @param startImages Optional map of scene_id → composite start-image URL (gpt-image-2) for ugc_creator scenes
 */
export async function generateVideoClips(
  scenes: SceneJson[],
  script: ScriptJson,
  facts: FactsJson,
  runId: number,
  adId: string,
  voSegments?: VoSegmentResult[],
  startImages?: Map<number, string>,
  creatorModel: 'seedance' | 'kling' = 'kling',
): Promise<VideoClipResult[]> {
  const creatorPhotoUrl = process.env.CREATOR_PHOTO_URL?.trim() || null;
  // Seedance imageless path: map the selected persona → a synthetic-creator description.
  const creatorPersonaPrompt =
    CREATOR_PERSONA_PROMPTS[script.metadata.persona] ?? DEFAULT_CREATOR_PROMPT;
  const voMap = new Map((voSegments ?? []).map((v) => [v.scene_id, v]));

  const results = await Promise.allSettled(
    scenes.map(async (scene) => {
      const stage = `video_gen_scene_${scene.scene_id}`;
      const logId = await openStageLog(runId, adId, stage, {
        scene_id: scene.scene_id,
        beat: scene.beat,
        shot_type: scene.shot_type,
        lip_sync: scene.lip_sync,
        duration_sec: scene.duration_sec,
        endpoint:
          scene.shot_type === 'ugc_creator'
            ? creatorModel === 'seedance'
              ? scene.lip_sync
                ? 'seedance-creator+lipsync'
                : 'seedance-creator'
              : scene.lip_sync
                ? 'kling-v3+lipsync'
                : 'kling-v3'
            : scene.shot_type === 'b_roll'
              ? 'seedance-reference'
              : 'seedance-image',
      });
      const t = Date.now();

      const voSegment = voMap.get(scene.scene_id);
      const voSegmentPath = scene.lip_sync ? voSegment?.file_path : undefined;
      // Pass actual VO duration to ALL scenes — audio is master clock regardless of shot type
      const voDurationSec = voSegment?.duration_sec;

      const compositeUrl = startImages?.get(scene.scene_id);

      const attempt = async () =>
        generateClip(
          scene,
          script.video_script.global_style,
          facts,
          creatorPhotoUrl,
          adId,
          voSegmentPath,
          voDurationSec,
          compositeUrl,
          creatorModel,
          creatorPersonaPrompt,
        );

      try {
        const clip = await attempt();
        const cost = clip.duration_sec * COST_PER_SEC;
        await closeStageLog(logId, Date.now() - t, cost, {
          file_path: clip.file_path,
          remote_url: clip.remote_url,
          duration_sec: clip.duration_sec,
          model_used: clip.model_used, // actual model that produced the clip (may be a fallback tier)
        });
        return clip;
      } catch (firstErr) {
        console.warn(
          `[fal] Scene ${scene.scene_id} failed (attempt 1): ${(firstErr as Error).message} — retrying`,
        );
        try {
          const clip = await attempt();
          const cost = clip.duration_sec * COST_PER_SEC;
          await closeStageLog(logId, Date.now() - t, cost, {
            file_path: clip.file_path,
            remote_url: clip.remote_url,
            duration_sec: clip.duration_sec,
            model_used: clip.model_used,
            retried: true,
          });
          return clip;
        } catch (retryErr) {
          await failStageLog(logId, Date.now() - t, (retryErr as Error).message);
          throw retryErr;
        }
      }
    }),
  );

  const clips = results
    .filter((r): r is PromiseFulfilledResult<VideoClipResult> => r.status === 'fulfilled')
    .map((r) => r.value);

  const failed = results.filter((r) => r.status === 'rejected');
  if (failed.length > 0) {
    console.warn(`[fal] ${failed.length}/${scenes.length} scenes failed`);
  }

  if (clips.length === 0) {
    throw new Error('All video generation calls failed — no clips produced');
  }

  // Accumulate cost on the run record
  const totalCost = clips.reduce((sum, c) => sum + c.duration_sec * COST_PER_SEC, 0);
  await db.query('UPDATE runs SET total_cost_usd = total_cost_usd + $1 WHERE id = $2', [
    totalCost,
    runId,
  ]);

  return clips.sort((a, b) => a.scene_id - b.scene_id);
}

/**
 * Convenience wrapper: generate all non-cta scenes in a single parallel batch
 * WITHOUT lip-sync audio references. Suitable for non-lip-sync-only scripts or
 * test scripts. The orchestrator should use the two-wave generateVideoClips()
 * approach instead when lip_sync scenes are present.
 */
export async function generateAllVideoClips(
  script: ScriptJson,
  facts: FactsJson,
  runId: number,
  adId: string,
): Promise<VideoClipResult[]> {
  const contentScenes = script.video_script.scenes.filter((s) => s.beat !== 'cta');
  const creatorPhotoUrl = process.env.CREATOR_PHOTO_URL?.trim() || null;

  const lipSyncCount = contentScenes.filter((s) => s.lip_sync).length;
  if (lipSyncCount > 0) {
    console.warn(
      `[fal] generateAllVideoClips: ${lipSyncCount} lip_sync scene(s) will be generated WITHOUT audio — use generateVideoClips() with voSegments for proper lip-sync`,
    );
  }

  console.log(
    `[fal] Generating ${contentScenes.length} clips in parallel (creator photo: ${creatorPhotoUrl ? 'yes' : 'no'})`,
  );

  return generateVideoClips(contentScenes, script, facts, runId, adId);
}
