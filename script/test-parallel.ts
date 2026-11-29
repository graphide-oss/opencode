import fs from "fs/promises"
import fsSync from "fs"
import os from "os"
import path from "path"

const TEST_FILE_RE = /(?:\.|_)(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs)$/
const IGNORE_DIRS = new Set(["node_modules", "dist", ".git", "e2e", "component-tests"])

interface Options {
  workers: number
  root: string
  isolateHome: boolean
  soloFiles: Set<string>
  concurrentFiles: Set<string>
  splitPatterns: Map<string, string[]>
  bunArgs: string[]
}

function parseArgs(argv: string[]): Options {
  let workers = 0
  let root = "."
  let isolateHome = false
  const soloFiles = new Set<string>()
  const concurrentFiles = new Set<string>()
  const splitPatterns = new Map<string, string[]>()
  const bunArgs: string[] = []

  let i = 0
  while (i < argv.length) {
    const arg = argv[i]
    if (arg === "--") {
      bunArgs.push(...argv.slice(i + 1))
      break
    }
    if (arg === "--workers" && i + 1 < argv.length) {
      workers = Number(argv[++i])
    } else if (arg === "--batch" && i + 1 < argv.length) {
      // Accepted for backwards compatibility; static bin-packing is used.
      i++
    } else if (arg === "--root" && i + 1 < argv.length) {
      root = argv[++i]
    } else if (arg === "--isolate-home") {
      isolateHome = true
    } else if ((arg === "--solo-file" || arg === "--priority-file") && i + 1 < argv.length) {
      soloFiles.add(argv[++i])
    } else if (arg === "--concurrent-file" && i + 1 < argv.length) {
      const f = argv[++i]
      concurrentFiles.add(f)
      soloFiles.add(f)
    } else if (arg === "--split-pattern" && i + 1 < argv.length) {
      const raw = argv[++i]
      const sep = raw.indexOf("::")
      if (sep > 0) {
        const file = raw.slice(0, sep)
        const pattern = raw.slice(sep + 2)
        const list = splitPatterns.get(file) ?? []
        list.push(pattern)
        splitPatterns.set(file, list)
      }
    } else {
      bunArgs.push(arg)
    }
    i++
  }

  return { workers, root, isolateHome, soloFiles, concurrentFiles, splitPatterns, bunArgs }
}

async function discoverTestFiles(rootDir: string): Promise<Array<{ file: string; size: number }>> {
  const results: Array<{ file: string; size: number }> = []
  async function walk(dir: string) {
    let entries
    try {
      entries = await fs.readdir(dir, { withFileTypes: true })
    } catch {
      return
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name)
      if (entry.isDirectory()) {
        if (!IGNORE_DIRS.has(entry.name)) {
          await walk(full)
        }
      } else if (entry.isFile() && TEST_FILE_RE.test(entry.name)) {
        const stat = await fs.stat(full)
        results.push({ file: "./" + path.relative(process.cwd(), full), size: stat.size })
      }
    }
  }
  await walk(path.resolve(process.cwd(), rootDir))
  results.sort((a, b) => b.size - a.size || a.file.localeCompare(b.file))
  return results
}

function buildSanitizedEnv(home: string, temporary: string): Record<string, string | undefined> {
  return {
    ...Object.fromEntries(
      Object.entries(process.env).filter(([name]) => {
        if (process.env.RECORD === "true" && name === "OPENAI_API_KEY") return true
        if (
          /^(?:AWS|AZURE|GOOGLE|GCP|GCLOUD|VERTEX|OPENAI|ANTHROPIC|GEMINI|XAI|CLOUDFLARE|CF_AIG|SNOWFLAKE|AICORE|GITLAB|NPM_CONFIG)_/i.test(
            name,
          )
        ) {
          return false
        }
        return !/(?:^|_)(?:API_KEY|AUTHORIZATION|TOKEN|SECRET|PASSWORD|CREDENTIALS?)$/i.test(name)
      }),
    ),
    HOME: home,
    OPENCODE_TEST_HOME: home,
    XDG_CONFIG_HOME: path.join(home, ".config"),
    XDG_DATA_HOME: path.join(home, ".local", "share"),
    XDG_CACHE_HOME: path.join(home, ".cache"),
    XDG_STATE_HOME: path.join(home, ".local", "state"),
    OPENCODE_CONFIG_DIR: path.join(home, ".config", "opencode"),
    OPENCODE_CONFIG: undefined,
    OPENCODE_CONFIG_CONTENT: undefined,
    TMPDIR: temporary,
    ...(process.platform === "win32" ? { USERPROFILE: home, TMP: temporary, TEMP: temporary } : {}),
  }
}

