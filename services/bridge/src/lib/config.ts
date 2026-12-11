// Configuration shared by the bridge services and the scripts: the
// repository's .env (testnet-only keys) overlaid by the process environment,
// and deployments.json. Refuses to load for anything but Stellar testnet and
// Sepolia.
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
/** The repository root; ZKROSS_REPO overrides it when the services run from a copy outside the checkout. */
export const REPO = process.env.ZKROSS_REPO ?? path.join(here, "../../../..");

/** The repository's .env merged with the process environment (which wins), without empty values. */
export function loadEnv(): Record<string, string> {
  const file = path.join(REPO, ".env");
  const env: Record<string, string> = {};
  if (fs.existsSync(file)) {
    for (const line of fs.readFileSync(file, "utf8").split("\n")) {
      const m = line.match(/^([A-Z0-9_]+)=(.*)$/);
      if (m) env[m[1]] = m[2].trim();
    }
  }
  // An empty value means unset, so a .env copied from .env.example keeps every default.
  const merged: Record<string, string> = { ...env, ...(process.env as Record<string, string>) };
  return Object.fromEntries(Object.entries(merged).filter(([, v]) => v !== undefined && v.trim() !== ""));
}

/** The process configuration, read once at start-up. */
export const env = loadEnv();
/** deployments.json: the contracts and network parameters of both chains. */
export const deployments = JSON.parse(fs.readFileSync(path.join(REPO, "deployments.json"), "utf8"));

export const STELLAR_PASSPHRASE = "Test SDF Network ; September 2015";
export const STELLAR_RPC = deployments.stellarTestnet.rpcUrl as string;
export const STELLAR_CHAIN_ID = BigInt(deployments.stellarTestnet.chainId);
export const SEPOLIA_CHAIN_ID = 11155111n;
// The default must serve eth_getLogs from the pool's deploy block: publicnode prunes old logs.
export const SEPOLIA_RPC = env.SEPOLIA_RPC_URL ?? "https://sepolia.gateway.tenderly.co";

if (deployments.stellarTestnet.networkPassphrase !== STELLAR_PASSPHRASE) throw new Error("not Stellar testnet");
if (BigInt(deployments.sepolia.chainId) !== SEPOLIA_CHAIN_ID) throw new Error("not Sepolia");

/**
 * A required setting.
 * @throws naming the variable when it is unset or empty
 */
export function need(name: string): string {
  const v = env[name];
  if (!v) throw new Error(`missing ${name} in .env (run scripts/testnet/create-accounts.sh)`);
  return v;
}

/** Block-explorer links for logs and results. */
export const links = {
  stellarTx: (h: string) => `https://stellar.expert/explorer/testnet/tx/${h}`,
  sepoliaTx: (h: string) => `https://sepolia.etherscan.io/tx/${h}`,
};
