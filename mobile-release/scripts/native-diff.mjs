#!/usr/bin/env node
// Decide whether the current source can ship as an OTA update or needs a new binary.
//
// With runtimeVersion.policy "appVersion", an update reaches every installed binary whose
// app.json version matches. It is only safe when the native layer of those binaries matches
// the current source. This script records the native fingerprint (@expo/fingerprint) of every
// production build under its app version, and compares the current source against it.
//
//   --record  [--platform ios|android|all] [--build-id <id>] [--no-commit]
//   (default) [--platform ios|android|all]   compare
//
// Compare statuses: ota-compatible (exit 0), needs-build or unknown (exit 2), failed (exit 1).
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

export const recordPath = '.eas/native-fingerprints.json';

const platformsFor = platform => (platform === 'all' ? ['ios', 'android'] : [platform]);
const sourceKey = source => `${source.type}:${source.filePath ?? source.id}`;

// The version is the runtime key, so it is skipped here; package.json scripts, eas.json and
// expo.extra never reach the native project. Contents are never stored: app config can hold values.
export async function loadFingerprint(project, platform) {
  const require = createRequire(resolve(project, 'package.json'));
  let library;
  try { library = require('@expo/fingerprint'); } catch { library = createRequire(require.resolve('expo/package.json'))('@expo/fingerprint'); }
  const { createFingerprintAsync, DEFAULT_SOURCE_SKIPS, SourceSkips } = library;
  const sourceSkips = DEFAULT_SOURCE_SKIPS | SourceSkips.ExpoConfigVersions | SourceSkips.PackageJsonScriptsAll | SourceSkips.EasJson | SourceSkips.ExpoConfigExtraSection;
  const fingerprint = await createFingerprintAsync(project, { platforms: [platform], sourceSkips, silent: true });
  return { hash: fingerprint.hash, sources: Object.fromEntries(fingerprint.sources.map(source => [sourceKey(source), source.hash])) };
}

export function readAppVersion(project) {
  const version = JSON.parse(readFileSync(resolve(project, 'app.json'), 'utf8')).expo?.version;
  if (typeof version !== 'string' || !/^\d+\.\d+\.\d+$/.test(version)) throw new Error('app.json expo.version is missing or not x.y.z');
  return version;
}

export function readRecords(project) {
  const path = resolve(project, recordPath);
  if (!existsSync(path)) return { runtimes: {} };
  const records = JSON.parse(readFileSync(path, 'utf8'));
  if (!records || typeof records.runtimes !== 'object') throw new Error(`${recordPath} is invalid`);
  return records;
}

export function diffSources(recorded, current) {
  const keys = new Set([...Object.keys(recorded), ...Object.keys(current)]);
  const changes = [];
  for (const key of [...keys].sort()) {
    if (!(key in current)) changes.push({ source: key, change: 'removed' });
    else if (!(key in recorded)) changes.push({ source: key, change: 'added' });
    else if (recorded[key] !== current[key]) changes.push({ source: key, change: 'changed' });
  }
  return changes;
}

export async function compareProject(project, { platform = 'all' } = {}, fingerprint = loadFingerprint) {
  const runtime = readAppVersion(project);
  const records = readRecords(project);
  const platforms = [];
  for (const target of platformsFor(platform)) {
    const recorded = records.runtimes[runtime]?.[target];
    const current = await fingerprint(project, target);
    if (!recorded) {
      platforms.push({ platform: target, status: 'unknown', summary: `No production build is recorded for runtime ${runtime} on ${target}.` });
    } else if (recorded.hash === current.hash) {
      platforms.push({ platform: target, status: 'ota-compatible', summary: `Native layer matches the ${target} build recorded at ${recorded.commit ?? 'an unknown commit'}.` });
    } else {
      platforms.push({ platform: target, status: 'needs-build', summary: `Native layer changed since the ${target} build recorded at ${recorded.commit ?? 'an unknown commit'}.`, changes: diffSources(recorded.sources ?? {}, current.sources) });
    }
  }
  const statuses = platforms.map(p => p.status);
  const status = statuses.includes('needs-build') ? 'needs-build' : statuses.includes('unknown') ? 'unknown' : 'ota-compatible';
  const nextAction = {
    'ota-compatible': `Publish an OTA update for runtime ${runtime}; no new binary is needed.`,
    'needs-build': 'A native input changed: ship a new binary (release:prepare, then build), or revert the native change to keep shipping by OTA.',
    unknown: `Nothing proves runtime ${runtime} matches the installed binaries. Compare the source against the commit of the last ${runtime} build for native inputs (dependencies with native code, config plugins, app.json native fields, icons/splash); when none changed, record a baseline from that commit with --record --no-commit, otherwise ship a new binary.`,
  }[status];
  return { status, runtime, platforms, nextAction };
}

function gitHead(project) {
  const result = spawnSync('git', ['rev-parse', '--short', 'HEAD'], { cwd: project, encoding: 'utf8' });
  return result.status === 0 ? result.stdout.trim() : null;
}

function commitRecord(project, runtime) {
  const git = args => spawnSync('git', args, { cwd: project, encoding: 'utf8' });
  if (git(['rev-parse', '--is-inside-work-tree']).status !== 0) return false;
  if (git(['add', '--', recordPath]).status !== 0) throw new Error(`git add ${recordPath} failed`);
  if (git(['diff', '--cached', '--quiet', '--', recordPath]).status === 0) return false;
  if (git(['commit', '-m', `chore: record native fingerprint for ${runtime}`, '--', recordPath]).status !== 0) throw new Error(`git commit ${recordPath} failed`);
  return true;
}

export async function recordProject(project, { platform = 'all', buildId = null, commit = true } = {}, fingerprint = loadFingerprint) {
  const runtime = readAppVersion(project);
  const records = readRecords(project);
  const head = gitHead(project);
  records.runtimes[runtime] ??= {};
  for (const target of platformsFor(platform)) {
    const current = await fingerprint(project, target);
    records.runtimes[runtime][target] = { hash: current.hash, commit: head, buildId, recordedAt: new Date().toISOString(), sources: current.sources };
  }
  const path = resolve(project, recordPath);
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, `${JSON.stringify(records, null, 2)}\n`);
  const committed = commit ? commitRecord(project, runtime) : false;
  return { status: 'recorded', runtime, platforms: platformsFor(platform), commit: head, committed };
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const exit = { 'ota-compatible': 0, recorded: 0, 'needs-build': 2, unknown: 2, failed: 1 };
  try {
    const { values } = parseArgs({ options: { project: { type: 'string', default: '.' }, platform: { type: 'string', default: 'all' }, record: { type: 'boolean' }, 'build-id': { type: 'string' }, 'no-commit': { type: 'boolean' } } });
    if (!['ios', 'android', 'all'].includes(values.platform)) throw new Error('Use --platform ios|android|all.');
    const project = resolve(values.project);
    const result = values.record
      ? await recordProject(project, { platform: values.platform, buildId: values['build-id'] ?? null, commit: !values['no-commit'] })
      : await compareProject(project, { platform: values.platform });
    console.log(JSON.stringify(result, null, 2));
    process.exitCode = exit[result.status];
  } catch (error) {
    console.log(JSON.stringify({ status: 'failed', summary: error.message, nextAction: 'Install dependencies (expo ships @expo/fingerprint), check app.json and the record file, then rerun.' }));
    process.exitCode = 1;
  }
}
