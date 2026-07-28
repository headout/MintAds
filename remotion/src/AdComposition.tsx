import React from 'react';
import { AbsoluteFill, Audio, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { EndCard, EndCardProps, StarRating, parseRating } from './EndCard';

const MUSIC_FILES: Record<string, string> = {
  wanderlust_folk:   'wanderlust-justin-lee-main-version-29117-01-40.mp3',
  good_times_upbeat: 'let-good-times-roll-ra-main-version-02-57-13553.mp3',
  blue_sunset_house: 'blue-sunset-matrika-main-version-45592-02-16.mp3',
};

// Background-music levels: ducked hard under dialogue, swelled on the (dialogue-free) end card.
const DUCKED_MUSIC_VOL = 0.045;
const END_CARD_MUSIC_VOL = 0.08;

// On-screen pacing — no shot lingers > ~3s; the hook is trimmed under 3s with a cut inside it.
const HOOK_ONSCREEN_SEC = 2.6;   // hook scene on-screen length
const HOOK_PUNCH_SEC = 1.3;      // internal punch-in cut inside the hook
const SUBSHOT_TARGET_SEC = 2.6;  // target length per sub-shot for long content scenes

export interface VoSegmentDef {
  sceneId: number;
  filePath: string;    // file:// URL or remote URL
  durationSec: number; // actual ElevenLabs output duration (may differ from script target)
  lipSync?: boolean;   // true = segment's video already carries the audio; skip the VO track
}

export interface ClipDef {
  src: string;         // file:// URL or remote URL
  durationSec: number;
  beat: string;
  sceneId: number;
  lipSync?: boolean;   // true = unmute video (audio baked in by Seedance); false = mute (VO track owns audio)
}

export interface AdProps {
  clips: ClipDef[];
  voSegments: VoSegmentDef[]; // one per content scene (all non-cta scenes)
  bgMusicTheme?: string;
  bgMusicVolume?: number; // legacy — music now ducks via a per-frame volume fn
  textOverlays: Array<{
    text: string;
    keyword: string;
    keywordColor: string;
    position: 'top' | 'center' | 'bottom';
    startSec: number;
    durationSec: number;
  }>;
  endCard: EndCardProps;
  endCardImageSrc?: string; // GPT-generated end card image; when set, replaces the <EndCard> component
  endCardPanelColor?: string; // sampled purple to mask GPT's baked-in text under the Remotion overlay
  subtitles?: Array<{ text: string; startSec: number; endSec: number; highlight?: string }>;
  hookTextOverlay?: string | null; // frame-1 sound-off "hook card" text (3–6 words)
  musicEnabled?: boolean;          // default true; false => omit the music bed entirely (SFX + VO stay)
  fps: number;
}

type SubShotDef = { startWithinClipFrames: number; durationFrames: number; baseScale: number };

export const AdComposition: React.FC<AdProps> = ({
  clips,
  voSegments,
  bgMusicTheme,
  textOverlays,
  endCard,
  endCardImageSrc,
  endCardPanelColor,
  subtitles,
  hookTextOverlay,
  musicEnabled = true,
  fps,
}) => {
  // Build per-scene on-screen sub-shots — punch-in "cuts" of the SAME continuous take.
  // Using startFrom keeps the take (and any baked-in lip-sync audio) continuous across a cut.
  const scenes = clips.map((clip, i) => {
    const clipFrames = Math.round(clip.durationSec * fps);
    const isHook = clip.beat === 'hook' || i === 0;
    const subShots: SubShotDef[] = [];
    let onScreenFrames: number;

    if (isHook) {
      // Hook: trimmed to < 3s and split in two with a punch-in ~1.3s in.
      onScreenFrames = Math.min(clipFrames, Math.round(HOOK_ONSCREEN_SEC * fps));
      const split = Math.min(Math.round(HOOK_PUNCH_SEC * fps), onScreenFrames);
      subShots.push({ startWithinClipFrames: 0, durationFrames: split, baseScale: 1.0 });
      if (onScreenFrames - split > 0) {
        subShots.push({ startWithinClipFrames: split, durationFrames: onScreenFrames - split, baseScale: 1.22 });
      }
    } else {
      // Other content scenes: keep as one shot if <=3s, else split into equal punch-in cuts.
      onScreenFrames = clipFrames;
      if (clip.durationSec > 3.0) {
        const n = Math.ceil(clip.durationSec / SUBSHOT_TARGET_SEC);
        const per = Math.floor(onScreenFrames / n);
        let used = 0;
        for (let s = 0; s < n; s++) {
          const dur = s === n - 1 ? onScreenFrames - used : per;
          subShots.push({
            startWithinClipFrames: used,
            durationFrames: dur,
            baseScale: s % 2 === 0 ? 1.0 : 1.18, // alternate base scale between consecutive cuts
          });
          used += dur;
        }
      } else {
        subShots.push({ startWithinClipFrames: 0, durationFrames: onScreenFrames, baseScale: 1.0 });
      }
    }

    return { clip, clipFrames, onScreenFrames, subShots };
  });

  // Lay scenes + sub-shots onto the global timeline using the NEW on-screen durations
  // (the hook is now shorter, so everything downstream shifts with it).
  let acc = 0;
  const scenesWithOffsets = scenes.map((s) => {
    const startFrame = acc;
    let subAcc = startFrame;
    const globalSubShots = s.subShots.map((ss) => {
      const g = { ...ss, globalStart: subAcc };
      subAcc += ss.durationFrames;
      return g;
    });
    acc += s.onScreenFrames;
    return { ...s, startFrame, globalSubShots };
  });
  const endCardStartFrame = acc;
  const endCardDurationFrames = Math.round(2 * fps);

  // Payoff (price) scene — the silence-drop + a ding land exactly here.
  const payoffIdx = (() => {
    const byBeat = scenesWithOffsets.findIndex((s) => /payoff|price|offer|deal|close|cta/i.test(s.clip.beat));
    return byBeat >= 0 ? byBeat : scenesWithOffsets.length - 1;
  })();
  const payoffStartFrame = scenesWithOffsets.length > 0 ? scenesWithOffsets[payoffIdx].startFrame : 0;

  // Map sceneId → on-screen start frame and on-screen duration for VO placement and bounding.
  const sceneStartFrame = new Map<number, number>(
    scenesWithOffsets.map((s) => [s.clip.sceneId, s.startFrame]),
  );
  const sceneFrameCount = new Map<number, number>(
    scenesWithOffsets.map((s) => [s.clip.sceneId, s.onScreenFrames]),
  );

  // SFX asset paths (short one-shots under remotion/public/sfx/).
  const sfx = {
    whoosh: staticFile('sfx/whoosh.mp3'),
    pop: staticFile('sfx/pop.mp3'),
    impact: staticFile('sfx/impact.mp3'),
    riser: staticFile('sfx/riser.mp3'),
    ding: staticFile('sfx/ding.mp3'),
  };

  // Assemble the SFX hit list (kept tasteful — a handful of accents, not a wall of sound).
  const sfxHits: Array<{ src: string; from: number; volume: number }> = [];
  // impact once at the very start, under the first word
  sfxHits.push({ src: sfx.impact, from: 2, volume: 0.7 });
  // whoosh at every scene-boundary cut (start of scenes 2..N)
  scenesWithOffsets.slice(1).forEach((s) => sfxHits.push({ src: sfx.whoosh, from: s.startFrame, volume: 0.5 }));
  // whoosh at the hook's internal punch-in (~1.3s)
  const hookPunch = scenesWithOffsets[0]?.globalSubShots[1]?.globalStart;
  if (hookPunch !== undefined) sfxHits.push({ src: sfx.whoosh, from: hookPunch, volume: 0.5 });
  // pop only at caption cues that carry a highlight token
  (subtitles ?? []).forEach((cue) => {
    if (!cue.highlight) return;
    const f = Math.round(cue.startSec * fps);
    if (f < endCardStartFrame) sfxHits.push({ src: sfx.pop, from: f, volume: 0.4 });
  });
  // riser starting ~1.5s before the end card begins
  sfxHits.push({ src: sfx.riser, from: endCardStartFrame - Math.round(1.5 * fps), volume: 0.5 });
  // ding at the payoff (price moment) and again at the end-card start
  if (payoffStartFrame > 0) sfxHits.push({ src: sfx.ding, from: payoffStartFrame, volume: 0.7 });
  sfxHits.push({ src: sfx.ding, from: endCardStartFrame, volume: 0.7 });

  return (
    <AbsoluteFill style={{ backgroundColor: 'black' }}>
      {/* Video clips, rendered as punch-in sub-shots of the same continuous take.
          Creator (lip-sync) clips carry baked-in dialogue synced to the mouth — play it (volume 1)
          and skip their VO track. Faceless b-roll clips are silent — their ElevenLabs VO plays below.
          startFrom keeps the take (and lip-sync audio) continuous across each punch-in cut. */}
      {scenesWithOffsets.map((scene, si) =>
        scene.globalSubShots.map((ss, k) => (
          <Sequence
            from={ss.globalStart}
            durationInFrames={ss.durationFrames}
            key={`clip-${si}-${k}`}
          >
            <SubShot
              src={scene.clip.src}
              startFromFrames={ss.startWithinClipFrames}
              volume={scene.clip.lipSync ? 1 : 0}
              baseScale={ss.baseScale}
              durationFrames={ss.durationFrames}
            />
          </Sequence>
        )),
      )}

      {/* Hook text overlay — the sound-off "hook card": large, bold, high-contrast, during the hook window. */}
      {hookTextOverlay && scenesWithOffsets.length > 0 && (
        <Sequence from={0} durationInFrames={scenesWithOffsets[0].onScreenFrames}>
          <HookOverlay text={hookTextOverlay} holdFrames={scenesWithOffsets[0].onScreenFrames} />
        </Sequence>
      )}

      {/* End card — GPT image + a Remotion logo lockup overlaid (GPT frequently drops the logo).
          2s hold with a logo/title pop-in and a subtle background drift. */}
      <Sequence from={endCardStartFrame} durationInFrames={endCardDurationFrames}>
        {endCardImageSrc ? (
          <AnimatedGptEndCard
            endCard={endCard}
            endCardImageSrc={endCardImageSrc}
            endCardPanelColor={endCardPanelColor}
            holdFrames={endCardDurationFrames}
          />
        ) : (
          <EndCard {...endCard} />
        )}
      </Sequence>

      {/* VO audio — ElevenLabs segment for faceless scenes only.
          Creator scenes carry their own co-born audio (played above).
          Offsets use the NEW on-screen timeline; hook VO (~2s) fits inside the 2.6s hook window. */}
      {voSegments.map((seg, i) => {
        if (seg.lipSync) return null;
        const startFrame = sceneStartFrame.get(seg.sceneId);
        const durationFrames = sceneFrameCount.get(seg.sceneId);
        if (startFrame === undefined || durationFrames === undefined) return null;

        return (
          <Sequence from={startFrame} durationInFrames={durationFrames} key={`vo-${i}`}>
            <Audio src={seg.filePath} volume={1} />
          </Sequence>
        );
      })}

      {/* SFX layer — accents at cuts, highlights, the payoff and the end card. */}
      {sfxHits.map((h, i) => (
        <Sfx key={`sfx-${i}`} src={h.src} from={h.from} volume={h.volume} fps={fps} />
      ))}

      {/* Background music — ducked under dialogue, a silence-drop just before the price, swells on
          the end card. Omitted entirely for the no-music render variant. */}
      {musicEnabled !== false && bgMusicTheme && MUSIC_FILES[bgMusicTheme] && (
        <Audio
          src={staticFile(MUSIC_FILES[bgMusicTheme])}
          volume={(f) => {
            // Silence drop: drive the bed to ~0 for ~0.5s ending exactly at the payoff scene start,
            // then restore — a pattern interrupt before the price reveal.
            const dropStart = payoffStartFrame - Math.round(0.5 * fps);
            const restoreEnd = payoffStartFrame + Math.round(0.15 * fps);
            if (payoffStartFrame > 0 && f >= dropStart && f < restoreEnd) {
              return interpolate(
                f,
                [dropStart, dropStart + Math.round(0.12 * fps), payoffStartFrame, restoreEnd],
                [DUCKED_MUSIC_VOL, 0, 0, DUCKED_MUSIC_VOL],
                { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
              );
            }
            // Ducked through content; swell across the (dialogue-free) end card.
            return interpolate(
              f,
              [endCardStartFrame, endCardStartFrame + Math.round(0.4 * fps)],
              [DUCKED_MUSIC_VOL, END_CARD_MUSIC_VOL],
              { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
            );
          }}
        />
      )}

      {/* Subtitles — one short phrase at a time, center-lower kinetic caption, synced to the audio.
          Sequential cues (no overlap); the highlight token is accented gold. */}
      {(subtitles ?? []).map((cue, i) => {
        // Clamp each cue to the content region so subtitles never spill onto the end card.
        const startF = Math.round(cue.startSec * fps);
        const endF = Math.min(Math.round(cue.endSec * fps), endCardStartFrame);
        if (endF <= startF) return null;
        return (
          <Sequence from={startF} durationInFrames={endF - startF} key={`sub-${i}`}>
            <Subtitle text={cue.text} highlight={cue.highlight} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};

// SubShot — one punch-in cut of a clip. startFrom keeps the source (and its audio) continuous
// across cuts; a subtle Ken-Burns drift (base → base+0.04) runs inside each sub-shot.
const SubShot: React.FC<{
  src: string;
  startFromFrames: number;
  volume: number;
  baseScale: number;
  durationFrames: number;
}> = ({ src, startFromFrames, volume, baseScale, durationFrames }) => {
  const frame = useCurrentFrame();
  const scale = interpolate(frame, [0, Math.max(1, durationFrames)], [baseScale, baseScale + 0.04], {
    extrapolateLeft: 'clamp',
    extrapolateRight: 'clamp',
  });
  return (
    <OffthreadVideo
      src={src}
      startFrom={startFromFrames}
      volume={volume}
      style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${scale})` }}
    />
  );
};

// Sfx — plays a short one-shot at a fixed frame. Negative offsets are dropped.
const Sfx: React.FC<{ src: string; from: number; volume: number; fps: number }> = ({ src, from, volume, fps }) => {
  if (from < 0) return null;
  return (
    <Sequence from={Math.round(from)} durationInFrames={Math.round(2 * fps)}>
      <Audio src={src} volume={volume} />
    </Sequence>
  );
};

// Heavy black outline so white caption text stays legible over any footage.
const CAPTION_STROKE = [
  '-2px -2px 0 #000', '2px -2px 0 #000', '-2px 2px 0 #000', '2px 2px 0 #000',
  '0 2px 8px rgba(0,0,0,0.9)', '0 0 14px rgba(0,0,0,0.85)',
].join(', ');

// Subtitle — center-lower kinetic caption. Scale-bounce pop-in, word-wrapped, gold-accented highlight.
const Subtitle: React.FC<{ text: string; highlight?: string }> = ({ text, highlight }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 4], [0, 1], { extrapolateRight: 'clamp' });
  const scale = interpolate(frame, [0, 5], [1.12, 1.0], { extrapolateRight: 'clamp' }); // bounce pop-in

  const clean = (w: string) => w.replace(/[.,!?;:'"“”()\[\]]/g, '').toLowerCase();
  const hl = highlight ? clean(highlight) : '';
  const words = text.split(/\s+/).filter(Boolean);

  return (
    <AbsoluteFill style={{ alignItems: 'center' }}>
      {/* ~58% vertical, inside safe side margins — not pinned to the very bottom. */}
      <div style={{ position: 'absolute', top: '58%', left: 0, right: 0, display: 'flex', justifyContent: 'center', padding: '0 64px' }}>
        <div
          style={{
            opacity,
            transform: `scale(${scale})`,
            maxWidth: 900,
            textAlign: 'center',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: 58,
            fontWeight: 800,
            lineHeight: 1.18,
            letterSpacing: -0.5,
            textShadow: CAPTION_STROKE,
            display: 'flex',
            flexWrap: 'wrap',
            justifyContent: 'center',
            columnGap: '0.28em',
          }}
        >
          {words.map((w, i) => {
            const c = clean(w);
            const isHl = hl.length > 0 && c.length > 0 && (c === hl || c.includes(hl) || hl.includes(c));
            return (
              <span key={i} style={{ color: isHl ? '#FFC400' : 'white' }}>
                {w}
              </span>
            );
          })}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// HookOverlay — the sound-off hook card during the hook window. Pops in at frame ~2, fades out
// before captions take over. High contrast (white + heavy stroke) over a subtle dark scrim.
const HookOverlay: React.FC<{ text: string; holdFrames: number }> = ({ text, holdFrames }) => {
  const frame = useCurrentFrame();
  const inOp = interpolate(frame, [2, 8], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const outStart = Math.max(9, holdFrames - 8);
  const outOp = interpolate(frame, [outStart, holdFrames - 1], [1, 0], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const opacity = Math.min(inOp, outOp);
  const scale = interpolate(frame, [2, 10], [0.86, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });

  return (
    <AbsoluteFill style={{ alignItems: 'center' }}>
      {/* Subtle dark scrim so the card reads over bright footage. */}
      <div
        style={{
          position: 'absolute', top: '18%', left: 0, right: 0, height: '40%', opacity,
          background: 'radial-gradient(ellipse at center, rgba(0,0,0,0.5) 0%, rgba(0,0,0,0) 72%)',
        }}
      />
      <div style={{ position: 'absolute', top: '30%', left: 0, right: 0, display: 'flex', justifyContent: 'center', padding: '0 60px' }}>
        <div
          style={{
            opacity,
            transform: `scale(${scale})`,
            maxWidth: 960,
            textAlign: 'center',
            color: 'white',
            fontFamily: 'Inter, system-ui, sans-serif',
            fontSize: 100,
            fontWeight: 900,
            lineHeight: 1.03,
            letterSpacing: -2,
            textTransform: 'uppercase',
            textShadow: CAPTION_STROKE,
          }}
        >
          {text}
        </div>
      </div>
    </AbsoluteFill>
  );
};

// AnimatedGptEndCard — the GPT-image end card with a pop-in logo/title lockup + subtle bg drift.
// Preserves the GPT image, matching-purple mask panel, and all Remotion overlays.
const AnimatedGptEndCard: React.FC<{
  endCard: EndCardProps;
  endCardImageSrc: string;
  endCardPanelColor?: string;
  holdFrames: number;
}> = ({ endCard, endCardImageSrc, endCardPanelColor, holdFrames }) => {
  const frame = useCurrentFrame();
  const popScale = interpolate(frame, [0, 8], [0.9, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const popOpacity = interpolate(frame, [0, 8], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const bgScale = interpolate(frame, [0, Math.max(1, holdFrames)], [1.0, 1.05], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });

  return (
    <AbsoluteFill>
      {/* GPT provides: purple bg + framed photo + Book now button. Subtle slow zoom drift. */}
      <Img
        src={endCardImageSrc}
        style={{ width: '100%', height: '100%', objectFit: 'cover', transform: `scale(${bgScale})` }}
      />
      {/* Matching-purple panel masks any stray text GPT baked into the top area. */}
      {endCardPanelColor && (
        <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 620, background: `linear-gradient(180deg, ${endCardPanelColor} 0%, ${endCardPanelColor} 88%, ${endCardPanelColor}00 100%)` }} />
      )}
      {/* Remotion overlays ONLY: logo + experience name + star rating (always correct). Pops in. */}
      <div style={{ position: 'absolute', top: 92, left: 72, right: 72, opacity: popOpacity, transform: `scale(${popScale})`, transformOrigin: 'left top' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
          <Img
            src={staticFile('headout-logo.png')}
            style={{ height: 56, width: 'auto', filter: 'brightness(0) invert(1)' }}
          />
          <span style={{ color: 'white', fontSize: 54, fontWeight: 800, letterSpacing: -1.5, fontFamily: 'Inter, system-ui, sans-serif' }}>
            headout
          </span>
        </div>
        {endCard.experienceName && (
          <div style={{ color: 'white', fontSize: 90, fontWeight: 800, letterSpacing: -2, lineHeight: 1.03, marginTop: 72, maxWidth: 860, fontFamily: 'Inter, system-ui, sans-serif', textShadow: '0 2px 20px rgba(0,0,0,0.22)' }}>
            {endCard.experienceName}
          </div>
        )}
        <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 26 }}>
          <StarRating rating={parseRating(endCard.ratingDisplay)} />
          <span style={{ color: '#F5B301', fontSize: 44, fontWeight: 700 }}>
            {(Math.round(parseRating(endCard.ratingDisplay) * 10) / 10).toString()}
          </span>
        </div>
        {/* Price — prominent, from script when available. */}
        {endCard.priceDisplay && (
          <div style={{ color: 'white', fontSize: 46, fontWeight: 600, marginTop: 28, fontFamily: 'Inter, system-ui, sans-serif', textShadow: '0 2px 16px rgba(0,0,0,0.22)' }}>
            {endCard.priceDisplay}
          </div>
        )}
        {/* USP badges — short selling points + cancellation, rendered as translucent pills. */}
        {(() => {
          const badges = [...(endCard.usps ?? [])];
          if (endCard.cancellationText && !badges.includes(endCard.cancellationText)) {
            badges.push(endCard.cancellationText);
          }
          if (badges.length === 0) return null;
          return (
            <div style={{ display: 'flex', flexWrap: 'wrap', gap: 12, marginTop: 20 }}>
              {badges.map((b, bi) => (
                <span
                  key={`usp-${bi}`}
                  style={{
                    background: 'rgba(255,255,255,0.15)',
                    color: 'white',
                    fontSize: 30,
                    fontWeight: 600,
                    padding: '10px 22px',
                    borderRadius: 999,
                    fontFamily: 'Inter, system-ui, sans-serif',
                  }}
                >
                  {b}
                </span>
              ))}
            </div>
          );
        })()}
      </div>
    </AbsoluteFill>
  );
};

const POSITION_STYLE: Record<'top' | 'center' | 'bottom', React.CSSProperties> = {
  top:    { justifyContent: 'flex-start', paddingTop: 120 },
  center: { justifyContent: 'center' },
  bottom: { justifyContent: 'flex-end', paddingBottom: 140 },
};

const TextOverlay: React.FC<{
  text: string;
  keyword: string;
  keywordColor: string;
  position: 'top' | 'center' | 'bottom';
}> = ({ text, keyword, keywordColor, position }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 8], [0, 1], { extrapolateRight: 'clamp' });

  const shadow = '0 2px 12px rgba(0,0,0,0.85)';

  return (
    <AbsoluteFill style={{
      alignItems: 'center',
      padding: '0 48px',
      ...POSITION_STYLE[position],
    }}>
      <div style={{ opacity, textAlign: 'center', fontFamily: 'Inter, system-ui, sans-serif' }}>
        {/* Setup line — white, smaller, regular weight */}
        {text !== '' && (
          <div style={{
            color: 'white',
            fontSize: 46,
            fontWeight: 500,
            lineHeight: 1.15,
            textShadow: shadow,
            marginBottom: 4,
          }}>
            {text}
          </div>
        )}
        {/* Keyword line — colored, large, bold italic */}
        <div style={{
          color: keywordColor,
          fontSize: 72,
          fontWeight: 900,
          fontStyle: 'italic',
          lineHeight: 1.1,
          textShadow: shadow,
        }}>
          {keyword}
        </div>
      </div>
    </AbsoluteFill>
  );
};
