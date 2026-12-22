#!/usr/bin/env node

import fs from "node:fs";
import path from "node:path";

const DEPENDENCY_SECTIONS = [
  "dependencies",
  "devDependencies",
  "optionalDependencies",
  "peerDependencies",
];

const GIT_SPECIFIER_RE = /^(github:|git\+|git:\/\/|https?:\/\/github\.com\/)/i;
const COMMIT_SHA_RE = /#([0-9a-f]{40})$/;

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function extractCommitSha(specifier) {
  const match = COMMIT_SHA_RE.exec(specifier);
  return match ? match[1] : null;
}

const rootDir = path.resolve(process.argv[2] ?? process.cwd());
const pkgPath = path.join(rootDir, "package.json");
const lockPath = path.join(rootDir, "package-lock.json");

const errors = [];
const pinnedGitDeps = new Map();

const pkg = readJson(pkgPath);

for (const section of DEPENDENCY_SECTIONS) {
  const deps = pkg[section];
  if (!deps || typeof deps !== "object") continue;

  for (const [name, specifier] of Object.entries(deps)) {
    if (typeof specifier !== "string") continue;
    if (!GIT_SPECIFIER_RE.test(specifier)) continue;

    const sha = extractCommitSha(specifier);
    if (!sha) {
      errors.push(
        `package.json ${section}.${name} uses an unpinned Git specifier "${specifier}". Pin it to a 40-character lowercase hex commit SHA (e.g. #<40-char-sha>).`,
      );
      continue;
    }

    pinnedGitDeps.set(name, { section, specifier, sha });
  }
}

if (fs.existsSync(lockPath)) {
  const lock = readJson(lockPath);
  const packages = lock.packages ?? {};

  for (const [pkgKey, entry] of Object.entries(packages)) {
    if (!entry || typeof entry !== "object") continue;
    const resolved = entry.resolved;
    if (typeof resolved !== "string") continue;
    if (!GIT_SPECIFIER_RE.test(resolved)) continue;

    const sha = extractCommitSha(resolved);
    if (!sha) {
      errors.push(
        `package-lock.json packages["${pkgKey}"].resolved uses an unpinned Git URL "${resolved}".`,
      );
    }
  }

  for (const [name, { sha: expectedSha }] of pinnedGitDeps.entries()) {
    const lockEntry = packages[`node_modules/${name}`];
    if (!lockEntry || typeof lockEntry.resolved !== "string") {
      errors.push(
        `package-lock.json is missing a resolved entry for Git dependency "${name}" at packages["node_modules/${name}"].`,
      );
      continue;
    }

    const lockedSha = extractCommitSha(lockEntry.resolved);
    if (lockedSha !== expectedSha) {
      errors.push(
        `package-lock.json commit SHA mismatch for "${name}": package.json pins ${expectedSha}, but package-lock.json resolves "${lockEntry.resolved}".`,
      );
    }
  }
} else {
  errors.push(`Missing lockfile at ${lockPath}.`);
}

if (errors.length > 0) {
  console.error("Dependency pinning verification failed:");
  for (const error of errors) {
    console.error(`  - ${error}`);
  }
  process.exit(1);
}

console.log(
  `Verified ${pinnedGitDeps.size} Git ${pinnedGitDeps.size === 1 ? "dependency" : "dependencies"} pinned to 40-character commit SHAs and synchronized with package-lock.json.`,
);
