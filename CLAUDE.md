# MintAds

Experience ID → UGC-style video ads. TypeScript monorepo: Express backend, React+Vite
frontend, Remotion assembly. Full specs in `docs/`.

## ⚠️ Maintaining this file (read first)

This CLAUDE.md is the single source of truth for any agent working on MintAds — it is loaded
into context automatically. **Whenever you make a major decision, update the relevant section
here in the same change.** Major = adding/swapping a provider or model, adding/reordering a
pipeline stage, changing scene→model routing, or discovering a hard constraint (API limit,
content policy, required/forbidden param). Record the **why**, not just the what (e.g. "creator
scenes use Kling because Seedance blocks real-person likenesses"). Prune stale guidance rather
than appending; keep it concise and accurate.

## Structure

```
backend/src/
  routes/            # generate, status, output, config, runs, reassemble
  services/          # headout-client, claude-client, openai-image-client, fal-client,
                     #   elevenlabs-client, remotion-client
  orchestrator.ts    # pipeline runner (fire-and-forget async per run)
  script-engine.ts   # Claude call + claim validator + 1 retry
  db.ts              # raw pg, no ORM
  paths.ts           # DATA_RUNS_DIR resolution
  types.ts           # shared types across all stages
frontend/src/pages/  # Generate, Progress, Output, History
remotion/src/        # AdComposition.tsx, EndCard.tsx, index.ts
scripts/             # schema.sql, seed.sql
data/runs/{adId}/    # gitignored per-run artifacts:
                     #   facts.json, script.json, claim_report.json, cost_breakdown.json,
                     #   start_images/scene_NNN.png, vo_NNN.mp3, clips/clip_NNN.mp4,
                     #   end_card.png (9:16 gpt-image end frame), output/
```

Cost is **not** a separate module — each service records cost inline into `stage_logs`, and the
orchestrator rolls it up (`SUM(cost_usd)`) into `runs.total_cost_usd` in `exportAndFinalize`.

## Dev Setup

```bash
docker-compose up -d          # Postgres on localhost:5432 (auto-runs schema + seed)
cp .env.example .env          # then fill the keys below
cd backend && npm run dev     # port 3000 (ts-node-dev --respawn)
cd frontend && npm run dev    # port 5173 (Vite)
```

`.env` keys: `DATABASE_URL`, `ANTHROPIC_API_KEY`, `OPENAI_API_KEY`, `FAL_KEY`,
`CREATOR_PHOTO_URL` (**must be 9:16** — see Kling gotcha), `ELEVENLABS_API_KEY`,
`ELEVENLABS_VOICE_ID`, `PORT`, `DATA_DIR`. DB: `postgresql://mintads:mintads_dev@localhost:5432/mintads`.

> ts-node-dev reloads on `.ts` saves but **not** on `.env` changes — restart the backend after
> editing `.env`. Editing a `.ts` mid-run respawns the server and kills any in-flight generation.

## Pipeline

```
POST /api/generate  (fire-and-forget; frontend polls GET /api/status/:ad_id every 2s)
  → Content Ingestion   Headout API → facts.json                              [headout-client]
  → Script Engine       Claude → script.json + claim validator, 1 retry       [script-engine]
  → Start Images + Audio  (run in parallel):
      • gpt-image-2 composites for ugc_creator scenes                          [openai-image-client]
      • ElevenLabs TTS VO segments                                            [elevenlabs-client]
  → Video Engine        per-scene, parallel                                    [fal-client]
  → Assembly            Remotion renderMedia per aspect ratio                  [remotion-client]
  → Export              save assets, finalize DB
```

**Video is master-clocked by audio:** each clip's duration = `ceil(VO duration)` clamped to
`[4,15]s` (Kling lip-sync re-clamps to ≤10s). Non-cta scenes only; the end card is not a generated
video clip — for **9:16** it's a gpt-image-rendered still (see End card below), and for other
aspects a Remotion React component (`EndCard.tsx`).

**Background-music mixing:** the script engine emits a per-scene ducking plan
(`global_style.background_music_volume`, one float per non-cta scene). `remotion-client.ts` scales
each by `MUSIC_MASTER_GAIN` (0.5 — the global "music under dialogue" cut) and passes it as each
clip's `musicVolume`; `AdComposition.tsx` applies it via a per-frame `volume` callback on the BGM
`<Audio>`. VO plays at `1.0`. To make music louder/quieter overall, change `MUSIC_MASTER_GAIN`.

## Video Engine — scene → model routing (the important part)

All video generation is on **fal.ai** (`@fal-ai/client`, `FAL_KEY`). Two model families:

| Scene `shot_type` | Model | Flow |
|---|---|---|
| `ugc_creator` (the person) | **Kling V3** (default) or **Seedance 2.0** (imageless persona) | routed by `creator_model`, see below |
| `b_roll` | **Seedance 2.0** (`bytedance/seedance-2.0/fast/reference-to-video`) | 1–2 venue photos |
| `pov` / `experience_detail` | **Seedance 2.0** (`bytedance/seedance-2.0/fast/image-to-video`) | single venue photo |

**Per-scene model fallback chain (`generateClip`).** Each scene tries an ordered list of models and
advances to the next on **any** error (not just 403) — so a failed clip is rescued instead of
dropped. Kling and Wan do NOT block real people, so they rescue Seedance's `422` content-policy
failures on venue photos containing crowds/performers. The winning model is recorded in the scene's
`stage_logs.result.model_used`.

| Scene | Tier 1 | Tier 2 | Tier 3 |
|---|---|---|---|
| `b_roll` | Seedance reference-to-video | Kling v3 i2v (venue photo) | Wan 2.5 i2v (venue photo) |
| `pov` / `experience_detail` | Seedance image-to-video | Kling v3 i2v (venue photo) | Wan 2.5 i2v (venue photo) |
| `ugc_creator`, reaction | primary per `creator_model` | the other of Seedance/Kling | Wan 2.5 i2v |
| `ugc_creator`, **lip-sync** | primary per `creator_model` | the other of Seedance/Kling | — (no tier 3) |

- **Talking (lip-sync) scenes never reach Wan** — Wan 2.5 (`fal-ai/wan-25-preview/image-to-video`)
  can't lip-sync to the ElevenLabs VO (it's silent for us) and its duration is fixed to **5s or 10s**.
  Wan output aspect follows the input image, but Remotion renders clips `objectFit:cover` → fills 9:16.
