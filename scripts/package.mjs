import { execFileSync } from "node:child_process"
import { createHash } from "node:crypto"
import { copyFile, cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join, resolve } from "node:path"
import { build } from "esbuild"
import { sdkVersions } from "./version.mjs"

const { name, version, repository } = JSON.parse(await readFile("package.json", "utf8"))
await sdkVersions(version)
const out = resolve("dist", version)
const run = (cmd, args, cwd) => execFileSync(cmd, args, { cwd, stdio: "inherit" })
const web = process.argv[2] === "web"

async function browser() {
  const staging = await mkdtemp(join(tmpdir(), "metrics-"))
  const options = { target: "es2022", bundle: true, minify: true, legalComments: "none" }
  try {
    await Promise.all([
      build({
        ...options,
        entryPoints: ["web/browser.ts"],
        format: "iife",
        globalName: "MetricsV1",
        outfile: join(out, `v${version}.js`),
      }),
      build({
        ...options,
        entryPoints: ["web/browser.ts"],
        format: "esm",
        outfile: join(staging, "index.js"),
      }),
      build({
        ...options,
        entryPoints: ["web/protocol.ts", "web/resources.ts"],
        format: "esm",
        outdir: staging,
      }),
      build({
        ...options,
        entryPoints: ["web/resources.ts"],
        format: "iife",
        globalName: "MetricsResources",
        outfile: join(out, `v${version}.resources.js`),
      }),
    ])
    run("tsc", [
      "--ignoreConfig",
      "--target",
      "ES2022",
      "--module",
      "ESNext",
      "--declaration",
      "--emitDeclarationOnly",
      "--skipLibCheck",
      "--strict",
      "--outDir",
      staging,
      "web/protocol.ts",
      "web/resources.ts",
    ])
    const manifest = {
      name,
      version,
      repository,
      type: "module",
      sideEffects: false,
      main: "./index.js",
      types: "./index.d.ts",
      exports: {
        ".": { types: "./index.d.ts", default: "./index.js" },
        "./resources": { types: "./resources.d.ts", default: "./resources.js" },
        "./protocol": { types: "./protocol.d.ts", default: "./protocol.js" },
      },
    }
    await copyFile("web/index.d.ts", join(staging, "index.d.ts"))
    await writeFile(join(staging, "package.json"), JSON.stringify(manifest, null, 2) + "\n")
    const filename = execFileSync("npm", ["pack", "--ignore-scripts", "--silent"], {
      cwd: staging,
      encoding: "utf8",
    }).trim()
    await copyFile(join(staging, filename), join(out, `v${version}.tgz`))
  } finally {
    await rm(staging, { recursive: true, force: true })
  }
}

async function mobile() {
  run("swift", ["test"])
  if (process.platform === "darwin") {
    run("xcodebuild", [
      "-scheme",
      "Metrics",
      "-destination",
      "generic/platform=iOS",
      "CODE_SIGNING_ALLOWED=NO",
      "build",
    ])
  }
  run("gradle", ["test", "lintRelease", "publishReleasePublicationToDistributionRepository"], "android")
  const maven = `maven/com/panewslab/metrics-android/${version}`
  await cp(join("android/build", maven), join(out, maven), { recursive: true })
  run("git", ["diff", "--exit-code", "HEAD", "--", "Package.swift", "ios"])
  run("git", [
    "archive",
    "--format=zip",
    "--prefix=metrics-ios/",
    "--output=" + join(out, `metrics-ios-${version}.zip`),
    "HEAD",
    "Package.swift",
    "ios",
  ])
}

// Regenerate the complete directory so a failed build cannot inherit old artifacts.
await rm(out, { force: true, recursive: true })
await mkdir(out, { recursive: true })
await browser()
if (!web) await mobile()
const sums = []
for (const file of (await readdir(out, { recursive: true, withFileTypes: true })).filter((f) => f.isFile())) {
  const path = join(file.parentPath, file.name)
  const sha = createHash("sha256")
    .update(await readFile(path))
    .digest("hex")
  sums.push(sha + "  " + path.slice(out.length + 1))
}
await writeFile(join(out, "sha256sums.txt"), sums.sort().join("\n") + "\n")
console.log(`Metrics ${version} · ${sums.length} files · ${out}`)
