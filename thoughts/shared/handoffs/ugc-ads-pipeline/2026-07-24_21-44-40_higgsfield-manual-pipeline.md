---
date: 2026-07-24T21:44:40+0530
session_name: ugc-ads-pipeline
researcher: Rohan Shah
git_commit: edf98375bbca9caf4f12fe926cf1a05321aa64a9
branch: experiments
repository: MintAds
topic: "Manual Higgsfield (Seedance 2.0) UGC ad pipeline — lip-sync, subtitles, hybrid end card"
tags: [implementation, higgsfield, seedance, remotion, lip-sync, subtitles, end-card, validator]
status: complete
last_updated: 2026-07-24
last_updated_by: Rohan Shah
type: implementation_strategy
---

# Handoff: Run MintAds UGC pipeline manually via Higgsfield Seedance 2.0 (fal.ai replaced)

## Task(s)
Goal: fal.ai now blocks human faces, so generate the MintAds UGC video ads by driving the video step through the **Higgsfield MCP (Seedance 2.0)** instead, while reusing the real backend for everything else (ingestion → script+validator → ElevenLabs audio → Remotion assembly). We go through `docs/UGC Trial Campaign Configs 1 - Experience-level Ads.csv` row by row.

- **Video #1 — Disneyland Paris (ID 10209, A5/social_proof, families)** — COMPLETE & approved. Run: `data/runs/HDO_META_10209_A5_social_proof_UGC_EN_v5771/`.
- **Video #2 — Seine River Cruise (ID 5730, A5/social_proof, couples)** — COMPLETE, awaiting final user watch. Run: `data/runs/HDO_META_5730_A5_social_proof_UGC_EN_v0301/`. User already approved creator scenes + subtitles; end card was just finalized to the hybrid design.
- **Pipeline hardening** (validator, currency, gestures, subtitles, end card, filenames) — COMPLETE (code changes below).
- **Next**: continue row-by-row (next = Eiffel Tower 23604). Not started.

## Critical References
- `CLAUDE.md` — project + API gotchas (note: it says fal.ai/`generate_audio:false`; we now use Higgsfield + a different audio model — see Learnings).
- `docs/UGC Trial Campaign Configs 1 - Experience-level Ads.csv` — the 36-row campaign sheet; each row has exact experience/angle/hook/persona/journey + Data Notes (claim-eligibility rules per experience).
- `docs/UGC_eval_log.csv` — per-clip feedback log (append one row per video going forward).

## Recent changes
- `backend/src/script-engine.ts` — re-enabled the two claim validators in `runValidator()` (`validateClaimCompleteness` + `validateOrphans`, previously "disabled for demo"). Added a ban on literal number-counting hand gestures to the `ugc_creator (lip_sync: true)` prompt directive.
- `backend/src/services/elevenlabs-client.ts` — added `speakCurrency()` (expands €/£/$/AED symbols to spoken words for TTS only). Switched `generateVoSegment` from `convert` (stream) to `convertWithTimestamps`; writes mp3 from base64 and saves per-scene `vo_NNN.align.json` (char-level timings). Dropped the SSML `<break>` so alignment stays clean.
- `remotion/src/AdComposition.tsx` — clips muted except lip-sync clips (`volume={clip.lipSync?1:0}`); VO overlaid for non-lip-sync scenes only; **replaced keyword text-overlays with a synced lower-third `Subtitle` track**; music ducked (`DUCKED_MUSIC_VOL=0.10`, `END_CARD_MUSIC_VOL=0.35`); end-card branch = GPT image + sampled-purple mask panel + Remotion overlay of logo/title/stars.
- `remotion/src/EndCard.tsx` — rebuilt to the purple reference design; exported `parseRating` + `StarRating` (reused by AdComposition). (Now only used as fallback when no `end_card.png`.)
- `backend/src/services/remotion-client.ts` — end-card hero = `photos[0]`; builds subtitle cues from `vo_NNN.align.json` (`wordsFromAlign` + `groupWords`); samples GPT card purple via ffmpeg → `endCardPanelColor`; passes `subtitles` + `endCardImageSrc` + `endCardPanelColor` to inputProps.
- **NEW** `backend/src/runner/prep-row.ts` — runs ingestion→script(+validator)→audio for one row (edit `userInput` per row).
- **NEW** `backend/src/runner/make-video.ts` — assembly runner: takes `<ad_id>` argv, builds clips+VO+subtitles, calls `assembleAd` + `exportAndFinalize`, writes a descriptive named copy.
- **NEW** `docs/UGC_eval_log.csv` — eval log (2 rows so far).

