#!/usr/bin/env bun
/**
 * Local Windows Release Builder & Publisher for freedom-git/codemux
 *
 * Usage:
 *   bun run release:local                      # Build current package.json version & publish to GitHub Releases
 *   bun run release:local patch                # Bump patch (e.g. 1.8.1 -> 1.8.2), build, and publish
 *   bun run release:local 1.8.2                # Set explicit version, build, and publish
 *   bun run release:local --no-publish         # Build & verify artifacts locally without uploading
 *   bun run release:local --skip-build         # Publish existing verified artifacts in release/
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, basename } from "node:path";
import { spawnSync } from "node:child_process";

const ROOT = join(import.meta.dir, "..");
const PKG_PATH = join(ROOT, "package.json");
const BUILDER_YML_PATH = join(ROOT, "electron-builder.yml");
const RELEASE_DIR = join(ROOT, "release");

interface PackageJson {
  version: string;
  [key: string]: unknown;
}

interface GitHubAsset {
  id: number;
  name: string;
}

interface GitHubRelease {
  id: number;
  tag_name: string;
  html_url: string;
  upload_url: string;
  assets: GitHubAsset[];
}

function parsePublishRepo(): { owner: string; repo: string } {
  const yml = readFileSync(BUILDER_YML_PATH, "utf8");
  const ownerMatch = yml.match(/^\s*owner:\s*([^\s#]+)/m);
  const repoMatch = yml.match(/^\s*repo:\s*([^\s#]+)/m);
  const owner = ownerMatch?.[1]?.trim();
  const repo = repoMatch?.[1]?.trim();
  if (!owner || !repo) {
    throw new Error("Could not parse publish.owner / publish.repo from electron-builder.yml");
  }
  return { owner, repo };
}

function bumpSemver(current: string, bumpOrExplicit: string): string {
  if (/^\d+\.\d+\.\d+$/.test(bumpOrExplicit)) {
    return bumpOrExplicit;
  }
  const match = current.match(/^(\d+)\.(\d+)\.(\d+)$/);
  if (!match) {
    throw new Error(`Current version "${current}" is not standard X.Y.Z semver`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  switch (bumpOrExplicit) {
    case "major":
      return `${major + 1}.0.0`;
    case "minor":
      return `${major}.${minor + 1}.0`;
    case "patch":
      return `${major}.${minor}.${patch + 1}`;
    default:
      throw new Error(`Invalid version argument "${bumpOrExplicit}". Use patch, minor, major, or X.Y.Z`);
  }
}

function runChecked(cmd: string, args: string[], env: NodeJS.ProcessEnv): void {
  console.log(`\n▶ ${cmd} ${args.join(" ")}`);
  const res = spawnSync(cmd, args, {
    cwd: ROOT,
    env,
    stdio: "inherit",
    shell: false,
  });
  if (res.error) throw res.error;
  if (res.status !== 0) {
    throw new Error(`Command failed with exit code ${res.status}: ${cmd} ${args.join(" ")}`);
  }
}

function defaultWindowsBuilderCacheDir(env: NodeJS.ProcessEnv): string {
  return (
    env.ELECTRON_BUILDER_CACHE ||
    join(env.LOCALAPPDATA || join(homedir(), "AppData", "Local"), "electron-builder", "Cache")
  );
}

/**
 * On Windows DevBoxes, Defender Realtime Protection briefly locks `UAC.dll`
 * while `app-builder.exe` extracts `nsis-resources-3.4.1.7z` into a numeric
 * staging directory (`<cache>/nsis/<digits>`), causing `app-builder`'s rename
 * to `nsis-resources-3.4.1-nsis-resources-3.4.1` to fail. Promote any complete
 * orphaned staging directory so NSIS finds `UAC.dll` reliably.
 */
function repairWindowsNsisCache(env: NodeJS.ProcessEnv): boolean {
  if (process.platform !== "win32") return false;
  const nsisDir = join(defaultWindowsBuilderCacheDir(env), "nsis");
  if (!existsSync(nsisDir)) return false;

  const expectedResDir = join(nsisDir, "nsis-resources-3.4.1-nsis-resources-3.4.1");
  if (existsSync(join(expectedResDir, "plugins", "x86-unicode", "UAC.dll"))) {
    return false;
  }

  for (const entry of readdirSync(nsisDir)) {
    if (!/^\d+$/.test(entry)) continue;
    const candidate = join(nsisDir, entry);
    if (existsSync(join(candidate, "plugins", "x86-unicode", "UAC.dll"))) {
      try {
        renameSync(candidate, expectedResDir);
        console.log(`🔧 Repaired Defender-interrupted NSIS cache: ${expectedResDir}`);
        return true;
      } catch {
        // Ignore if still locked; caller may retry after brief delay.
      }
    }
  }
  return false;
}

function resolveBuilderEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  if (process.platform === "win32") {
    mkdirSync(defaultWindowsBuilderCacheDir(env), { recursive: true });
    repairWindowsNsisCache(env);
  }
  return env;
}

function resolveGitHubToken(owner: string): string {
  const envToken = process.env.CODEMUX_RELEASE_TOKEN || process.env.GH_TOKEN || process.env.GITHUB_TOKEN;
  if (envToken?.trim()) return envToken.trim();

  const env: NodeJS.ProcessEnv = { ...process.env, GCM_INTERACTIVE: "never" };
  delete env.GIT_ASKPASS;
  delete env.SSH_ASKPASS;

  for (const query of [
    `protocol=https\nhost=github.com\nusername=${owner}\n\n`,
    `protocol=https\nhost=github.com\n\n`,
  ]) {
    const res = spawnSync("git", ["credential", "fill"], {
      cwd: ROOT,
      env,
      input: query,
      encoding: "utf8",
    });
    if (res.status === 0 && res.stdout) {
      const pw = res.stdout.match(/^password=(.+)$/m)?.[1]?.trim();
      const user = res.stdout.match(/^username=(.+)$/m)?.[1]?.trim();
      if (pw && (!user || user.toLowerCase() === owner.toLowerCase() || !user.includes("_microsoft"))) {
        return pw;
      }
    }
  }

  throw new Error(
    `No GitHub token found for "${owner}". Set CODEMUX_RELEASE_TOKEN or authenticate git with https://github.com/${owner}.`,
  );
}

async function githubApi<T>(url: string, token: string, init?: RequestInit): Promise<T> {
  const res = await fetch(url, {
    ...init,
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "codemux-local-release",
      ...(init?.headers ?? {}),
    },
  });
  if (!res.ok) {
    const detail = await res.text().catch(() => "");
    throw new Error(`GitHub API ${res.status} ${res.statusText} (${url}): ${detail}`);
  }
  if (res.status === 204) return undefined as T;
  return (await res.json()) as T;
}

async function ensureRelease(owner: string, repo: string, tag: string, version: string, token: string): Promise<GitHubRelease> {
  const getUrl = `https://api.github.com/repos/${owner}/${repo}/releases/tags/${encodeURIComponent(tag)}`;
  const check = await fetch(getUrl, {
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "codemux-local-release",
    },
  });
  if (check.status === 200) {
    return (await check.json()) as GitHubRelease;
  }
  if (check.status !== 404) {
    throw new Error(`Failed checking release ${tag}: HTTP ${check.status}`);
  }

  const branchRes = spawnSync("git", ["branch", "--show-current"], { cwd: ROOT, encoding: "utf8" });
  const currentBranch = branchRes.stdout?.trim() || "release";

  return githubApi<GitHubRelease>(
    `https://api.github.com/repos/${owner}/${repo}/releases`,
    token,
    {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        tag_name: tag,
        target_commitish: currentBranch,
        name: `CodeMux v${version}`,
        draft: false,
        prerelease: false,
        generate_release_notes: true,
      }),
    },
  );
}

async function uploadReleaseAsset(
  owner: string,
  repo: string,
  release: GitHubRelease,
  filePath: string,
  contentType: string,
  token: string,
): Promise<void> {
  const fileName = basename(filePath);
  const existing = release.assets.find((a) => a.name === fileName);
  if (existing) {
    console.log(`   Replacing existing asset: ${fileName}`);
    await githubApi<void>(
      `https://api.github.com/repos/${owner}/${repo}/releases/assets/${existing.id}`,
      token,
      { method: "DELETE" },
    );
  }

  const bytes = readFileSync(filePath);
  const uploadBase = release.upload_url.replace(/\{[^}]+\}$/, "");
  const uploadUrl = `${uploadBase}?name=${encodeURIComponent(fileName)}`;
  console.log(`   Uploading ${fileName} (${(bytes.byteLength / (1024 * 1024)).toFixed(2)} MB)...`);

  await githubApi<unknown>(uploadUrl, token, {
    method: "POST",
    headers: {
      "Content-Type": contentType,
      "Content-Length": String(bytes.byteLength),
    },
    body: bytes,
  });
}

