import fs from "fs/promises"
import fsSync from "fs"
import os from "os"
import path from "path"

const TEST_FILE_RE = /(?:\.|_)(?:test|spec)\.(?:js|jsx|ts|tsx|mjs|cjs)$/
const IGNORE_DIRS = new Set(["node_modules", "dist", ".git", "e2e", "component-tests"])

interface Options {
  workers: number
  batch: number
  root: string
  isolateHome: boolean
  priorityFiles: Set<string>
  concurrentFiles: Set<string>
  bunArgs: string[]
}

function parseArgs(argv: string[]): Options {
  let workers = 0
  let batch = 0
  let root = "."
  let isolateHome = false
  const priorityFiles = new Set<string>()
  const concurrentFiles = new Set<string>()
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
      batch = Number(argv[++i])
    } else if (arg === "--root" && i + 1 < argv.length) {
      root = argv[++i]
    } else if (arg === "--isolate-home") {
      isolateHome = true
    } else if (arg === "--priority-file" && i + 1 < argv.length) {
      priorityFiles.add(argv[++i])
    } else if (arg === "--concurrent-file" && i + 1 < argv.length) {
      const f = argv[++i]
      concurrentFiles.add(f)
      priorityFiles.add(f)
    } else {
      bunArgs.push(arg)
    }
    i++
  }

  return { workers, batch, root, isolateHome, priorityFiles, concurrentFiles, bunArgs }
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
  const env: Record<string, string | undefined> = {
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
  return env
}

const opts = parseArgs(process.argv.slice(2))
const start = performance.now()
const files = await discoverTestFiles(opts.root)

if (files.length === 0) {
  console.error(`test-parallel: no test files found under ${opts.root}`)
  process.exit(1)
}

const defaultWorkers = Math.min(18, Math.max(4, Math.ceil(files.length / 6)))
const workers = Math.min(files.length, opts.workers > 0 ? opts.workers : defaultWorkers)
const batchSize =
  opts.batch > 0 ? opts.batch : files.length > 200 ? 4 : files.length > 60 ? 3 : 2

const priorityEntries = files.filter((f) => opts.priorityFiles.has(f.file))
const normalEntries = files.filter((f) => !opts.priorityFiles.has(f.file))

// Start priority and largest files individually to minimize tail latency, then batch smaller files.
const soloCount = Math.min(normalEntries.length, workers)
const batches: Array<{ files: string[]; concurrent: boolean }> = []
for (const entry of priorityEntries) {
  batches.push({ files: [entry.file], concurrent: opts.concurrentFiles.has(entry.file) })
}
for (let i = 0; i < soloCount; i++) {
  batches.push({ files: [normalEntries[i].file], concurrent: false })
}
for (let i = soloCount; i < normalEntries.length; i += batchSize) {
  batches.push({ files: normalEntries.slice(i, i + batchSize).map((f) => f.file), concurrent: false })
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

let nextBatchIdx = 0
let totalPass = 0
let totalFail = 0
let totalSkip = 0
let totalTests = 0
let totalFiles = 0
let failed = false
const batchTimings: Array<{ ms: number; files: string[] }> = []

async function runWorker() {
  let home = ""
  let env: Record<string, string | undefined> = process.env
  if (opts.isolateHome) {
    home = await fs.mkdtemp(path.join(os.tmpdir(), "oc-"))
    const temporary = path.join(home, "tmp")
    await fs.mkdir(temporary)
    if (hasGitConfig) {
      await fs.copyFile(origGitConfig, path.join(home, ".gitconfig")).catch(() => {})
    }
    env = buildSanitizedEnv(home, temporary)
  }

  try {
    while (true) {
      const idx = nextBatchIdx++
      if (idx >= batches.length) break
      const batch = batches[idx]
      const slot = await acquireSlot()
      let stdout = ""
      let stderr = ""
      let code = 1
      const t0 = performance.now()
      try {
        const extra = batch.concurrent ? ["--concurrent", "--max-concurrency=4"] : []
        const proc = Bun.spawn({
          cmd: [process.execPath, "test", ...extra, ...opts.bunArgs, ...batch.files],
          env,
          stdout: "pipe",
          stderr: "pipe",
        })
        ;[stdout, stderr, code] = await Promise.all([
          new Response(proc.stdout).text(),
          new Response(proc.stderr).text(),
          proc.exited,
        ])
      } finally {
        releaseSlot(slot)
      }
      const dt = performance.now() - t0
      batchTimings.push({ ms: dt, files: batch.files })

      const combined = stdout + "\n" + stderr
      const ranMatches = [...combined.matchAll(/Ran (\d+) tests? across (\d+) files?\./g)]
      for (const m of ranMatches) {
        totalTests += Number(m[1])
        totalFiles += Number(m[2])
      }
      const passMatches = [...combined.matchAll(/^\s*(\d+)\s+pass$/gm)]
      for (const m of passMatches) totalPass += Number(m[1])
      const failMatches = [...combined.matchAll(/^\s*(\d+)\s+fail$/gm)]
      for (const m of failMatches) totalFail += Number(m[1])
      const skipMatches = [...combined.matchAll(/^\s*(\d+)\s+skip$/gm)]
      for (const m of skipMatches) totalSkip += Number(m[1])

      if (code !== 0) {
        failed = true
        console.error(`\n[FAILED batch exit=${code}] ${batch.files.join(" ")}`)
        if (stdout.trim()) console.error(stdout)
        if (stderr.trim()) console.error(stderr)
      }
    }
  } finally {
    if (home) {
      await fs.rm(home, { recursive: true, force: true, maxRetries: 3, retryDelay: 25 }).catch(() => {})
    }
  }
}

await Promise.all(Array.from({ length: workers }, () => runWorker()))

const wallSec = ((performance.now() - start) / 1000).toFixed(2)
batchTimings.sort((a, b) => b.ms - a.ms)
const top3 = batchTimings
  .slice(0, 3)
  .map((b) => `${b.files[0]}${b.files.length > 1 ? `+${b.files.length - 1}` : ""}=${(b.ms / 1000).toFixed(1)}s`)
  .join(", ")

console.log(` ${totalPass} pass`)
if (totalSkip > 0) console.log(` ${totalSkip} skip`)
console.log(` ${totalFail} fail`)
console.log(`Ran ${totalTests} tests across ${totalFiles} files. [${wallSec}s] (${workers}w; slowest: ${top3})`)

if (failed || totalFail > 0 || totalFiles !== files.length) {
  if (totalFiles !== files.length) {
    console.error(`File count mismatch: discovered ${files.length} files, ran ${totalFiles} files`)
  }
  process.exit(1)
}