interface Shard {
  label: string
  files: string[]
  concurrent: boolean
  testNamePattern?: string
  splitPart: boolean
}

const opts = parseArgs(process.argv.slice(2))
const start = performance.now()
const files = await discoverTestFiles(opts.root)

if (files.length === 0) {
  console.error(`test-parallel: no test files found under ${opts.root}`)
  process.exit(1)
}

const defaultWorkers = files.length <= 15 ? 1 : files.length <= 70 ? 5 : files.length <= 250 ? 8 : 12
const targetShards = Math.min(files.length, opts.workers > 0 ? opts.workers : defaultWorkers)

const shards: Shard[] = []
const handled = new Set<string>()
let expectedReportedFiles = files.length

for (const entry of files) {
  const patterns = opts.splitPatterns.get(entry.file)
  if (patterns && patterns.length > 0) {
    handled.add(entry.file)
    // Each split pattern runs the same file and reports 1 file, so adjust expected sum.
    expectedReportedFiles += patterns.length - 1
    for (let pIdx = 0; pIdx < patterns.length; pIdx++) {
      shards.push({
        label: `${entry.file}[${pIdx + 1}/${patterns.length}]`,
        files: [entry.file],
        concurrent: false,
        testNamePattern: patterns[pIdx],
        splitPart: true,
      })
    }
  } else if (opts.soloFiles.has(entry.file)) {
    handled.add(entry.file)
    shards.push({
      label: entry.file,
      files: [entry.file],
      concurrent: opts.concurrentFiles.has(entry.file),
      splitPart: false,
    })
  }
}

const remaining = files.filter((f) => !handled.has(f.file))
if (remaining.length > 0) {
  const poolCount = Math.min(remaining.length, Math.max(1, targetShards - shards.length))
  const bins: Array<{ files: string[]; bytes: number }> = Array.from({ length: poolCount }, () => ({
    files: [],
    bytes: 0,
  }))
  for (const entry of remaining) {
    bins.sort((a, b) => a.bytes - b.bytes)
    bins[0].files.push(entry.file)
    bins[0].bytes += entry.size
  }
  for (const bin of bins) {
    if (bin.files.length > 0) {
      shards.push({
        label: `${bin.files[0]}${bin.files.length > 1 ? `+${bin.files.length - 1}` : ""}`,
        files: bin.files,
        concurrent: false,
        splitPart: false,
      })
    }
  }
}

const slotDir = process.env.OPENCODE_TEST_SLOT_DIR || ""
const maxSlots = Number(process.env.OPENCODE_TEST_MAX_SLOTS || "0")
const rampSlots = Number(process.env.OPENCODE_TEST_RAMP_SLOTS || "0")
const rampSeconds = Number(process.env.OPENCODE_TEST_RAMP_SECONDS || "0")
const startEpoch = Number(process.env.OPENCODE_TEST_START_EPOCH || "0")

function currentSlotLimit(): number {
  if (rampSlots > 0 && rampSeconds > 0 && startEpoch > 0) {
    const elapsed = Date.now() / 1000 - startEpoch
    if (elapsed < rampSeconds) return Math.min(maxSlots, rampSlots)
  }
  return maxSlots
}

async function acquireSlot(): Promise<string | null> {
  if (!slotDir || maxSlots <= 0) return null
  let cursor = Math.floor(Math.random() * maxSlots)
  while (true) {
    const limit = currentSlotLimit()
    for (let k = 0; k < limit; k++) {
      const idx = (cursor + k) % limit
      const p = path.join(slotDir, `s${idx}`)
      try {
        fsSync.mkdirSync(p)
        return p
      } catch {
        // busy
      }
    }
    cursor = (cursor + 1) % Math.max(1, limit)
    await Bun.sleep(15)
  }
}

