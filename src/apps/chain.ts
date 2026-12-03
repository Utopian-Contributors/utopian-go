import { waitForSignature } from "../lib/txStatus";
import { base58, base58Decode, signEd25519 } from "../social/keys";
import { SocialError } from "../social/limits";
import { rpc } from "../social/pay";
import { compileMessage } from "../social/send";

/** An instruction as src/social/send.ts compiles it. */
export interface Ix {
  program: Buffer;
  keys: { key: Buffer; signer: boolean; writable: boolean }[];
  data: Buffer;
}

export const USDC_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
const TOKEN = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022 = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const COMPUTE_BUDGET = base58Decode("ComputeBudget111111111111111111111111111111")!;

function computeBudget(units: number, microLamports: bigint): Ix[] {
  const limit = Buffer.alloc(5);
  limit[0] = 2;
  limit.writeUInt32LE(units, 1);
  const price = Buffer.alloc(9);
  price[0] = 3;
  price.writeBigUInt64LE(microLamports, 1);
  return [
    { program: COMPUTE_BUDGET, keys: [], data: limit },
    { program: COMPUTE_BUDGET, keys: [], data: price },
  ];
}

function shortvec(n: number): Buffer {
  const out: number[] = [];
  let left = n;
  for (;;) {
    const low = left & 0x7f;
    left >>= 7;
    if (!left) return Buffer.from([...out, low]);
    out.push(low | 0x80);
  }
}

/**
 * Sign with `seed` as the one signer and fee payer, simulate, send, and wait
 * for it to land. Any instruction asking for a signature from anyone else is
 * refused before a signature exists.
 */
export async function sendIxs(payer: string, seed: Buffer, ixs: Ix[], units = 400_000): Promise<string> {
  const payerKey = base58Decode(payer)!;
  for (const ix of ixs) {
    for (const k of ix.keys) if (k.signer && !k.key.equals(payerKey)) throw new Error("instruction asks for another signer");
  }
  const latest = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])) as { value?: { blockhash?: string } };
  const hash = base58Decode(latest?.value?.blockhash || "");
  if (!hash || hash.length !== 32) throw new SocialError(503, "Solana is not answering. Try again.");
  const message = compileMessage(payerKey, [...computeBudget(units, 20_000n), ...ixs], hash);
  const tx = Buffer.concat([shortvec(1), signEd25519(seed, message), message]);
  if (tx.length > 1232) throw new Error(`transaction too large (${tx.length} bytes)`);
  await simulate(tx);
  const signature = await rpc("sendTransaction", [tx.toString("base64"), { encoding: "base64", skipPreflight: true, maxRetries: 3 }]);
  if (typeof signature !== "string") throw new SocialError(502, "The transaction was not sent.");
  return landed(signature);
}

/**
 * Sign with `seed` as fee payer, leave `cosigner`'s signature empty, simulate,
 * and hand the wire transaction to `submit`, which adds that signature and
 * sends it (Phoenix's onboarder, src/apps/cow/phoenix.ts onboard). Only the
 * payer and `cosigner` may sign: the payer signs nothing else's behalf.
 */
export async function sendCosigned(payer: string, seed: Buffer, ixs: Ix[], cosigner: string, submit: (wire: string) => Promise<string>): Promise<string> {
  const payerKey = base58Decode(payer)!;
  const coKey = base58Decode(cosigner);
  if (!coKey || coKey.equals(payerKey)) throw new Error("bad cosigner");
  for (const ix of ixs) {
    for (const k of ix.keys) if (k.signer && !k.key.equals(payerKey) && !k.key.equals(coKey)) throw new Error("instruction asks for another signer");
  }
  const latest = (await rpc("getLatestBlockhash", [{ commitment: "confirmed" }])) as { value?: { blockhash?: string } };
  const hash = base58Decode(latest?.value?.blockhash || "");
  if (!hash || hash.length !== 32) throw new SocialError(503, "Solana is not answering. Try again.");
  const message = compileMessage(payerKey, ixs, hash, [coKey]);
  // Signatures in the order of the message's first keys: the payer's first, the cosigner's after.
  const n = message[0];
  const keyAt = (i: number) => message.subarray(4 + 32 * i, 4 + 32 * (i + 1));
  if (message[3] < n) throw new Error("unexpected message layout");
  const sigs = Array.from({ length: n }, (_, i) => (keyAt(i).equals(payerKey) ? signEd25519(seed, message) : Buffer.alloc(64)));
  const tx = Buffer.concat([shortvec(n), ...sigs, message]);
  if (tx.length > 1232) throw new Error(`transaction too large (${tx.length} bytes)`);
  await simulate(tx);
  return landed(await submit(tx.toString("base64")));
}

async function landed(signature: string): Promise<string> {
  const done = await waitForSignature(signature);
  if (done.status === "failed") throw new SocialError(400, done.error, { signature });
  return signature;
}

async function simulate(tx: Buffer): Promise<void> {
  const sim = (await rpc("simulateTransaction", [
    tx.toString("base64"),
    { encoding: "base64", sigVerify: false, replaceRecentBlockhash: false, commitment: "processed" },
  ])) as { value?: { err?: unknown; logs?: string[] } };
  if (sim?.value?.err) {
    const logs = (sim.value.logs ?? []).slice(-6).join(" | ");
    console.warn("[apps] simulation failed:", JSON.stringify(sim.value.err), logs);
    if (/insufficient lamports|InsufficientFundsForFee|AccountNotFound/i.test(JSON.stringify(sim.value.err) + logs)) {
      throw new SocialError(400, "Not enough SOL for network fees.", { needsSol: true });
    }
    if (/insufficient funds/i.test(logs)) throw new SocialError(400, "Not enough USDC in the wallet for that amount.");
    throw new SocialError(400, "This transaction would fail right now. Try again in a moment.");
  }
}

/** Every token the wallet holds, by mint, in base units, with decimals. */
export async function tokenBalances(owner: string): Promise<Map<string, { amount: bigint; decimals: number }>> {
  const out = new Map<string, { amount: bigint; decimals: number }>();
  for (const programId of [TOKEN, TOKEN_2022]) {
    const r = (await rpc("getTokenAccountsByOwner", [owner, { programId }, { encoding: "jsonParsed", commitment: "confirmed" }])) as {
      value?: { account?: { data?: { parsed?: { info?: { mint?: string; tokenAmount?: { amount?: string; decimals?: number } } } } } }[];
    };
    for (const a of r?.value ?? []) {
      const info = a.account?.data?.parsed?.info;
      if (!info?.mint || !info.tokenAmount?.amount) continue;
      const had = out.get(info.mint);
      out.set(info.mint, { amount: (had?.amount ?? 0n) + BigInt(info.tokenAmount.amount), decimals: info.tokenAmount.decimals ?? 0 });
    }
  }
  return out;
}

export async function lamports(owner: string): Promise<bigint> {
  const r = (await rpc("getBalance", [owner, { commitment: "confirmed" }])) as { value?: number };
  return BigInt(r?.value ?? 0);
}

export { base58 };
