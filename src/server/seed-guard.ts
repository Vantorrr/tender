import type { User } from "@/lib/types";
import { isStoredSecret } from "@/server/passwords";

/**
 * A fresh production database must not be born with any published demo password
 * or secret key. Only an already hashed account is kept as stored. A plaintext
 * superadmin is created only when SUPERADMIN_PASSWORD is set.
 */
export function usersForSeed(
  users: User[],
  env: { nodeEnv?: string; superPassword?: string; superKey?: string } = {},
): User[] {
  const nodeEnv = env.nodeEnv ?? process.env.NODE_ENV;
  if (nodeEnv !== "production") return users;
  const superPassword = (env.superPassword ?? process.env.SUPERADMIN_PASSWORD ?? "").trim();
  const superKey = (env.superKey ?? process.env.SUPERADMIN_SECRET_KEY ?? "").trim();
  return users.flatMap((user) => {
    if (isStoredSecret(user.password)) return [user];
    if (user.role !== "superadmin" || superPassword.length < 8) return [];
    const next: User = { ...user, password: superPassword };
    if (superKey.length >= 8) next.secretKey = superKey;
    else delete next.secretKey;
    return [next];
  });
}