function releaseSlot(slotPath: string | null) {
  if (!slotPath) return
  try {
    fsSync.rmdirSync(slotPath)
  } catch {}
}

const origGitConfig = process.env.HOME ? path.join(process.env.HOME, ".gitconfig") : ""
const hasGitConfig = origGitConfig !== "" && fsSync.existsSync(origGitConfig)

let totalPass = 0
let totalFail = 0
let totalSkip = 0
let totalTests = 0
let reportedFiles = 0
let failed = false
const shardTimings: Array<{ ms: number; label: string }> = []

async function runShard(shard: Shard) {
  if (!shard.splitPart && shard.files.length > 1) {
    // Let solo and split heavy shards claim global slots first.
    await Bun.sleep(40)
  }
  const slot = await acquireSlot()
  let home = ""
  let env: Record<string, string | undefined> = process.env
  try {
    if (opts.isolateHome) {
      home = await fs.mkdtemp(path.join(os.tmpdir(), "oc-"))
      const temporary = path.join(home, "tmp")
      await fs.mkdir(temporary)
      if (hasGitConfig) {
        await fs.copyFile(origGitConfig, path.join(home, ".gitconfig")).catch(() => {})
      }
      env = buildSanitizedEnv(home, temporary)
    }

    const extra: string[] = []
    if (shard.concurrent) extra.push("--concurrent", "--max-concurrency=4")
    if (shard.testNamePattern) extra.push("--test-name-pattern", shard.testNamePattern)

    const t0 = performance.now()
    const proc = Bun.spawn({
      cmd: [process.execPath, "test", ...extra, ...opts.bunArgs, ...shard.files],
      env,
      stdout: "pipe",
      stderr: "pipe",
    })
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ])
    const dt = performance.now() - t0
    shardTimings.push({ ms: dt, label: shard.label })

    const combined = stdout + "\n" + stderr
    const ranMatches = [...combined.matchAll(/Ran (\d+) tests? across (\d+) files?\./g)]
    for (const m of ranMatches) {
      totalTests += Number(m[1])
      reportedFiles += Number(m[2])
    }
    const passMatches = [...combined.matchAll(/^\s*(\d+)\s+pass$/gm)]
    for (const m of passMatches) totalPass += Number(m[1])
    const failMatches = [...combined.matchAll(/^\s*(\d+)\s+fail$/gm)]
    for (const m of failMatches) totalFail += Number(m[1])
    const skipMatches = [...combined.matchAll(/^\s*(\d+)\s+skip$/gm)]
    for (const m of skipMatches) totalSkip += Number(m[1])

    if (code !== 0) {
      failed = true
      console.error(`\n[FAILED shard exit=${code}] ${shard.label}`)
      if (stdout.trim()) console.error(stdout)
      if (stderr.trim()) console.error(stderr)
    }
  } finally {
    releaseSlot(slot)
    if (home) {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {})
    }
  }
}

await Promise.all(shards.map((s) => runShard(s)))

const wallSec = ((performance.now() - start) / 1000).toFixed(2)
shardTimings.sort((a, b) => b.ms - a.ms)
const top3 = shardTimings
  .slice(0, 3)
  .map((b) => `${b.label}=${(b.ms / 1000).toFixed(1)}s`)
  .join(", ")

console.log(` ${totalPass} pass`)
if (totalSkip > 0) console.log(` ${totalSkip} skip`)
console.log(` ${totalFail} fail`)
console.log(`Ran ${totalTests} tests across ${files.length} files. [${wallSec}s] (${shards.length} shards; slowest: ${top3})`)

if (failed || totalFail > 0 || reportedFiles !== expectedReportedFiles) {
  if (reportedFiles !== expectedReportedFiles) {
    console.error(`File count mismatch: expected ${expectedReportedFiles} reported files, got ${reportedFiles}`)
  }
  process.exit(1)
}
