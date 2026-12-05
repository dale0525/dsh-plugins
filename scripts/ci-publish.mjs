#!/usr/bin/env node
/**
 * CI publish orchestrator for the dsh-plugins monorepo.
 *
 * Publishes every package in dependency-layer order, running the packages within
 * a layer concurrently. Layers come from resolvePublishLevels (see publish.mjs):
 * a dependency is always one layer before its dependent, so publishing a whole
 * layer at once never races the registry resolution of a package another one
 * needs.
 *
 * Why this exists rather than leaving `npm publish` calls in the workflow YAML:
 * the expensive part of a release is not the publish command but polling the
 * registry until each new version resolves (measured 100-130s per package,
 * mostly TARBALL/CDN propagation -- a staged publish never resolves at all).
 * That wait is unavoidable, but serialising it behind unrelated packages is not,
 * and doing the polling in shell made it awkward to keep per-package failure
 * handling and the dependency order honest. Here it is one module, unit-tested
 * against a fake npm, with the same guarantees the shell loop had.
 *
 * Auth stays OIDC (trusted publishing): this script only shells out to `npm`,
 * exactly as the workflow did. It never holds a token.
 */
import { spawn } from 'node:child_process'
import { dirname, resolve as resolvePath } from 'node:path'
import { fileURLToPath } from 'node:url'
import { resolvePublishLevels } from './publish.mjs'

const SCRIPT_DIR = dirname(fileURLToPath(import.meta.url))

// 15 minutes, not 5: registry propagation outlasts the publish command by an
// unbounded margin. Measured 2026-09-24 (run 35973392248) -- a package became
// resolvable ~355s after the publish notice, while an earlier 5-minute window
// gave up at 306s and failed a healthy publish.
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000
// Poll faster than the old 15s floor: most packages resolve within the first
// few tries and each resolved package is a package we no longer wait on, so a
// shorter interval is directly less dead time on the critical path.
const DEFAULT_POLL_INTERVAL_MS = 5 * 1000

/** Run a command, resolving with its exit code (never throws on non-zero). */
function run(cmd, args, { cwd, env, stdio = 'inherit' } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { cwd, env: env ?? process.env, stdio })
    child.on('error', reject)
    child.on('close', (code) => resolve(code ?? 1))
  })
}

async function isResolvable(name, version, npmBin, env) {
  // `--prefer-online` bypasses the metadata cache: a fresh publish is exactly
  // the case where the cache is stale, so the plain lookup would miss it.
  // Output is discarded: this runs on every poll of every package, and the
  // version string it prints would drown the real progress lines.
  const code = await run(npmBin, ['view', `${name}@${version}`, 'version', '--prefer-online'], {
    env,
    stdio: 'ignore',
  })
  return code === 0
}

async function publishOne(entry, { npmBin, pollIntervalMs, timeoutMs, env }) {
  const { dir, name, version } = entry

  if (await isResolvable(name, version, npmBin, env)) {
    console.log(`${name}@${version} already published -- skipping`)
    return
  }

  console.log(`publishing ${name}@${version}`)
  const code = await run(npmBin, ['publish', '--access', 'public'], { cwd: dir, env })
  if (code !== 0) {
    throw new Error(`${name}@${version}: npm publish exited ${code}`)
  }

  // npm publish exits 0 for a STAGED publish too, so the exit code cannot tell a
  // live release from one awaiting approval. Poll the registry until the exact
  // version resolves; a staged version never becomes visible, so this is the
  // only real gate.
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (await isResolvable(name, version, npmBin, env)) {
      console.log(`${name}@${version} is live`)
      return
    }
    await new Promise((r) => setTimeout(r, pollIntervalMs))
  }
  throw new Error(
    `${name}@${version} is still not resolvable after ${Math.round(timeoutMs / 1000)}s. ` +
      'Usually a publish held for approval (staged): approve the staged version, ' +
      'or turn staged publishing off for this package, then re-run.',
  )
}

/**
 * Publish every entry, layer by layer; within a layer, all at once. Rejects on
 * the first failure -- a failed layer stops the run before any later layer
 * publishes, so a partial release is one contiguous prefix of the order (the
 * idempotent skip makes `gh run rerun --failed` safe).
 */
export async function runPublish({
  root = resolvePath(SCRIPT_DIR, '..'),
  levels = resolvePublishLevels(root),
  npmBin = 'npm',
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  timeoutMs = DEFAULT_TIMEOUT_MS,
  env = process.env,
} = {}) {
  for (const [index, level] of levels.entries()) {
    console.log(`=== layer ${index + 1}/${levels.length}: ${level.map((p) => p.name).join(', ')} ===`)
    try {
      await Promise.all(level.map((entry) => publishOne(entry, { npmBin, pollIntervalMs, timeoutMs, env })))
    } catch (error) {
      // Promise.all rejects on the first failure, but sibling publishes in the
      // same layer keep running in the background. Surface the failure and stop
      // issuing new work; the process exits non-zero, which is what matters.
      console.error(`[publish] ERROR ${error.message}`)
      throw error
    }
  }
  console.log('[publish] all layers published')
}

function main() {
  runPublish().catch(() => process.exit(1))
}

if (process.argv[1] && resolvePath(process.argv[1]) === resolvePath(fileURLToPath(import.meta.url))) {
  main()
}