- Non-creator tiers 2/3 animate a single **venue photo** as the start/first frame.
- Cost is still approximated at `COST_PER_SEC` (Seedance rate) for all tiers — TODO: per-model rates
  (Wan/Kling pricing unconfirmed). Wan only runs when both Seedance AND Kling fail, so it's rare.

The `creator_model` form field ('kling' default | 'seedance') routes creator scenes:

**Creator scenes — Kling (default, `fal-ai/kling-video/v3/pro/image-to-video`):**
- Start frame = a **gpt-image-2 composite** (creator placed in the venue) when available,
  else the raw `CREATOR_PHOTO_URL`. Passed as Kling `start_image_url`.
- `lip_sync` scenes are a **2-step chain**: Kling image-to-video → `fal-ai/kling-video/lipsync/
  audio-to-video` (feeds the ElevenLabs VO as `audio_url`).
- Reaction (non-lip-sync) scenes are a single Kling image-to-video call.

**Creator scenes — Seedance (imageless, `bytedance/seedance-2.0/fast/reference-to-video`):**
- **No person image is sent** (Seedance blocks real-person likenesses — see constraints). The
  on-camera creator is generated from a text prompt selected by the run's **persona**
  (`CREATOR_PERSONA_PROMPTS` map in `fal-client.ts`, keyed by the 8 persona ids). Only the
  **venue photos** are passed as `image_urls` (`@Image1..N`) to keep the real location on screen.
- Lip-sync is native (one call): ElevenLabs VO passed as `audio_urls` + `generate_audio:true`.
- The gpt-image-2 composite is **skipped** for Seedance runs (orchestrator), since no start image
  is used — saves the OpenAI cost.
- Tradeoff: with no reference face, the creator's face is regenerated per scene, so cross-scene
  facial consistency is approximate (outfit/energy/type stay consistent via the shared prompt).

**gpt-image-2 composite step** (`openai-image-client.ts`, **Kling creator scenes only**):
- `/v1/images/edits` with the creator photo + that scene's venue photos as `image[]`.
- Saved to `start_images/scene_NNN.png`, cropped to 9:16 via ffmpeg, uploaded to fal storage.
- Fails gracefully: if `OPENAI_API_KEY` is unset or a composite errors, the scene falls back to
  the raw creator photo (run still proceeds).

**End card** (`generateEndCardImage` in `openai-image-client.ts`, **9:16 only**):
- The closing frame is a **gpt-image-2 render** of an approved branded design. Inputs to
  `images.edit`: the design template (`backend/assets/end-card-reference.png`), the Headout logo
  (`remotion/public/headout-logo.png`), and the run's real venue hero photo — plus a prompt that
  bakes in the experience title + star rating and keeps the "Book now" pill.
- **Title** = `script.end_card.short_title` (Claude authors a faithful ≤~30-char name; never
  overstates) with a code fallback (`shortenTitle` over `facts.title`).
