import path from 'path';

// Single source of truth for the data/runs directory.
// In production set DATA_DIR to a persistent volume mount (e.g. /data on Railway).
// In local dev leave DATA_DIR unset — falls back to the monorepo data/ directory.
export const DATA_RUNS_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR, 'runs')
  : path.resolve(__dirname, '../../data/runs');

// Repo-relative campaign output directory (independent of DATA_RUNS_DIR, which
// may point at a mounted volume in prod). Finished ads are collected here under
// "UGC Campaign/<City>/<name>.mp4".
export const REPO_ROOT = path.resolve(__dirname, '../..');
export const UGC_CAMPAIGN_DIR = path.join(REPO_ROOT, 'UGC Campaign');
