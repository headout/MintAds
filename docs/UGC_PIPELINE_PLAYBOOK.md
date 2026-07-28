# MintAds — UGC Pipeline Playbook (Higgsfield / Seedance 2.0)

The single source of truth for producing one UGC-style video ad end to end. This is the **manual production runbook** — it must survive a context clear and work for anyone who clones the repo. Pair it with `docs/angle-hook-playbook.md` (which angle/hook to pick) and `CLAUDE.md` (the code map + hard rules).

---

## Overview — and why the video step is manual

The MintAds pipeline is almost entirely the **real backend**: Headout content ingestion → Claude script + validator → ElevenLabs voiceover → Remotion assembly. Only **one stage is done by hand**: generating the Seedance video clips.

Why: our automated video path calls **fal.ai Seedance 2.0**, and fal.ai **blocks generations that contain human faces**. Every UGC ad is built around a synthetic *creator* (a person on camera), so the fal path rejects exactly the shots we need. The workaround is to generate those clips through the **Higgsfield MCP** (a tool connection to Higgsfield's hosted Seedance 2.0), which does not block faces, and then feed the resulting `.mp4` files back into the stock backend assembly.

So the mental model is:

```
prep-row.ts   → REAL backend: ingestion → script (+validator) → ElevenLabs VO      (automated)
[you]         → Higgsfield MCP: generate end card + Seedance clips by hand          (MANUAL)
make-video.ts → REAL backend: Remotion assembly → loudness master → export          (automated)
```

`prep-row.ts` and `make-video.ts` are thin runners in `backend/src/runner/` that call the exact same functions the API orchestrator uses. Nothing about the script, VO, validator, Remotion composition, DB logging, or cost/export is special — the only gap they bridge is "there is no fal.ai call we can make, so a human drops clips into `data/runs/<ad_id>/clips/`".

---

## Operator prerequisites

Before touching a row, confirm all of these:

1. **Higgsfield MCP authenticated** — the connection that exposes `generate_image` / `generate_video` / `generate_audio` (Seedance 2.0). If it is not connected, no clips can be made.
2. **Postgres up** — `docker-compose up -d` (auto-runs `scripts/schema.sql` + `scripts/seed.sql`, so angles/hooks/personas exist). The runners write/read the `runs` table.
3. **`.env` filled** (`cp .env.example .env` then fill):
   - `ANTHROPIC_API_KEY` — script engine (Claude).
   - `ELEVENLABS_API_KEY` — voiceover TTS.
   - `OPENAI_API_KEY` — *not* used by the backend directly for video, but keep it set; end-card imagery is generated via GPT image through Higgsfield.
   - `CREATOR_PHOTO_URL` — the synthetic creator's reference photo. This is `@Image1` in every creator lip-sync clip. If blank, creator scenes have no consistent face — always set it.
   - `END_FRAME_REFERENCE_IMAGE_URL` — the end-card **layout template** image (deep-purple background, notched rounded photo frame, white "Book now" button). Passed as `@Image1` when generating the end card. Add it to `.env` even though `.env.example` may not list it yet.
4. **`ffmpeg` + `ffprobe` in PATH** — assembly probes clip/VO durations and runs the loudness master pass; `scripts/pad-endcard.sh` needs `ffmpeg`.

---

## Per-row procedure

The manual edit of `prep-row.ts` per row is **intentional** — one row at a time keeps the operator honest about the exact inputs going into each ad. Do not try to batch it.

### 1. Set the row inputs in `prep-row.ts`

Open `backend/src/runner/prep-row.ts` and edit the `userInput` object to match the campaign CSV row (`docs/UGC Trial Campaign Configs 1 - Experience-level Ads.csv`):

| field | source in the CSV | notes |
|---|---|---|
| `experience_id` | `Headout ID` column | string, e.g. `'23604'` |
| `persona` | `Primary Persona` (map to a `personas.id` from `seed.sql`) | e.g. `'first_timers'` |
| `journey_type` | `Journey` | `'pre_trip'` / `'in_trip'` |
| `angle` | `Angle` | angle id only, e.g. `'A5'` |
| `hook` | `Hook` | hook id, e.g. `'social_proof'` |
| `brand` | **ALWAYS `'headout'`** | see the hard rule below |
| `video_format` | fixed | `'9:16'` |

> **HARD RULE — brand is always `headout`.** The CSV has a `Brand` column that sometimes reads *Non-Headout*. **Ignore it.** Headout is the default brand for **every** row (the code comment in `prep-row.ts` and the eval log both note this override). A row whose sheet says Non-Headout still ships as `brand: 'headout'`.

### 2. Run the prep runner

```bash
cd backend && npx ts-node src/runner/prep-row.ts
```

This creates the DB run row, ingests Headout facts → `data/runs/<ad_id>/facts.json`, generates + validates the script → `script.json` + `claim_report.json`, and synthesizes VO → `vo_00N.mp3`. It prints the `ad_id` and run dir — note the `ad_id`, you need it for every later step.

### 3. Set the end-card short title

Open `data/runs/<ad_id>/facts.json` and set (or shorten) **`short_title`** to a **≤ 4-word** end-card title (e.g. `"Eiffel Tower Summit"`). This is what Remotion prints on the end card and what the output filename slug is built from. If `short_title` is missing, assembly falls back to the full `title`, which is usually too long for the card.

### 4. Generate the end card (see "End-card spec" below)

### 5. Generate the Seedance clips (see "Seedance clip method" below)

Drop each finished clip at `data/runs/<ad_id>/clips/clip_00N.mp4`, numbered by `scene_id` (zero-padded to 3 digits) for every **content** scene (all scenes except the `cta` beat — the CTA is the Remotion end card, not a clip).

### 6. Assemble

```bash
cd backend && npx ts-node src/runner/make-video.ts <ad_id>
```

This bundles Remotion, assembles the master 9:16, runs the loudness master pass, exports, and finalizes the DB row.

### 7. Log the result

Append one row to `docs/UGC_eval_log.csv` (same columns as the existing rows): `ad_id, city, experience, experience_id, category, angle, angle_name, persona_primary, persona_secondary, journey, hook, brand, video_format, sub_format, feedback_notes, status`. Record what worked and what needs a re-gen so the next iteration is not guesswork.

---

## Seedance clip method & prompt templates

These are the rules that must apply to **every clip, every time**. Global settings for all shots: `aspect_ratio` **9:16**, `mode` **fast**, `resolution` **720p**, and `duration` is a **string** equal to `ceil(actual VO seconds for that scene)` (clamp to the `"4"`–`"15"` range). Generate the master 9:16 only — Remotion crops 1:1 / 16:9 later.

### A. Creator lip-sync scenes (the person talking)

The creator's mouth must match the spoken line, so we generate the clip **with its audio co-born** (video and voice produced together) rather than overlaying VO:

- Put the **EXACT spoken line** from the script into the video prompt.
- Set `generate_audio: true`.
- Pass the scene's ElevenLabs `vo_00N.mp3` as an **`audio_references`** input so the model lip-syncs to our real voice.
- `image_references` = the **creator photo (`CREATOR_PHOTO_URL`) as `@Image1`** + one **venue photo** (from the run's `photos[]`) as `@Image2`.
- In assembly, a creator clip keeps **its own audio** (the co-born track) — the separate VO mp3 is *not* overlaid on it.

> **CURRENCY IN WORDS.** Because the creator's audio is synthesized from the prompt line, any price in a creator's dialogue must be written **in words** — `"from twenty-four euros"`, **never** `"€24"` or `"from 24 euros"`. If you leave the symbol/number, the voice mangles it. (On-screen subtitles do the reverse — see the assembly section — so the viewer still *sees* `€24`.)

### B. B-roll scenes (venue, no creator on camera)

- `image_references` = 1–2 venue photos.
- `generate_audio: false` — VO is overlaid at assembly.

### C. Detail / POV scenes (a single specific shot)

- `start_image` = a single venue photo (the frame the motion starts from).
- `generate_audio: false` — VO overlaid at assembly.

### Rules baked into EVERY prompt

- **No literal number-counting hand gestures.** When the line mentions a number ("27,000 reviews", "4.7 stars"), the creator must **not** hold up fingers to count it — it reads as an AI tell and looks wrong. (This was a logged defect on the first DLP build.)
- **No fixed, unblinking direct-to-lens stare while the camera is moving.** A frozen eyeline during camera motion screams AI. Let the gaze **shift and blink** naturally; a locked stare is only acceptable on a locked-off (static) camera.
- **Consistent pacing/energy**, and the **hook must land in ~1.5 seconds** — the first line has to hit before a thumb scrolls past.
- **Every `@ImageN` you attach must be referenced in the prompt text.** An unused reference image confuses Seedance and degrades the whole clip.

### Dismissing the preset nag

Higgsfield may respond by nagging you to use a "preset" instead of your prompt. **Decline it** by resubmitting the same `generate_video` call with `declined_preset_id` set to the preset id it returned. Do not accept the preset — it overrides your carefully built prompt.

---

## End-card spec (deterministic)

The end card is a still image (`data/runs/<ad_id>/end_card.png`, exactly **1080×1920**) that Remotion holds for ~4s at the end. The GPT-generated image is **visual furniture only** — Remotion overlays all the text.

### Generate the image (Higgsfield GPT image)

- Model **`gpt_image_2`**, `quality: high`, aspect **2:3**.
- `@Image1` = **`END_FRAME_REFERENCE_IMAGE_URL`** (the layout template).
- `@Image2` = **the run's `photos[0]`** (the hero venue photo).
- **STRICT instruction to the model:** match the template **EXACTLY** — deep-purple background, notched rounded photo frame, white "Book now" button. Place `@Image2` **inside the frame**. Leave the **top third CLEAN, EMPTY purple** — **NO title, NO logo, NO stars, NO text of any kind.**

> ⚠️ **KNOWN ISSUE — frame shape (fix before next generation).** GPT frequently gets the photo-frame *geometry* wrong: instead of the template's clean rounded rectangle with a single soft concave notch on the **top-right** corner, it improvises an angular/slanted cut or inconsistent corner radii (observed on the Disneyland-primary end card). The photo content and everything else were fine — only the frame outline was off. **Next time, add an explicit geometry clause to the prompt**, e.g.: *"The photo frame is a rounded rectangle with four softly rounded corners; the ONLY deviation is the top-right corner, which curves inward in one smooth concave scoop — exactly matching @Image1. Do NOT use straight diagonal cuts, chamfers, or sharp angles; do NOT alter the corner radii; the frame outline must match @Image1 pixel-for-pixel in shape."* If GPT still can't hold the shape reliably, the robust fix is to stop asking GPT for the frame at all and have **Remotion draw the notched frame + place the photo** deterministically (GPT would then only supply the background) — flagged as the fallback if this recurs.

Why so strict: Remotion overlays the experience name, the Headout logo, the star rating, the price, and the USP badges itself, deterministically, from `script.json`. A **sampled-purple panel** masks the top region to hide any stray text the model bakes in anyway — but the cleaner the generated top third, the better the result. (Baking text into the image was tried and proved unreliable; the eval log records the switch to the deterministic overlay.)

> The `usps` on the end card (e.g. `"Free cancellation"`, `"Skip the line"`) are short qualitative selling points rendered by Remotion as badges — they come from `script.end_card.usps`, **not** from the image.

### Pad to 1080×1920

The GPT output is 2:3, not exactly 1080×1920. Pad it:

```bash
scripts/pad-endcard.sh <gpt_output.png> data/runs/<ad_id>/end_card.png
```

The script scales the image to width 1080 (preserving aspect) then pads to 1920 tall, centered on a **purple sampled from the image's own background**, so the seam is invisible.

---

## Assembly & post-processing

`make-video.ts` runs the stock Remotion assembly, then:

- **Master loudness pass (ffmpeg).** Two stages: first a gentle evener, then EBU R128 two-pass normalization:
  `dynaudnorm` → `loudnorm=I=-14:TP=-1.5:LRA=11`
  (`-14 LUFS` integrated, `-1.5 dBTP` true-peak ceiling — the social-platform loudness target).
- **Subtitles are clamped to their scene** (a caption never bleeds past the clip it belongs to) and show **currency SYMBOLS** — the spoken `"twenty-four euros"` is converted back to `€24` on screen via `unspeakCurrency()` in `elevenlabs-client.ts`.
- **Music eases (does not jump) into a quieter end card** — the bed ducks smoothly under the end-card hold rather than cutting.

---

## Output convention

The finished, human-shareable file lands (untracked) at:

```
UGC Campaign/<City>/<Experience>_<ID>_<Angle>_<Hook>_<Persona>.mp4
```

Filenames use the **lowercase** slug helper:

```ts
const slug = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/(^-|-$)/g, '');
```

`make-video.ts` also drops a descriptive named copy inside `data/runs/<ad_id>/output/`.

---

## Cross-references

- **`CLAUDE.md`** — code map, pipeline diagram, and the inline hard-rules summary (see "UGC Pipeline (Higgsfield / Seedance)").
- **`docs/angle-hook-playbook.md`** — how to choose the angle, hook, and sub-format per persona/journey.
- **`scripts/seed.sql`** — the canonical list of angle ids, hook ids, and persona ids the runner inputs must match.
- **`docs/UGC Trial Campaign Configs 1 - Experience-level Ads.csv`** — the campaign rows (one ad per row).
- **`docs/UGC_eval_log.csv`** — the running log of every build, its live figures, and its review status.

## Editing engine (P0 + P1) — the punchy-edit rules

The assembly now edits at the second level, not the scene level. Rules baked into code (`AdComposition.tsx`, `remotion-client.ts`, `script-engine.ts`):

- **Hook < 3s.** Script hook beat targets ~2s VO / ≤9 words, front-loaded, no brand name in first 3s, curiosity/bandwagon framing. Seedance's min clip is 4s, so the hook is **trimmed on screen to ~2.6s** with an internal **punch-in cut at ~1.3s** (`AdComposition` + `remotion-client` share `onScreenSec`/`HOOK_MAX_SEC=2.6`). Keep both in lockstep if changed.
- **hook_text_overlay** (new `ScriptJson` field): a 3–6 word sound-off "hook card" shown frame-1. Not a verbatim copy of the VO.
- **No shot on screen > 3s** — clips are subdivided into punch-in/Ken-Burns sub-shots.
- **Captions**: center-frame (~58%), 2–4 word kinetic chunks, scale-bounce pop-in, one **gold (#FFC400) highlight** word (number/price/superlative).
- **SFX** (`remotion/public/sfx/`, generated/royalty-free): impact under the hook, whoosh on cuts, pop on highlighted captions, riser before the CTA, ding on the price; plus a **~0.5s music silence-drop before the payoff**. Reserve to ~6–10 hits.
- **Music** lowered to `DUCKED_MUSIC_VOL=0.045` / `END_CARD_MUSIC_VOL=0.08`. Render emits **two versions**: with music and no-music (SFX+VO only) → `<name>_music.mp4` / `<name>_nomusic.mp4`.
- **End card 2s** (was 4s), animated (logo/title pop + drift).
- **End-card frame shape**: give GPT the explicit geometry clause (rounded rect, only the top-right corner scoops inward; no diagonal/chamfer cuts) — see the End-card spec note.

### ⚠️ Seedance NSFW block on waterpark / swimwear creator scenes
Creator (lip-sync) scenes were **NSFW-flagged** when a waterpark/pool reference photo (people in swimwear) was passed as the venue `@Image2`. Fix that worked: generate creator scenes with the **creator photo ONLY** (no swimwear venue ref) + a prompt that puts her **fully dressed in a casual outfit** in a generic sunny setting; avoid pool/swim/slide nouns in the creator prompt. Silent b-roll/POV/detail of the venue are unaffected.
