import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { snapshotToStatements, wrapDump } from "./restore-sql.mjs";
import { configPath } from "./wrangler-config.mjs";

/**
 * Restores a database from a backup.
 *
 * Exists because until now restore was only a helper inside `tests/worker/backup.test.ts` — the
 * behaviour was proven but there was no way for anyone to actually do it. An untested backup is not
 * a backup; an un-runnable restore is not much better.
 *
 * Accepts either kind of snapshot this project produces:
 *   - a `.sql` dump from `npm run db:backup` — applied directly
 *   - a `.json` nightly snapshot from `worker/backup.ts` — converted to SQL first
 *
 *   npm run db:restore -- backups/pre-deploy-2026-08-06T10-30-00.sql
 *   npm run db:restore -- ~/Downloads/sayings-2026-08-06.json --local
 *
 * To rehearse a restore without touching anything real, point it at a throwaway local database:
 *
 *   npm run db:restore -- backups/pre-deploy-….sql --persist-to=/tmp/rehearsal
 */

const args = process.argv.slice(2);
const persistTo = args.find((arg) => arg.startsWith("--persist-to="))?.slice("--persist-to=".length);
// A directory of its own only exists locally, so naming one means local.
const local = args.includes("--local") || !!persistTo;
const source = args.find((arg) => !arg.startsWith("--"));

if (!source) {
  console.error("usage: npm run db:restore -- <file.sql|file.json> [--local] [--persist-to=<dir>]");
  process.exit(1);
}
if (!existsSync(source)) {
  console.error(`no such file: ${source}`);
  process.exit(1);
}

const scope = local ? ["--local", ...(persistTo ? ["--persist-to", persistTo] : [])] : ["--remote"];

/** The sync counter of the database about to be replaced. 0 if it cannot be read — say, no tables. */
function liveRev() {
  try {
    const out = execFileSync(
      "npx",
      [
        "wrangler", "d1", "execute", "DB", ...scope, "--json",
        "--command", "SELECT rev FROM household_seq WHERE household_id = 'hh_default'",
        "-c", configPath(),
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const rev = JSON.parse(out)?.[0]?.results?.[0]?.rev;
    return Number.isFinite(rev) ? rev : 0;
  } catch {
    return 0;
  }
}

let sqlFile;
if (source.endsWith(".json")) {
  sqlFile = `${source.replace(/\.json$/, "")}.restore.sql`;
  const { statements, warnings } = snapshotToStatements(readFileSync(source, "utf8"));
  writeFileSync(sqlFile, statements.join("\n"));
  console.log(`→ converted ${source} to ${sqlFile}`);
  for (const warning of warnings) console.warn(`! ${warning}`);
} else {
  /*
   * A dump is written for an empty database, and this one is not empty. Applied as it is, it failed
   * on the first table — see wrapDump. The counter is read first, because the dump replaces it.
   */
  const rev = liveRev();
  const wrapped = wrapDump(readFileSync(source, "utf8"), rev);
  sqlFile = `${source.replace(/\.sql$/, "")}.restore.sql`;
  writeFileSync(sqlFile, [...wrapped.prelude, wrapped.dump, ...wrapped.epilogue].join("\n"));
  console.log(`→ prepared ${sqlFile}: replaces ${wrapped.tables.length} tables, sync counter above ${rev}`);
}

console.log(`→ restoring ${sqlFile} into the ${local ? "local" : "remote"} database`);
console.log("  This replaces the current contents. Ctrl-C now if that is not what you want.");

execFileSync(
  "npx",
  [
    "wrangler",
    "d1",
    "execute",
    "DB",
    ...scope,
    `--file=${sqlFile}`,
    "--yes",
    // This installation's config, as db:backup uses. Without it wrangler read the tracked template,
    // whose database id is blank, so a restore to the real database could not run at all.
    "-c",
    configPath(),
  ],
  { stdio: "inherit" },
);

console.log("✓ restored. Check Reports against a figure you remember before trusting it.");
console.log(
  "  Every restored row has a fresh sync number, so phones re-download it on their next sync. " +
    "Anything entered on a phone after the snapshot is not in it — on each phone open Settings → " +
    "If something's wrong → Re-sync from scratch to drop those local-only rows.",
);
if (!source.endsWith(".json")) {
  console.log(
    "  A dump carries the schema it was taken with. If the deployed version is newer than the dump, " +
      "run `npm run db:migrate` now — the app answers 503 until the database catches up.",
  );
}
