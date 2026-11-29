#!/usr/bin/env node
/*
 * Points git at scripts/hooks, so the pre-push scan runs on every clone.
 *
 * Runs from `prepare`, which npm calls after `npm install`. Until now the hook had to be switched on
 * by hand with `git config core.hooksPath scripts/hooks`, which meant it guarded the machine it was
 * written on and nothing else — a fresh clone on the second machine pushed unscanned.
 *
 * Never fails an install: outside a git checkout (a tarball, a build container) there is nothing to
 * configure, and someone who has set their own hooks path keeps it.
 */
import { execFileSync } from "node:child_process";

const git = (...args) => execFileSync("git", args, { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim();

try {
  git("rev-parse", "--is-inside-work-tree");
  let current = "";
  try {
    current = git("config", "--local", "--get", "core.hooksPath");
  } catch {
    // Not set.
  }
  if (!current) {
    git("config", "--local", "core.hooksPath", "scripts/hooks");
    console.log("git hooks: using scripts/hooks");
  }
} catch {
  // Not a git checkout. Nothing to do.
}
