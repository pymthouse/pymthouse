#!/usr/bin/env node

/**
 * Environment Configuration Validator for Vercel Deployment
 *
 * Run this script to check if your environment variables are properly configured.
 * Never prints secret values (CI-safe).
 *
 * Usage: node scripts/validate-env.js
 */

const requiredVars = {
  DATABASE_URL: {
    desc: "PostgreSQL connection string",
    example: "postgresql://user:pass@host/db?sslmode=require",
    validate: (val) => val.startsWith("postgresql://") || val.startsWith("postgres://"),
  },
  NEXTAUTH_URL: {
    desc: "Public URL of your deployed app",
    example: "https://your-app.vercel.app",
    validate: (val) => val.startsWith("http://") || val.startsWith("https://"),
  },
  NEXTAUTH_SECRET: {
    desc: "Random secret for NextAuth (min 32 chars)",
    example: "Run: openssl rand -base64 32",
    validate: (val) => val.length >= 32,
  },
  AUTH_TOKEN_PEPPER: {
    desc: "Server-side pepper for PBKDF2 token hashing (min 32 chars)",
    example: "Run: openssl rand -base64 48",
    validate: (val) => val.length >= 32,
  },
  SIGNER_INTERNAL_URL: {
    desc: "URL of the signer (Apache DMZ; local default http://localhost:8080)",
    example: "https://your-signer.up.railway.app",
    validate: (val) => val.startsWith("http://") || val.startsWith("https://"),
  },
  ETH_RPC_URL: {
    desc: "Ethereum RPC endpoint",
    example: "https://arb1.arbitrum.io/rpc",
    validate: (val) => val.startsWith("http://") || val.startsWith("https://"),
  },
  SIGNER_NETWORK: {
    desc: "Livepeer network configuration",
    example: "arbitrum-one-mainnet",
    validate: (val) => val.length > 0,
  },
};

const optionalVars = {
  GOOGLE_CLIENT_ID: "",
  GOOGLE_CLIENT_SECRET: "",
  GITHUB_CLIENT_ID: "",
  GITHUB_CLIENT_SECRET: "",
  NEXT_PUBLIC_ORGANIZATION_ID: "",
  NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID: "",
  SIGNER_CLI_URL: "",
  ACTIVATION_GATE_MODE: "",
};

/** Vercel build skips db:prepare; DATABASE_URL is only required at runtime. */
const isVercelBuild = process.env.VERCEL === "1";
const buildOptionalOnVercel = new Set(["DATABASE_URL", "NEXTAUTH_URL"]);

/** What `vercel pull` writes in place of a Sensitive variable's value. */
const REDACTED_SENSITIVE = "[SENSITIVE]";

/**
 * `vercel pull` redacts Sensitive env vars as the literal "[SENSITIVE]"
 * (or empty string). Those are not real values and must not fail format checks.
 */
function isUnavailableEnvValue(value) {
  if (value == null) return true;
  const trimmed = String(value).trim();
  return trimmed === "" || trimmed === "[SENSITIVE]";
}

function formatSet(value) {
  return `set (${value.length} chars)`;
}

console.log("🔍 Validating environment configuration for Vercel deployment...\n");
if (isVercelBuild) {
  console.log(
    "   (Vercel build: DATABASE_URL is checked at runtime, not required during next build)\n",
  );
}

let hasErrors = false;
let hasWarnings = false;

console.log("📋 Required Variables:");
for (const [key, config] of Object.entries(requiredVars)) {
  const value = process.env[key];

  // A redacted value proves the variable is set in the Vercel environment, which supplies it to
  // the functions at runtime; the build itself never reads these secrets. So a Sensitive secret
  // lives only in Vercel, with no second copy in CI.
  if (isVercelBuild && value?.trim() === REDACTED_SENSITIVE) {
    console.log(`  ✅ ${key}: set in Vercel (Sensitive, supplied at runtime)`);
    continue;
  }

  if (isUnavailableEnvValue(value)) {
    if (isVercelBuild && buildOptionalOnVercel.has(key)) {
      console.log(`  ⚠️  ${key}: not set for build (must be in Vercel Production env for runtime)`);
      console.log(`     → ${config.desc}`);
      console.log(`     → Example: ${config.example}\n`);
      hasWarnings = true;
      continue;
    }
    console.log(`  ❌ ${key}: MISSING`);
    console.log(`     → ${config.desc}`);
    console.log(`     → Example: ${config.example}\n`);
    hasErrors = true;
  } else if (!config.validate(value)) {
    console.log(`  ⚠️  ${key}: INVALID FORMAT`);
    console.log(`     → ${config.desc}`);
    console.log(`     → Example: ${config.example}\n`);
    hasErrors = true;
  } else {
    console.log(`  ✅ ${key}: ${formatSet(value)}`);
  }
}

console.log("\n📋 Optional Variables:");
let hasOAuth = false;
for (const key of Object.keys(optionalVars)) {
  const value = process.env[key];

  if (value) {
    console.log(`  ✅ ${key}: ${formatSet(value)}`);
    if (key.includes("GOOGLE") || key.includes("GITHUB")) {
      hasOAuth = true;
    }
  } else {
    console.log(`  ⚪ ${key}: Not set`);
  }
}