- Output is 1024×1536 (2:3 — gpt-image's portrait max), saved to `data/runs/{adId}/end_card.png`,
  **not cropped**. Remotion contains it on a Headout-purple background inside the 1080×1920 frame,
  so the design's own purple blends the top/bottom bars (no clipping). Gated to 9:16 in
  `remotion-client`; `1:1`/`16:9` use the React `EndCard`.
- Graceful: unset `OPENAI_API_KEY` or any error → returns null → React `EndCard` fallback.

## Hard-won constraints (do not relearn these the hard way)

- **fal Seedance blocks real-person likenesses.** Its reference-to-video/image-to-video returns
  `422 content_policy_violation` (`partner_validation_failed`) for any image depicting a real
  person. → The Seedance creator path is therefore **imageless**: it sends NO person photo, only
  venue photos, and generates the creator from the persona text prompt (`CREATOR_PERSONA_PROMPTS`).
  Kling does NOT block likenesses, so its creator path still feeds the real photo/composite.
  (Non-creator b_roll/pov/detail have no person, so Seedance is fine there.)
- **Kling image-to-video output aspect follows the start image** — there is no `aspect_ratio`
  param. So `CREATOR_PHOTO_URL` and the gpt-image-2 composites **must be 9:16** for 9:16 ads.
- **Kling lip-sync** (`.../lipsync/audio-to-video`) caps input video at **10s** and wants
  720p/1080p; it's a second call after the base clip (extra cost + latency).
- **Seedance** does lip-sync natively (`audio_urls` + `generate_audio:true`, one call, 4–15s).
  Usable for creator scenes only via the imageless persona path above (no person image).
- **gpt-image-2 rejects `input_fidelity`** (`400`). Omit it; the prompt carries the "keep the
  person exactly" instruction. Switch `IMAGE_MODEL` to `gpt-image-1.5` if you need the param.
- **gpt-image-2 portrait max is 1024×1536 (2:3)** — not 9:16. We crop to 864×1536.
- **fal duration is a string**: Seedance `"4".."15"`; Kling V3 is a string-literal enum `'3'..'15'`.
- **Higgsfield was evaluated and abandoned** (that account's API exposed no Seedance model and had
  no credits). Do not reattempt Higgsfield without first confirming model access + credits.

## Other API gotchas

**Headout** (`api/v6/tour-groups/{id}/` + `api/v2/review/tour-group/id/{id}?limit=10`):
- `highlights`/`inclusions` are HTML — parse `<li>` tags. Durations are ms — divide by 3,600,000.
- Use `reviewCount` not `ratingCount` (null); `finalPrice` not `finalListingPrice`.
- Reviews: key is `items`; filter `sourceLanguage == "EN"`.

**Remotion**: bundle once at startup, reuse. Consumes each clip's **local** `file_path` (served
via a short-lived local media server), so it's provider-agnostic. ffmpeg CLI is the fallback if
Remotion render fails.
- **`selectComposition` sets the component's props — `renderMedia`'s `inputProps` do NOT override
  them.** So `selectComposition` and `renderMedia` must be called with the **same** props. Any prop
  present only in `renderMedia`'s `inputProps` (not passed to `selectComposition`) silently vanishes
  at render. Because `endCardImageSrc` varies per aspect ratio, we call `selectComposition`
  **inside** the per-format loop with that format's props (not once up front).
- **Editing `remotion/*` does NOT rebuild the bundle** — ts-node-dev only watches `backend/src`, and
  the bundle is built once in `initRemotionBundle()`. After changing a Remotion composition, restart
  the backend (e.g. touch a `backend/src` file) or the render keeps using the stale bundle.

## Key Decisions

- No ORM — raw `pg` parameterized queries. No auth — internal demo.
- No WebSockets — frontend polls `GET /api/status/:ad_id` every 2s. Progress UI groups
  `stage_logs` by stage-name prefix (`image_gen_`, `audio_gen_`, `video_gen_scene_N`, `script_`).
- `ffprobe` + `ffmpeg` required in PATH (VO duration checks, image crop, Remotion fallback).
- **Partial-failure rule is per-wave**: within a `generateVideoClips` call, ≥1 scene succeeding →
  continue with survivors; 0 → that wave throws → the whole run fails. Composites and VO have
  their own graceful fallbacks and don't hard-fail the run.
- `stage_logs.service` values: `headout_api`, `claude`, `openai_image`, `elevenlabs`,
  `fal_seedance` (used for **both** Kling and Seedance video rows — the string predates the split;
  the `endpoint` param field distinguishes `kling-v3[+lipsync]` / `seedance-*`).

## Git Workflow

- Each unit of work gets its own branch: `feat/{NN}-{short-description}` (e.g. `feat/02-script-engine`).
- Create the branch before starting; keep all its work on it; merge to `main` only after review +
  checks pass. Never commit directly to `main`.

## Ad ID Convention

`HDO_META_{POI}_{Angle}_{Hook}_UGC_{Lang}_{Version}` — e.g. `HDO_META_Colosseum_A3_problem_UGC_EN_v01`.
The DB serial `runs.id` is the internal key; `ad_id` is the filesystem/routing key.

## Test IDs

`7148` = Colosseum Rome (tracer bullet) · `23604` = Eiffel Tower Paris · `3909` = Louvre Museum Paris.
