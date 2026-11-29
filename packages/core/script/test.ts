import fs from "fs/promises"
import path from "path"
import { tmpdir } from "../test/fixture/tmpdir"

const extraArgs = process.argv.slice(2)
const hasPositional = extraArgs.some((arg) => !arg.startsWith("-"))

if (!hasPositional) {
  const runner = path.resolve(import.meta.dir, "../../../script/test-parallel.ts")
  const pkg = path.basename(process.cwd())
  const workerArgs = pkg === "core" ? ["--workers", "16"] : pkg === "server" ? ["--workers", "5"] : ["--workers", "1"]
  const child = Bun.spawn({
    cmd: [
      process.execPath,
      "run",
      runner,
      "--isolate-home",
      ...workerArgs,
      "--split-pattern",
      "./test/tool-shell.test.ts::\\(daemon\\)$",
      "--split-pattern",
      "./test/tool-shell.test.ts::^(?!.*\\(daemon\\)$)",
      "--split-pattern",
      "./test/session-runner.test.ts::^SessionRunnerLLM",
      "--split-pattern",
      "./test/session-runner.test.ts::^(?!SessionRunnerLLM)",
      "--concurrent-file",
      "./test/machine-link.test.ts",
      "--solo-file",
      "./test/plugin/goal.test.ts",
      "--solo-file",
      "./test/subagent-idle-e2e.test.ts",
      "--solo-file",
      "./test/persistent-pty.test.ts",
      "--",
      "--only-failures",
      "--timeout=30000",
      ...extraArgs,
    ],
    stdin: "inherit",
    stdout: "inherit",
    stderr: "inherit",
  })
  const interrupt = () => child.kill("SIGINT")
  const terminate = () => child.kill("SIGTERM")
  process.once("SIGINT", interrupt)
  process.once("SIGTERM", terminate)
  const result = await child.exited
  process.off("SIGINT", interrupt)
  process.off("SIGTERM", terminate)
  process.exitCode = result
  process.exit(result)
}

await using directory = await tmpdir("oc-")
const home = directory.path
const temporary = path.join(home, "tmp")
await fs.mkdir(temporary)

const environment = {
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

const child = Bun.spawn({
  // The 30s default timeout matches cli and tui; npm.test's Git package installs ran past Bun's 5s default on Windows.
  cmd: [process.execPath, "test", "--only-failures", "--timeout=30000", ...process.argv.slice(2)],
  env: environment,
  stdin: "inherit",
  stdout: "inherit",
  stderr: "inherit",
})
const interrupt = () => child.kill("SIGINT")
const terminate = () => child.kill("SIGTERM")
process.once("SIGINT", interrupt)
process.once("SIGTERM", terminate)
const result = await child.exited
process.off("SIGINT", interrupt)
process.off("SIGTERM", terminate)

process.exitCode = result
