import { readFile, writeFile } from "node:fs/promises"

const { npm_old_version: previous, npm_new_version: next } = process.env
if (!previous || !/^\d+\.\d+\.\d+$/.test(next)) throw Error("Use npm version with a stable SDK version")
const paths = [
  "web/browser.ts",
  "ios/sources/metrics/metrics.swift",
  "android/src/main/kotlin/com/panewslab/metrics/metrics.kt",
  "android/build.gradle.kts",
  "readme.md",
]
const updates = await Promise.all(
  paths.map(async (path) => {
    const source = await readFile(path, "utf8")
    if (!source.includes(previous)) throw Error("SDK version out of sync in " + path)
    return [path, source.replaceAll(previous, next)]
  }),
)
await Promise.all(updates.map(([path, source]) => writeFile(path, source)))
