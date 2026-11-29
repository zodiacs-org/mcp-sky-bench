/**
 * Repository-relative paths. Every entry point resolves its files from here,
 * so a fresh clone works from any directory on any machine.
 *
 * Environment overrides (relative values resolve against the working directory):
 *   SKY_BENCH_SOURCE_VECTORS     CC0 source vectors (default: vectors/source/0.3.0)
 *   SKY_BENCH_REGISTRY_SNAPSHOT  registry snapshot read by the census
 *                                (default: data/registry-census.json)
 *   SKY_BENCH_RESULTS_DIR        where benchmark results are written (default: results)
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = fileURLToPath(new URL('..', import.meta.url));
export const VECTOR_PACK_PATH = path.join(ROOT, 'vectors', 'mcp-sky-bench-v0.1.0.json');
export const RESULTS_DIR = process.env.SKY_BENCH_RESULTS_DIR ? path.resolve(process.env.SKY_BENCH_RESULTS_DIR) : path.join(ROOT, 'results');
export const SCORECARD_PATH = path.join(ROOT, 'SCORECARD.md');
export const CENSUS_PATH = path.join(ROOT, 'data', 'registry-census.json');
export const REFERENCE_SERVER_PATH = path.join(ROOT, 'reference-server', 'server.mjs');

export const SOURCE_VECTOR_FILES = [
  'L1-positions.json',
  'L2-houses-angles.json',
  'L3-time-calendars.json',
  'L4-events.json',
];

function fromEnv(name, fallbackRelativeToRoot) {
  const value = process.env[name];
  return value ? path.resolve(value) : path.join(ROOT, fallbackRelativeToRoot);
}

export function sourceVectorsDir() {
  return fromEnv('SKY_BENCH_SOURCE_VECTORS', path.join('vectors', 'source', '0.3.0'));
}

export function registrySnapshotPath() {
  return fromEnv('SKY_BENCH_REGISTRY_SNAPSHOT', path.join('data', 'registry-census.json'));
}

/** Throws a one-line, actionable error when a required input is missing. */
export function requirePath(p, what, envName) {
  if (fs.existsSync(p)) return p;
  const hint = envName ? ` Set ${envName} to its location, or restore it from the repository.` : ' Restore it from the repository.';
  throw new Error(`Missing ${what}: ${p}.${hint}`);
}

export function readJson(p) {
  return JSON.parse(fs.readFileSync(p, 'utf8'));
}
