import crypto from "crypto";
import { parseArgs as parseCliArgs } from "node:util";
import { userOps } from "../db/helpers/index.ts";
import { hashPassword } from "../services/passwordHash.ts";

function parseArgs(argv: string[]) {
  const { values } = parseCliArgs({
    args: argv,
    strict: false,
    options: {
      help: { type: "boolean", short: "h", default: false },
      generate: { type: "boolean", short: "g", default: false },
      username: { type: "string", short: "u", default: "" },
      password: { type: "string", short: "p", default: "" },
      length: { type: "string", short: "l", default: "24" },
    },
  });
  const parsedLength = parseInt(String(values.length), 10);
  return {
    username: String(values.username).trim(),
    password: String(values.password),
    generate: Boolean(values.generate),
    length: Number.isFinite(parsedLength) ? parsedLength : 24,
    help: Boolean(values.help),
  };
}

function printUsage() {
  console.log("Reset/update admin password from terminal");
  console.log("");
  console.log("Usage:");
  console.log('  pnpm run auth:reset-admin-password --password "new-password"');
  console.log("  pnpm run auth:reset-admin-password --username admin --generate");
  console.log("");
  console.log("Flags:");
  console.log("  -u, --username   Admin username (default: the first admin account)");
  console.log("  -p, --password   New password");
  console.log("  -g, --generate   Generate a random password");
  console.log("  -l, --length     Generated password length (default: 24)");
  console.log("  -h, --help       Show this help");
}

function generatePassword(length: number) {
  const safeLength = Math.min(128, Math.max(12, Number(length) || 24));
  let out = "";
  while (out.length < safeLength) {
    out += crypto.randomBytes(32).toString("base64url");
  }
  return out.slice(0, safeLength);
}

const oldestAdminUsername = () =>
  userOps
    .getAllUsers()
    .filter((user) => user.role === "admin")
    .sort((a, b) => a.id - b.id)[0]?.username;

function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) {
    printUsage();
    process.exit(0);
  }

  const username =
    String(args.username || oldestAdminUsername() || "")
      .trim()
      .toLowerCase() || "admin";

  const password = args.password || (args.generate ? generatePassword(args.length) : "");
  if (!password) {
    console.error("Missing password. Use --password or --generate.");
    console.error("Run with --help for usage.");
    process.exit(1);
  }

  const hash = hashPassword(password);
  const existing = userOps.getUserByUsername(username);

  let resultUser = null;
  if (existing) {
    resultUser = userOps.updateUser(existing.id, {
      passwordHash: hash,
      role: "admin",
      hasLocalPassword: true,
      subsonicPassword: password,
    });
  } else {
    resultUser = userOps.createUser(username, hash, "admin", null, true, true, password);
  }

  if (!resultUser) {
    console.error("Failed to update admin password.");
    process.exit(1);
  }

  console.log("Admin password reset successful.");
  console.log(`Username: ${username}`);
  console.log(`Password: ${password}`);
}

main();
