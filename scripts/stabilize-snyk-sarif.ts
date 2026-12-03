#!/usr/bin/env npx tsx
/**
 * Rewrite Snyk SARIF automation ids to the stable code-scanning category.
 * Usage: npx tsx scripts/stabilize-snyk-sarif.ts <file.sarif>...
 */
import { readFileSync, writeFileSync } from "node:fs";

import {
  stabilizeSnykSarifLog,
  type SnykSarifLog,
} from "@/lib/snyk-sarif-category";

const paths = process.argv.slice(2);
if (paths.length === 0) {
  console.error("usage: stabilize-snyk-sarif.ts <file.sarif>...");
  process.exit(1);
}

for (const path of paths) {
  const log = JSON.parse(readFileSync(path, "utf8")) as SnykSarifLog;
  stabilizeSnykSarifLog(log);
  writeFileSync(path, `${JSON.stringify(log)}\n`);
}
