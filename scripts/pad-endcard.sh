#!/usr/bin/env bash
set -euo pipefail

# pad-endcard.sh — pad a 2:3 end-card image to exactly 1080x1920, centered on a
# purple sampled from the image's own background so the seam is invisible.
#
# Usage: pad-endcard.sh <in.png> <out.png>
#
# Method (mirrors the proven repo session):
#   1. sample a background pixel from a clean area near the top of the input
#      (the end-card top third is intentionally empty purple)
#   2. scale the input to width 1080 preserving aspect (scale=1080:-2)
#   3. pad to 1080x1920, vertically centered, filling with the sampled purple

usage() {
  echo "usage: pad-endcard.sh <in.png> <out.png>" >&2
  exit 2
}

[ "$#" -eq 2 ] || usage
IN="$1"
OUT="$2"

[ -f "$IN" ] || { echo "error: input not found: $IN" >&2; exit 1; }
command -v ffmpeg  >/dev/null 2>&1 || { echo "error: ffmpeg not found in PATH"  >&2; exit 1; }
command -v ffprobe >/dev/null 2>&1 || { echo "error: ffprobe not found in PATH" >&2; exit 1; }

# --- 1. sample a clean background pixel near the top of the input ----------
# Crop a small patch from the top-center (clean empty purple), average it down
# to a single pixel, emit as raw RGB, and read the 3 bytes as hex.
RGB_HEX="$(
  ffmpeg -loglevel error -i "$IN" \
    -vf "crop=16:16:(iw/2-8):(ih/12),scale=1:1" \
    -frames:v 1 -f rawvideo -pix_fmt rgb24 - 2>/dev/null \
  | xxd -p | head -c 6
)"

if [ -z "${RGB_HEX}" ] || [ "${#RGB_HEX}" -lt 6 ]; then
  echo "warn: could not sample background; falling back to deep purple 2a1a4a" >&2
  RGB_HEX="2a1a4a"
fi
PAD_COLOR="#${RGB_HEX}"
echo "[pad-endcard] sampled background = ${PAD_COLOR}" >&2

# --- 2 + 3. scale to width 1080, pad to 1080x1920 centered on the color ----
ffmpeg -loglevel error -y -i "$IN" \
  -vf "scale=1080:-2,pad=1080:1920:0:(1920-ih)/2:color=${PAD_COLOR}" \
  -frames:v 1 "$OUT"

echo "[pad-endcard] wrote ${OUT} (1080x1920, pad ${PAD_COLOR})" >&2
