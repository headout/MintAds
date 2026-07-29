import React from 'react';
import { AbsoluteFill, Audio, Img, OffthreadVideo, Sequence, interpolate, staticFile, useCurrentFrame } from 'remotion';
import { EndCard, EndCardProps, StarRating, parseRating } from './EndCard';

const MUSIC_FILES: Record<string, string> = {
  wanderlust_folk:   'wanderlust-justin-lee-main-version-29117-01-40.mp3',
  good_times_upbeat: 'let-good-times-roll-ra-main-version-02-57-13553.mp3',
  blue_sunset_house: 'blue-sunset-matrika-main-version-45592-02-16.mp3',
};

// Background-music levels: ducked hard under dialogue, swelled on the (dialogue-free) end card.
// The bed also rises gently across the body block (see the volume fn below): the mid-section is
// where perceived pace sags, and a slow build adds felt momentum without touching the edit.
// END_CARD level is deliberately modest — the end card was reported as "too loud" at 0.18.
const DUCKED_MUSIC_VOL = 0.10;
const BODY_PEAK_MUSIC_VOL = 0.14;
const END_CARD_MUSIC_VOL = 0.15;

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
  subtitles?: Array<{ text: string; startSec: number; endSec: number }>;
  fps: number;
}

export const AdComposition: React.FC<AdProps> = ({
  clips,
  voSegments,
  bgMusicTheme,
  textOverlays,
  endCard,
  endCardImageSrc,
  endCardPanelColor,
  subtitles,
  fps,
}) => {
  // Pre-compute clip frame offsets — clips must arrive sorted by sceneId
  let acc = 0;
  const clipsWithOffsets = clips.map((clip) => {
    const startFrame = acc;
    const durationFrames = Math.round(clip.durationSec * fps);
    acc += durationFrames;
    return { ...clip, startFrame, durationFrames };
  });
  const endCardStartFrame = acc;
  const endCardDurationFrames = Math.round(4 * fps);

  // End of the hook clip — the music bed stays ducked through the hook, then builds across the
  // body block. Falls back to the first clip (or frame 0) if no scene is tagged as the hook.
  const hookClip = clipsWithOffsets.find(c => c.beat === 'hook') ?? clipsWithOffsets[0];
  const hookEndFrame = hookClip ? hookClip.startFrame + hookClip.durationFrames : 0;

  // Map sceneId → clip startFrame and durationFrames for VO placement and bounding
  const sceneStartFrame = new Map<number, number>(
    clipsWithOffsets.map(c => [c.sceneId, c.startFrame]),
  );
  const sceneFrameCount = new Map<number, number>(
    clipsWithOffsets.map(c => [c.sceneId, c.durationFrames]),
  );

  return (
    <AbsoluteFill style={{ backgroundColor: 'black' }}>
      {/* Video clips.
          Creator (lip-sync) clips are generated with the dialogue baked in, so their audio is
          co-born and perfectly synced to the mouth — play it (volume 1) and skip their VO track.
          Faceless b-roll clips are silent — their ElevenLabs VO plays from the track below. */}
      {clipsWithOffsets.map((clip, i) => (
        <Sequence
          from={clip.startFrame}
          durationInFrames={clip.durationFrames}
          key={`clip-${i}`}
        >
          <OffthreadVideo
            src={clip.src}
            volume={clip.lipSync ? 1 : 0}
            style={{ width: '100%', height: '100%', objectFit: 'cover' }}
          />
        </Sequence>
      ))}

      {/* End card — GPT image + a Remotion logo lockup overlaid (GPT frequently drops the logo) */}
      <Sequence from={endCardStartFrame} durationInFrames={endCardDurationFrames}>
        {endCardImageSrc ? (
          <AbsoluteFill>
            {/* GPT provides: purple bg + framed photo + Book now button. */}
            <Img
              src={endCardImageSrc}
              style={{ width: '100%', height: '100%', objectFit: 'cover' }}
            />
            {/* Matching-purple panel masks any stray text GPT baked into the top area. */}
            {endCardPanelColor && (
              <div style={{ position: 'absolute', top: 0, left: 0, right: 0, height: 620, background: `linear-gradient(180deg, ${endCardPanelColor} 0%, ${endCardPanelColor} 88%, ${endCardPanelColor}00 100%)` }} />
            )}
            {/* Remotion overlays ONLY: logo + experience name + star rating (always correct). */}
            <div style={{ position: 'absolute', top: 92, left: 72, right: 72 }}>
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
              {/* Rating — only when the script actually supplies one. parseRating() falls back
                  to 5 on an empty string, so an unguarded row renders a fabricated 5★ for rows
                  whose review base is too thin to claim a rating at all. */}
              {endCard.ratingDisplay && (
                <div style={{ display: 'flex', alignItems: 'center', gap: 16, marginTop: 26 }}>
                  <StarRating rating={parseRating(endCard.ratingDisplay)} />
                  <span style={{ color: '#F5B301', fontSize: 44, fontWeight: 700 }}>
                    {(Math.round(parseRating(endCard.ratingDisplay) * 10) / 10).toString()}
                  </span>
                </div>
              )}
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
        ) : (
          <EndCard {...endCard} />
        )}
      </Sequence>

      {/* VO audio — ElevenLabs segment for faceless scenes only.
          Creator scenes carry their own co-born audio (played above). */}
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

      {/* Background music — ducked under dialogue, swells on the (dialogue-free) end card */}
      {bgMusicTheme && MUSIC_FILES[bgMusicTheme] && (
        <Audio
          src={staticFile(MUSIC_FILES[bgMusicTheme])}
          volume={(f) =>
            interpolate(
              f,
              [
                0,                                              // hook — ducked hard under the opening line
                Math.round(hookEndFrame),                       // body block starts
                endCardStartFrame,                              // body peak, just before the payoff resolves
                endCardStartFrame + Math.round(0.4 * fps),      // ease into the end card
              ],
              [DUCKED_MUSIC_VOL, DUCKED_MUSIC_VOL, BODY_PEAK_MUSIC_VOL, END_CARD_MUSIC_VOL],
              { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' },
            )
          }
        />
      )}

      {/* Subtitles — one short phrase at a time, fixed lower-third, synced to the audio.
          Sequential cues (no overlap); replaces the old keyword text overlays. */}
      {(subtitles ?? []).map((cue, i) => {
        // Clamp each cue to the content region so subtitles never spill onto the end card.
        const startF = Math.round(cue.startSec * fps);
        const endF = Math.min(Math.round(cue.endSec * fps), endCardStartFrame);
        if (endF <= startF) return null;
        return (
          <Sequence from={startF} durationInFrames={endF - startF} key={`sub-${i}`}>
            <Subtitle text={cue.text} />
          </Sequence>
        );
      })}
    </AbsoluteFill>
  );
};

// Subtitle — fixed lower-third caption, one phrase at a time, quick fade-in.
const Subtitle: React.FC<{ text: string }> = ({ text }) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 4], [0, 1], { extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ justifyContent: 'flex-end', alignItems: 'center', paddingBottom: 300 }}>
      <div
        style={{
          opacity,
          maxWidth: 880,
          textAlign: 'center',
          color: 'white',
          fontFamily: 'Inter, system-ui, sans-serif',
          fontSize: 52,
          fontWeight: 700,
          lineHeight: 1.22,
          letterSpacing: -0.5,
          padding: '14px 30px',
          borderRadius: 18,
          background: 'rgba(0,0,0,0.45)',
          textShadow: '0 2px 10px rgba(0,0,0,0.55)',
        }}
      >
        {text}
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