async function main() {
  const args = process.argv.slice(2);
  const skipBuild = args.includes("--skip-build");
  const noPublish = args.includes("--no-publish");
  const positional = args.filter((a) => !a.startsWith("--"));

  const { owner, repo } = parsePublishRepo();
  const pkg = JSON.parse(readFileSync(PKG_PATH, "utf8")) as PackageJson;

  if (positional[0]) {
    const nextVersion = bumpSemver(pkg.version, positional[0]);
    if (nextVersion !== pkg.version) {
      pkg.version = nextVersion;
      writeFileSync(PKG_PATH, JSON.stringify(pkg, null, 2) + "\n", "utf8");
      console.log(`📦 Bumped package.json version -> ${nextVersion}`);
    }
  }

  const version = pkg.version;
  const tag = `v${version}`;
  console.log(`🚀 Preparing CodeMux ${tag} for ${owner}/${repo}`);

  if (!skipBuild) {
    const env = resolveBuilderEnv();
    const bunExe = process.execPath;
    runChecked(bunExe, ["scripts/predist.ts"], env);
    runChecked(bunExe, ["run", "build"], env);
    const builderArgs = ["./node_modules/electron-builder/cli.js", "--win", "--publish", "never", "-c.npmRebuild=false"];
    try {
      runChecked("node", builderArgs, env);
    } catch (err) {
      // If first cold download of nsis-resources hit Defender's brief lock, repair and retry once.
      if (process.platform === "win32" && repairWindowsNsisCache(env)) {
        runChecked("node", builderArgs, env);
      } else {
        throw err;
      }
    }
  }

  // Verify generated update metadata & artifacts
  const exePath = join(RELEASE_DIR, `CodeMux-Setup-${version}.exe`);
  const blockmapPath = `${exePath}.blockmap`;
  const latestYmlPath = join(RELEASE_DIR, "latest.yml");
  const appUpdateYmlPath = join(RELEASE_DIR, "win-unpacked", "resources", "app-update.yml");

  for (const requiredPath of [exePath, latestYmlPath, appUpdateYmlPath]) {
    if (!existsSync(requiredPath)) {
      throw new Error(`Missing expected build artifact: ${requiredPath}`);
    }
  }

  const appUpdateYml = readFileSync(appUpdateYmlPath, "utf8");
  if (!new RegExp(`^owner:\\s*${owner}\\s*$`, "m").test(appUpdateYml)) {
    throw new Error(`app-update.yml owner mismatch! Expected "${owner}", got:\n${appUpdateYml}`);
  }

  const latestYml = readFileSync(latestYmlPath, "utf8");
  if (!new RegExp(`^version:\\s*${version.replaceAll(".", "\\.")}\\s*$`, "m").test(latestYml)) {
    throw new Error(`latest.yml version mismatch! Expected "${version}", got:\n${latestYml}`);
  }

  console.log(`\n✅ Verified local release artifacts for ${tag}:`);
  console.log(`   - ${exePath} (${statSync(exePath).size} bytes)`);
  if (existsSync(blockmapPath)) {
    console.log(`   - ${blockmapPath} (${statSync(blockmapPath).size} bytes)`);
  }
  console.log(`   - ${latestYmlPath}`);
  console.log(`   - app-update.yml -> ${owner}/${repo}`);

  if (noPublish) {
    console.log(`\n⏸️  Skipping GitHub upload (--no-publish). Run "bun run release:local --skip-build" to publish.`);
    return;
  }

  const token = resolveGitHubToken(owner);
  console.log(`\n☁️  Publishing ${tag} to https://github.com/${owner}/${repo}/releases ...`);
  const release = await ensureRelease(owner, repo, tag, version, token);
  await uploadReleaseAsset(owner, repo, release, exePath, "application/vnd.microsoft.portable-executable", token);
  if (existsSync(blockmapPath)) {
    await uploadReleaseAsset(owner, repo, release, blockmapPath, "application/octet-stream", token);
  }
  await uploadReleaseAsset(owner, repo, release, latestYmlPath, "text/yaml", token);

  console.log(`\n🎉 Published ${tag}: ${release.html_url}`);
}

main().catch((err) => {
  console.error("\n❌ Release failed:", err instanceof Error ? err.message : err);
  process.exit(1);
});
