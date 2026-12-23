// Purpose: Derive EIP-191 wallet sign-in messages and recover the signer address for KeltarHQ.
//
// Wallet sign-in follows the sign-in-with-ethereum (EIP-4361) style: one message
// names the domain, the address, a single-use nonce, the issued-at and the
// statement, and the server recovers the signer with EIP-191 personal_sign.
// The in-tree @noble/curves and @noble/hashes packages are used; no external
// package is added.
import { secp256k1 } from "@noble/curves/secp256k1";
import { keccak_256 } from "@noble/hashes/sha3";

/** The statement every wallet sign-in message carries. */
export const SIGN_IN_STATEMENT = "Sign in to KeltarHQ";

/** One wallet sign-in message built by the server. */
export interface SignInMessage {
  readonly domain: string;
  readonly address: string;
  readonly nonce: string;
  readonly issuedAt: string;
  readonly expirationTime: string;
  readonly statement: string;
  readonly message: string;
}

/** Options for building a message. */
export interface MessageOptions {
  readonly domain: string;
  readonly address: string;
  readonly nonce: string;
  readonly now: Date;
  readonly ttlMs?: number;
}

const defaultTtlMs = 5 * 60 * 1000;

/** Lower-cases and validates one Ethereum address (0x + 40 hex). */
export function normalizeAddress(address: string): string | undefined {
  const trimmed = address.trim();
  if (!/^0x[0-9a-fA-F]{40}$/.test(trimmed)) return undefined;
  return trimmed.toLowerCase();
}

/**
 * Builds an EIP-4361 style sign-in message. The server owns the message, the
 * client signs this exact text with personal_sign.
 */
export function buildMessage(options: MessageOptions): SignInMessage {
  const address = normalizeAddress(options.address);
  if (!address) throw new Error("Wallet address is invalid");
  const issuedAt = options.now.toISOString();
  const expirationTime = new Date(
    options.now.getTime() + (options.ttlMs ?? defaultTtlMs),
  ).toISOString();
  const message = [
    `${options.domain} wants you to sign in with your Ethereum account:`,
    address,
    "",
    SIGN_IN_STATEMENT,
    "",
    `Domain: ${options.domain}`,
    `Nonce: ${options.nonce}`,
    `Issued At: ${issuedAt}`,
    `Expiration Time: ${expirationTime}`,
  ].join("\n");
  return {
    domain: options.domain,
    address,
    nonce: options.nonce,
    issuedAt,
    expirationTime,
    statement: SIGN_IN_STATEMENT,
    message,
  };
}

/** Parses the message the server issued back into its fields. */
export function parseMessage(message: string): SignInMessage | undefined {
  const lines = message.split("\n");
  if (lines.length < 8) return undefined;
  const [
    first,
    address,
    blank1,
    statement,
    blank2,
    domain,
    nonce,
    issuedAt,
    ...rest
  ] = lines;
  if (blank1 !== "" || blank2 !== "" || blank1 !== blank2) return undefined;
  if (!first?.endsWith(" wants you to sign in with your Ethereum account:"))
    return undefined;
  if (statement !== SIGN_IN_STATEMENT) return undefined;
  if (!domain?.startsWith("Domain: ")) return undefined;
  if (!nonce?.startsWith("Nonce: ")) return undefined;
  if (!issuedAt?.startsWith("Issued At: ")) return undefined;
  const expiryLine = rest.find((line) => line.startsWith("Expiration Time: "));
  if (!expiryLine) return undefined;
  const normalized = normalizeAddress(address ?? "");
  if (!normalized) return undefined;
  const parsedDomain = domain.slice("Domain: ".length);
  if (
    parsedDomain !==
    first.slice(0, -" wants you to sign in with your Ethereum account:".length)
  )
    return undefined;
  return {
    domain: parsedDomain,
    address: normalized,
    nonce: nonce.slice("Nonce: ".length),
    issuedAt: issuedAt.slice("Issued At: ".length),
    expirationTime: expiryLine.slice("Expiration Time: ".length),
    statement: SIGN_IN_STATEMENT,
    message,
  };
}

/** EIP-191 personal_sign hash of a message. */
export function personalSignHash(message: string): Uint8Array {
  const body = new TextEncoder().encode(message);
  const prefix = new TextEncoder().encode(
    `\x19Ethereum Signed Message:\n${body.length}`,
  );
  const joined = new Uint8Array(prefix.length + body.length);
  joined.set(prefix, 0);
  joined.set(body, prefix.length);
  return keccak_256(joined);
}

/** Recovers the lower-case signer address from a 65-byte (or serialized) signature. */
export function recoverSigner(
  message: string,
  signature: string,
): string | undefined {
  const hex = signature.startsWith("0x") ? signature.slice(2) : signature;
  if (!/^[0-9a-fA-F]{128}(1b|1c|00|01)?$/.test(hex)) return undefined;
  const body = hex.slice(0, 128);
  const r = BigInt(`0x${body.slice(0, 64)}`);
  const s = BigInt(`0x${body.slice(64, 128)}`);
  const vHex = hex.length === 130 ? hex.slice(128, 130) : undefined;
  if (!vHex) return undefined;
  const v = parseInt(vHex, 16);
  const recovery = v >= 27 ? v - 27 : v;
  if (recovery !== 0 && recovery !== 1) return undefined;
  if (r <= 0n || r >= secp256k1.CURVE.n || s <= 0n || s >= secp256k1.CURVE.n)
    return undefined;
  try {
    const signatureObj = new secp256k1.Signature(r, s).addRecoveryBit(recovery);
    const point = signatureObj.recoverPublicKey(personalSignHash(message));
    const uncompressed = point.toRawBytes(false);
    const hash = keccak_256(uncompressed.slice(1));
    return `0x${Buffer.from(hash.slice(-20)).toString("hex")}`;
  } catch {
    return undefined;
  }
}
