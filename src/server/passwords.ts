import { randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

/** scrypt record `salt:hash`, not a passphrase that happens to contain a colon. */
export function isStoredSecret(value: string | undefined | null): boolean {
  if (!value) return false;
  const parts = value.split(":");
  if (parts.length !== 2) return false;
  const [salt, hash] = parts;
  return /^[0-9a-f]{32}$/i.test(salt ?? "") && /^[0-9a-f]{64}$/i.test(hash ?? "");
}

export function hashPassword(password: string, salt?: string): string {
  const s = salt ?? randomBytes(16).toString("hex");
  const hash = scryptSync(password, s, 32).toString("hex");
  return `${s}:${hash}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  if (!stored) return false;
  // Legacy plain-text fallback during migration
  if (!stored.includes(":")) return password === stored;
  const [salt, hash] = stored.split(":");
  if (!salt || !hash) return false;
  const next = scryptSync(password, salt, 32);
  const prev = Buffer.from(hash, "hex");
  if (prev.length !== next.length) return false;
  return timingSafeEqual(prev, next);
}