console.log("\n🔍 Additional Checks:");

const hasGoogleID = !!process.env.GOOGLE_CLIENT_ID;
const hasGoogleSecret = !!process.env.GOOGLE_CLIENT_SECRET;
const hasGitHubID = !!process.env.GITHUB_CLIENT_ID;
const hasGitHubSecret = !!process.env.GITHUB_CLIENT_SECRET;

if (hasGoogleID && !hasGoogleSecret) {
  console.log("  ⚠️  Google OAuth: CLIENT_ID set but CLIENT_SECRET missing");
  hasWarnings = true;
} else if (!hasGoogleID && hasGoogleSecret) {
  console.log("  ⚠️  Google OAuth: CLIENT_SECRET set but CLIENT_ID missing");
  hasWarnings = true;
} else if (hasGoogleID && hasGoogleSecret) {
  console.log("  ✅ Google OAuth: Properly configured");
}

if (hasGitHubID && !hasGitHubSecret) {
  console.log("  ⚠️  GitHub OAuth: CLIENT_ID set but CLIENT_SECRET missing");
  hasWarnings = true;
} else if (!hasGitHubID && hasGitHubSecret) {
  console.log("  ⚠️  GitHub OAuth: CLIENT_SECRET set but CLIENT_ID missing");
  hasWarnings = true;
} else if (hasGitHubID && hasGitHubSecret) {
  console.log("  ✅ GitHub OAuth: Properly configured");
}

if (!hasOAuth) {
  console.log(
    "  ⚠️  No OAuth providers configured - you'll need to use token-based login",
  );
  hasWarnings = true;
}

const hasTurnkeyOrg = !!process.env.NEXT_PUBLIC_ORGANIZATION_ID?.trim();
const hasTurnkeyProxy = !!process.env.NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID?.trim();

if (hasTurnkeyOrg && !hasTurnkeyProxy) {
  console.log(
    "  ⚠️  Turnkey: NEXT_PUBLIC_ORGANIZATION_ID set but NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID missing",
  );
  hasWarnings = true;
} else if (!hasTurnkeyOrg && hasTurnkeyProxy) {
  console.log(
    "  ⚠️  Turnkey: NEXT_PUBLIC_AUTH_PROXY_CONFIG_ID set but NEXT_PUBLIC_ORGANIZATION_ID missing",
  );
  hasWarnings = true;
} else if (hasTurnkeyOrg && hasTurnkeyProxy) {
  console.log("  ✅ Turnkey Wallet Kit: Public IDs configured");
}

const activationMode = (process.env.ACTIVATION_GATE_MODE || "off").trim().toLowerCase();
const allowedActivationModes = new Set(["off", "log", "enforce_revenue", "enforce"]);
if (!allowedActivationModes.has(activationMode)) {
  console.log(
    `  ❌ ACTIVATION_GATE_MODE="${process.env.ACTIVATION_GATE_MODE}" is invalid (use off|log|enforce_revenue|enforce)`,
  );
  hasErrors = true;
} else {
  console.log(`  ✅ ACTIVATION_GATE_MODE: ${activationMode}`);
}

const nextAuthUrl = process.env.NEXTAUTH_URL;
if (nextAuthUrl) {
  if (nextAuthUrl.includes("localhost") || nextAuthUrl.includes("127.0.0.1")) {
    console.log("  ⚠️  NEXTAUTH_URL points to localhost - update for production");
    hasWarnings = true;
  } else if (!nextAuthUrl.startsWith("https://")) {
    console.log("  ⚠️  NEXTAUTH_URL should use HTTPS in production");
    hasWarnings = true;
  } else {
    console.log("  ✅ NEXTAUTH_URL: Production-ready");
  }
}

const signerUrl = process.env.SIGNER_INTERNAL_URL;
if (
  signerUrl &&
  (signerUrl.includes("localhost") || signerUrl.includes("127.0.0.1"))
) {
  console.log(
    "  ⚠️  SIGNER_INTERNAL_URL points to localhost - Vercel can't access local services",
  );
  hasWarnings = true;
}

const dbUrl = process.env.DATABASE_URL;
if (!isUnavailableEnvValue(dbUrl) && !dbUrl.includes("sslmode")) {
  console.log(
    "  ⚠️  DATABASE_URL missing SSL mode - add '?sslmode=require' for production",
  );
  hasWarnings = true;
}

console.log("\n" + "=".repeat(70));
if (hasErrors) {
  console.log("❌ VALIDATION FAILED - Fix required variables before deploying");
  process.exit(1);
} else if (hasWarnings) {
  console.log("⚠️  VALIDATION PASSED WITH WARNINGS");
  console.log("   Your configuration will work but consider fixing warnings");
  console.log("   for production use.");
  process.exit(0);
} else {
  console.log("✅ VALIDATION PASSED - Environment is properly configured!");
  console.log("   You're ready to deploy to Vercel.");
  process.exit(0);
}