## Learnings
- **Lip-sync that works on Higgsfield Seedance 2.0 (the key discovery):** for creator scenes put the **exact VO line in the prompt** + `generate_audio: true` + the ElevenLabs mp3 as `audio_references`. Seedance then produces **co-born audio** (its own synthesized voice speaking those words) perfectly synced to the mouth. In assembly, **use the clip's own embedded audio** for these scenes (unmute; skip the VO overlay).
  - `generate_audio: true` WITHOUT the words in the prompt → garbled/random speech (this caused the "garbled last clip" bug).
  - `generate_audio: false` → silent clip; overlaying the raw ElevenLabs VO drifts (~fraction of a sec) because the mouth timing ≠ raw VO. Don't do this for creator scenes.
- **Wan 2.7 rejected**: its only image inputs are `start_image`/`end_image` (frame anchors, not a loose reference), so the start frame is baked as frame 1 — user didn't want that. Seedance `image_references` is the loose-reference path.
- **B-roll / detail / pov scenes**: `generate_audio:false`, silent; ElevenLabs VO overlaid at assembly. b_roll → `image_references` (1–2 photos); experience_detail/pov → `start_image` (single). Durations = `ceil(actual VO seconds)`.
- **Higgsfield preset nag**: `generate_video` often returns a `preset_recommendation` notice ("IN THE DARK", id `24bae836-2c4a-48e0-89b6-49fcc0b21612`) instead of generating; resubmit with `declined_preset_id` set to that id.
- **End card**: GPT (`gpt-image-1`) reliably renders the *visual* (purple bg + notched framed photo + Book now button) but is **wildly unreliable on text** (wrong title, "4,7" comma, dropped logo, or a totally blank card). Final design = GPT image + Remotion overlays **logo + title + stars only**, and a **matching-purple panel (color sampled from the card via ffmpeg) masks whatever stray text GPT baked in**. Do NOT let Remotion redraw the whole card (user explicitly rejected that — it loses GPT's frame/photo).
- **Subtitles**: `convertWithTimestamps` gives exact char timings for the ElevenLabs VO → frame-perfect on b-roll. Creator scenes currently reuse the ElevenLabs align (approximate vs the co-born audio) — user said "perfect" so left as-is; if it ever drifts, transcribe the creator clip (Higgsfield `sandbox_exec` has faster-whisper; Whisper is NOT installed locally).
- **Validator**: now enforces claim accuracy; it caught 3 untraced claims on 5730's first script attempt and forced a clean retry. The sheet's finer per-experience rules (show rating only if reviews ≥ 1000, skip-line only if true, etc.) are NOT encoded — only facts-tracing is.
- **Media assets** live in `remotion/public/` (headout-logo.png + 3 bg-music mp3s). They exist — a false "missing" alarm earlier was caused by a stale shell cwd. **Always use absolute paths in Bash** (the tool persists cwd across calls; `cd`-ing into a run dir then using relative `remotion/...` breaks).
- **Runner mechanics**: `make-video.ts` reuses the existing DB `runs` row (looked up by ad_id) for stage logs. Run runners from `backend/` with `./node_modules/.bin/ts-node --transpile-only`.
- **Creator photo** is fixed via `CREATOR_PHOTO_URL` (imported to Higgsfield once as media_id `e0ce3b0b-...`). Note: the script engine sometimes invents an outfit (e.g. "cream midi dress") that conflicts with the reference photo — a known minor inconsistency to watch.

## Post-Mortem (Required for Artifact Index)

### What Worked
- **Dialogue-in-prompt + generate_audio:true + audio_references** on Seedance 2.0 = perfect co-born lip-sync with the right words. This is THE method.
- **Validation-by-single-clip before scaling**: generate one clip, `job_status` poll, download, extract a frame strip with ffmpeg, `Read` it to verify — caught issues cheaply before mass generation.
- **Hybrid end card** (GPT visual + Remotion text + sampled-purple mask) — reliable, on-brand, uses the real photo.
- **ElevenLabs `convertWithTimestamps`** for subtitle timing (no Whisper needed for b-roll).
- **Thin runner harness** calling the real backend fns — kept the pipeline logic intact while swapping only the video step.

### What Failed
- Tried: `generate_audio:true` (no dialogue in prompt) → garbled voice baked into clip.
- Tried: `generate_audio:false` + overlay raw VO on creator scenes → lip-sync "a little off" (timing mismatch).
- Tried: Wan 2.7 for lip-sync → start_image is frame-anchored (unwanted); user rejected.
- Tried: pure GPT end card → wrong title/rating every time; then "leave top empty" → GPT returned a blank card.
- Tried: pure Remotion end card (redraw everything) → user rejected (wanted GPT's frame/photo).
- Error: false "remotion/public missing" → caused by stale Bash cwd (relative path). Fixed by absolute paths.

### Key Decisions
- Decision: creator scenes use the clip's **own co-born audio**; b-roll uses ElevenLabs VO overlay. Reason: only co-born audio stays perfectly synced to Seedance's mouth.
- Decision: **hybrid end card** (GPT image + Remotion overlay of logo/title/stars + purple mask). Alternatives: pure GPT (unreliable text), pure Remotion (user rejected). Reason: reliable text + keeps GPT's look/real photo.
- Decision: re-enable claim validators for the real campaign. Reason: claim accuracy = brand/legal safety.
- Decision: output filename = `<ExperienceName>_<Angle>_<Hook>_<Persona>_9x16.mp4`.

## Artifacts
- Completed videos:
  - `data/runs/HDO_META_10209_A5_social_proof_UGC_EN_v5771/output/9x16.mp4`
  - `data/runs/HDO_META_5730_A5_social_proof_UGC_EN_v0301/output/Seine-River-Cruise_A5_social_proof_couples_9x16.mp4`
- Code: `backend/src/runner/prep-row.ts`, `backend/src/runner/make-video.ts`, `backend/src/script-engine.ts`, `backend/src/services/elevenlabs-client.ts`, `backend/src/services/remotion-client.ts`, `remotion/src/AdComposition.tsx`, `remotion/src/EndCard.tsx`
- `docs/UGC_eval_log.csv`, `docs/UGC Trial Campaign Configs 1 - Experience-level Ads.csv`
- Scratchpad (reference frames, prompts): `/private/tmp/claude-501/-Users-apple-Headout-Projects-MintAds/.../scratchpad/`

## Action Items & Next Steps
1. Get final sign-off on video #2 (5730); log any feedback to `docs/UGC_eval_log.csv`.
2. Next row: **Eiffel Tower, ID 23604** (A5 "Iconic Moment" per sheet — CHECK the sheet row for exact angle/hook/persona/journey; row 4). Per row:
   - Edit `backend/src/runner/prep-row.ts` `userInput` → run it (`ts-node prep-row.ts`) to get facts/script/VO(+align).
   - Set `short_title` in that run's `facts.json` (short ≤4-word end-card title).
   - Generate a GPT end card (bg + framed photo `photos[0]` + Book now button, NO text) → save `end_card.png` in the run dir. Reuse `scratchpad/endframe_ref.png` as the reference (or `END_FRAME_REFERENCE_IMAGE_URL` in `.env`).
   - Generate clips via Higgsfield MCP: creator scenes (dialogue method), b-roll/detail/pov (image refs). Import venue photos via `media_import_url`; upload creator-scene VOs via `media_upload`→PUT→`media_confirm`. Download to `clips/clip_00N.mp4`.
   - Run `make-video.ts <ad_id>` → assembles + names output.
3. Consider building a single orchestration runner so a row is one command (currently prep + manual MCP video + assemble are separate).
4. Optional quality items: transcribe creator clips for exact subtitle timing; fix the creator-outfit-vs-photo inconsistency in the script prompt; encode the sheet's per-experience claim rules into the validator.

## Other Notes
- Higgsfield MCP is authenticated in-session (business account). Video gen is async: submit → `job_status` (sync:true) poll → download the `results.rawUrl` mp4.
- Postgres must be up (`docker-compose up -d`); `.env` has ANTHROPIC/ELEVENLABS/OPENAI keys + `CREATOR_PHOTO_URL` + `END_FRAME_REFERENCE_IMAGE_URL`.
- ElevenLabs VO tends to run shorter than script targets (duration drift) — clips use `ceil(actual VO)`; ads end up ~28–32s. Fine.
- Memory index (`MEMORY.md`) already notes the search API + the UGC deliverable; consider adding the Seedance lip-sync method as a project memory.
