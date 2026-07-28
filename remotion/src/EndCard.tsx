import React from 'react';
import { AbsoluteFill, Img, interpolate, staticFile, useCurrentFrame } from 'remotion';

// Headout brand purple (reference end-card look)
const GOLD = '#F5B301';

export interface EndCardProps {
  priceDisplay: string;
  ratingDisplay: string;
  reviewCountDisplay: string;
  ctaText: string;
  brandLogo: boolean;
  cancellationText: string | null;
  experienceImageSrc?: string;
  experienceName?: string;
  usps?: string[];
}

// Parse the numeric rating out of strings like "4.5★" / "4.5" → 4.5
export function parseRating(ratingDisplay: string): number {
  const m = ratingDisplay.match(/[\d.]+/);
  const n = m ? parseFloat(m[0]) : NaN;
  return isNaN(n) ? 5 : Math.max(0, Math.min(5, n));
}

// Gold star row with fractional fill (e.g. 4.5 → 4 full + 1 half).
export const StarRating: React.FC<{ rating: number }> = ({ rating }) => {
  const pct = (rating / 5) * 100;
  const stars = '★★★★★';
  return (
    <div style={{ position: 'relative', display: 'inline-block', lineHeight: 1 }}>
      <div style={{ color: 'rgba(255,255,255,0.28)', fontSize: 46, letterSpacing: 4 }}>
        {stars}
      </div>
      <div
        style={{
          position: 'absolute',
          top: 0,
          left: 0,
          width: `${pct}%`,
          overflow: 'hidden',
          whiteSpace: 'nowrap',
          color: GOLD,
          fontSize: 46,
          letterSpacing: 4,
        }}
      >
        {stars}
      </div>
    </div>
  );
};

export const EndCard: React.FC<EndCardProps> = ({
  ratingDisplay,
  brandLogo,
  experienceImageSrc,
  experienceName,
}) => {
  const frame = useCurrentFrame();
  const opacity = interpolate(frame, [0, 14], [0, 1], { extrapolateRight: 'clamp' });
  const rise = interpolate(frame, [0, 18], [28, 0], { extrapolateRight: 'clamp' });

  const rating = parseRating(ratingDisplay);
  const ratingText = (Math.round(rating * 10) / 10).toString();

  return (
    <AbsoluteFill
      style={{
        opacity,
        background:
          'linear-gradient(165deg, #6d28d9 0%, #5a1fbe 34%, #431499 68%, #2b0a70 100%)',
        fontFamily: 'Inter, system-ui, -apple-system, sans-serif',
      }}
    >
      {/* soft top glow for depth */}
      <AbsoluteFill
        style={{
          background:
            'radial-gradient(90% 55% at 50% 12%, rgba(150,90,255,0.45) 0%, rgba(150,90,255,0) 60%)',
        }}
      />

      <div
        style={{
          position: 'absolute',
          inset: 0,
          padding: '96px 72px 110px',
          display: 'flex',
          flexDirection: 'column',
          transform: `translateY(${rise}px)`,
        }}
      >
        {/* Logo lockup — blimp icon forced white + wordmark */}
        {brandLogo && (
          <div style={{ display: 'flex', alignItems: 'center', gap: 16 }}>
            <Img
              src={staticFile('headout-logo.png')}
              style={{ height: 62, width: 'auto', filter: 'brightness(0) invert(1)' }}
            />
            <span
              style={{
                color: 'white',
                fontSize: 60,
                fontWeight: 800,
                letterSpacing: -1.5,
                lineHeight: 1,
              }}
            >
              headout
            </span>
          </div>
        )}

        {/* Title */}
        {experienceName && (
          <div
            style={{
              color: 'white',
              fontSize: 96,
              fontWeight: 800,
              letterSpacing: -2,
              lineHeight: 1.02,
              marginTop: 96,
              maxWidth: 920,
              textShadow: '0 2px 24px rgba(0,0,0,0.18)',
            }}
          >
            {experienceName}
          </div>
        )}

        {/* Rating */}
        <div style={{ display: 'flex', alignItems: 'center', gap: 18, marginTop: 34 }}>
          <StarRating rating={rating} />
          <span style={{ color: GOLD, fontSize: 46, fontWeight: 700 }}>{ratingText}</span>
        </div>

        {/* Framed hero photo — notched rounded frame */}
        <div style={{ flex: 1, display: 'flex', alignItems: 'center', marginTop: 56 }}>
          <div
            style={{
              width: '100%',
              aspectRatio: '1 / 1.02',
              clipPath:
                'polygon(0% 11%, 6% 5%, 43% 5%, 50% 0%, 57% 5%, 94% 5%, 100% 11%, 100% 93%, 94% 100%, 6% 100%, 0% 93%)',
              background: 'rgba(255,255,255,0.10)',
              filter: 'drop-shadow(0 24px 60px rgba(0,0,0,0.35))',
            }}
          >
            {experienceImageSrc && (
              <Img
                src={experienceImageSrc}
                style={{ width: '100%', height: '100%', objectFit: 'cover' }}
              />
            )}
          </div>
        </div>

        {/* Book now button */}
        <div
          style={{
            marginTop: 48,
            alignSelf: 'flex-start',
            background: 'white',
            color: '#1b1b1f',
            borderRadius: 60,
            padding: '30px 64px',
            fontSize: 44,
            fontWeight: 800,
            letterSpacing: -0.5,
            boxShadow: '0 16px 40px rgba(0,0,0,0.22)',
          }}
        >
          Book now
        </div>
      </div>
    </AbsoluteFill>
  );
};
