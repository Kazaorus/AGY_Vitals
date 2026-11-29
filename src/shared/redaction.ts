import { PATH_ENV_KEYS, PROBED_ENV_KEYS, SENSITIVE_ENV_KEYS } from "./constants";
import type { ProbedEnvKey, RedactedEnvEntry } from "./types";

const SHA256_K = /* @__PURE__ */ new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = /* @__PURE__ */ new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

/**
 * Pure TypeScript FIPS 180-4 SHA-256 digest (returns 64 lowercase hex chars).
 * Zero external or node:crypto dependency so browser UI and < 20 KB hook bundle share identical behavior.
 */
function sha256Hex(input: string): string {
  const bytes = new TextEncoder().encode(input);
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / 64) * 64;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x1_0000_0000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const hash = new Uint32Array(SHA256_INIT);
  const w = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) {
      w[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15], 7) ^ rotr(w[i - 15], 18) ^ (w[i - 15] >>> 3);
      const s1 = rotr(w[i - 2], 17) ^ rotr(w[i - 2], 19) ^ (w[i - 2] >>> 10);
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }

    let [a, b, c, d, e, f, g, h] = hash;

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  let hex = "";
  for (let i = 0; i < hash.length; i += 1) {
    hex += hash[i].toString(16).padStart(8, "0");
  }
  return hex;
}

/**
 * Returns an irreversible 8-hex-char SHA-256 preview (`sha256:<8hex>`).
 */
export function hashSecretPreview(secret: string): string {
  return `sha256:${sha256Hex(secret).slice(0, 8)}`;
}

const WIN_BACKSLASH_USER_RE = /([A-Za-z]:\\Users\\)([^\\/:*?"<>|\r\n]+)(?=\\|$)/g;
const WIN_SLASH_USER_RE = /([A-Za-z]:\/Users\/)([^/:*?"<>|\r\n]+)(?=\/|$)/g;
const MAC_USER_RE = /(\/Users\/)([^/:*?"<>|\r\n]+)(?=\/|$)/g;
const LINUX_USER_RE = /(\/home\/)([^/:*?"<>|\r\n]+)(?=\/|$)/g;

const URL_CREDENTIALS_RE = /(https?:\/\/)([^/\s:@]+:[^/\s@]+@)/gi;
const SENSITIVE_HEADER_RE =
  /(x-antigravity-csrf-token|x-codeium-csrf-token|authorization)\s*[:=]\s*(Bearer\s+)?(?:"[^"]*"|'[^']*'|[^\s"',;]+)/gi;
const BEARER_TOKEN_RE = /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi;
const ENV_SECRET_ASSIGN_RE =
  /\b([A-Z0-9_]*(?:TOKEN|SECRET|PASSWORD|PASSWD|API_KEY|ACCESS_KEY|PRIVATE_KEY))\s*=\s*(?:"[^"]*"|'[^']*'|[^\s"'&;]+)/g;

/**
 * Replaces OS username path segments (including usernames with spaces) with `<USER>`.
 */
export function redactUserPaths(input: string): string {
  return input
    .replace(WIN_BACKSLASH_USER_RE, "$1<USER>")
    .replace(WIN_SLASH_USER_RE, "$1<USER>")
    .replace(MAC_USER_RE, "$1<USER>")
    .replace(LINUX_USER_RE, "$1<USER>");
}

/**
 * Replaces sensitive credentials (Bearer tokens, Antigravity/Codeium CSRF headers,
 * URL userinfo, and common secret env assignments) with `<REDACTED>`.
 */
export function redactSensitiveSecrets(input: string): string {
  return input
    .replace(URL_CREDENTIALS_RE, "$1<REDACTED>@")
    .replace(SENSITIVE_HEADER_RE, (_match, header: string, bearer?: string) => {
      return `${header}: ${bearer ?? ""}<REDACTED>`;
    })
    .replace(BEARER_TOKEN_RE, "Bearer <REDACTED>")
    .replace(ENV_SECRET_ASSIGN_RE, "$1=<REDACTED>");
}

/**
 * Redacts both OS username paths and sensitive secrets before copying logs or persisting previews.
 */
export function redactLogForCopy(rawLogText: string): string {
  return redactSensitiveSecrets(redactUserPaths(rawLogText));
}

function stripUrlUserInfo(address: string): { sanitized: string; stripped: boolean } {
  const schemeMatch = /^([A-Za-z][A-Za-z0-9+.-]*:\/\/)([^/@\s]+@)(.+)$/.exec(address);
  if (schemeMatch) {
    return {
      sanitized: `${schemeMatch[1]}${schemeMatch[3]}`,
      stripped: true,
    };
  }
  const bareMatch = /^([^/@\s]+@)(.+)$/.exec(address);
  if (bareMatch) {
    return {
      sanitized: bareMatch[2],
      stripped: true,
    };
  }
  return { sanitized: address, stripped: false };
}

function isSensitiveKey(key: ProbedEnvKey): boolean {
  return (SENSITIVE_ENV_KEYS as readonly string[]).includes(key);
}

function isPathKey(key: ProbedEnvKey): boolean {
  return (PATH_ENV_KEYS as readonly string[]).includes(key);
}

/**
 * Redacts a single probed environment variable entry per D-12 rules.
 */
export function redactEnvEntry(key: ProbedEnvKey, rawValue: string | undefined): RedactedEnvEntry {
  const trimmed = rawValue?.trim() ?? "";
  if (trimmed.length === 0) {
    return {
      key,
      status: "missing",
      length: 0,
      preview: "missing",
      redacted: key !== "ANTIGRAVITY_LS_ADDRESS",
    };
  }

  if (isSensitiveKey(key)) {
    return {
      key,
      status: "present",
      length: trimmed.length,
      preview: hashSecretPreview(trimmed),
      redacted: true,
    };
  }

  if (isPathKey(key)) {
    return {
      key,
      status: "present",
      length: trimmed.length,
      preview: redactUserPaths(trimmed),
      redacted: true,
    };
  }

  const { sanitized, stripped } = stripUrlUserInfo(trimmed);
  return {
    key,
    status: "present",
    length: trimmed.length,
    preview: redactUserPaths(sanitized),
    redacted: stripped,
  };
}

/**
 * Builds a complete redacted environment record covering all PROBED_ENV_KEYS.
 */
export function buildRedactedEnvRecord(
  envSource: Record<string, string | undefined>,
): Record<ProbedEnvKey, RedactedEnvEntry> {
  const record = {} as Record<ProbedEnvKey, RedactedEnvEntry>;
  for (const key of PROBED_ENV_KEYS) {
    record[key] = redactEnvEntry(key, envSource[key]);
  }
  return record;
}

/**
 * Deep-clones a report payload and redacts OS username path segments from every string value.
 */
export function sanitizeReportForExport<T>(value: T): T {
  if (typeof value === "string") {
    return redactUserPaths(value) as T;
  }
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeReportForExport(item)) as T;
  }
  if (value !== null && typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(value)) {
      out[k] = sanitizeReportForExport(v);
    }
    return out as T;
  }
  return value;
}
