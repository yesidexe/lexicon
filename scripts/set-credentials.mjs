#!/usr/bin/env node
/**
 * Configura usuario, clave (hasheada con scrypt) y secreto de sesión en .env.local,
 * e imprime también los valores listos para copiar en Vercel Environment Variables.
 */

import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import readline from "node:readline/promises";
import { stdin as input, stdout as output } from "node:process";

function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt:${salt}:${derived}`;
}

function parseArgs(argv) {
  const args = {};
  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === "--user" && argv[i + 1]) {
      args.user = argv[++i];
    } else if (argv[i] === "--password" && argv[i + 1]) {
      args.password = argv[++i];
    } else if (argv[i] === "--non-interactive") {
      args.nonInteractive = true;
    }
  }
  return args;
}

function upsertEnvFile(filePath, updates) {
  const existing = fs.existsSync(filePath)
    ? fs.readFileSync(filePath, "utf8").split(/\r?\n/)
    : [];
  const remaining = new Map(Object.entries(updates));
  const nextLines = existing.map((line) => {
    const match = line.match(/^([A-Z0-9_]+)=/);
    if (match && remaining.has(match[1])) {
      const key = match[1];
      const val = remaining.get(key);
      remaining.delete(key);
      return `${key}="${val}"`;
    }
    return line;
  });

  for (const [key, val] of remaining.entries()) {
    nextLines.push(`${key}="${val}"`);
  }

  fs.writeFileSync(
    filePath,
    nextLines.filter((l, idx) => idx < nextLines.length - 1 || l !== "").join("\n") + "\n",
    "utf8"
  );
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  let username = args.user?.trim();
  let password = args.password;

  if (!args.nonInteractive && (!username || !password)) {
    const rl = readline.createInterface({ input, output });
    try {
      if (!username) {
        const answer = await rl.question("Usuario (enter para mantener 'polyglot_nomad'): ");
        username = answer.trim() || "polyglot_nomad";
      }
      if (!password) {
        const answer = await rl.question("Nueva clave (mínimo 8 caracteres): ");
        password = answer.trim();
      }
    } finally {
      rl.close();
    }
  }

  if (!username) username = "polyglot_nomad";
  if (!password || password.length < 8) {
    console.error("Error: la clave debe tener al menos 8 caracteres.");
    process.exit(1);
  }

  const passwordHash = hashPassword(password);
  const envPath = path.resolve(process.cwd(), ".env.local");

  let sessionSecret = "";
  if (fs.existsSync(envPath)) {
    const m = fs.readFileSync(envPath, "utf8").match(/^AUTH_SESSION_SECRET="?([^"\n]+)"?/m);
    if (m?.[1]) sessionSecret = m[1];
  }
  if (!sessionSecret || sessionSecret.length < 32) {
    sessionSecret = crypto.randomBytes(32).toString("hex");
  }

  upsertEnvFile(envPath, {
    AUTH_USERNAME: username,
    AUTH_PASSWORD_HASH: passwordHash,
    AUTH_SESSION_SECRET: sessionSecret,
  });

  console.log("\nCredenciales guardadas en .env.local.");
  console.log("Para Vercel -> Project Settings -> Environment Variables, pega exactamente:\n");
  console.log(`AUTH_USERNAME=${username}`);
  console.log(`AUTH_PASSWORD_HASH=${passwordHash}`);
  console.log(`AUTH_SESSION_SECRET=${sessionSecret}`);
  console.log("");
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
