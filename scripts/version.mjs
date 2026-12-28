import { execFileSync } from "node:child_process"
import { existsSync } from "node:fs"
import { readFile, writeFile } from "node:fs/promises"

const fields = {
  "web/browser.ts": /(sdk_version: ")([\d.]+)/,
  "ios/sources/metrics/metrics.swift": /("sdk_version": ")([\d.]+)/,
  "android/src/main/kotlin/com/panewslab/metrics/metrics.kt": /(\.put\("sdk_version", ")([\d.]+)/,
  "android/build.gradle.kts": /^(version = ")([\d.]+)/m,
  "readme.md":
    /(\/sdk\/v|\[v|\/sdk\/swift\/panewslab\/metrics\/|\.package\(id: "panewslab\.metrics", exact: "|com\.panewslab:metrics-android:)(\d+\.\d+\.\d+)/g,
}

export async function sdkVersions(current, next = current) {
  if (!/^\d+\.\d+\.\d+$/.test(next)) throw Error("Expected a stable SDK version")
  const updates = await Promise.all(
    Object.entries(fields).map(async ([file, pattern]) => {
      const source = await readFile(file, "utf8")
      const message = "SDK version out of sync in " + file
      if (!source.match(pattern)) throw Error(message)
      const result = source.replace(pattern, (_, prefix, version) => {
        if (version !== current) throw Error(message)
        return prefix + next
      })
      return [file, result]
    }),
  )
  if (current !== next) await Promise.all(updates.map(([file, source]) => writeFile(file, source)))
}

if (process.env.npm_lifecycle_event === "version") {
  const { npm_old_version, npm_new_version, npm_config_git_tag_version: commit = "true" } = process.env
  await sdkVersions(npm_old_version, npm_new_version)
  if (commit === "true" && existsSync(".git")) execFileSync("git", ["add", "--", ...Object.keys(fields)])
}
