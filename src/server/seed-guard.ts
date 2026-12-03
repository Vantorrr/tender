import type { User } from "@/lib/types";

/**
 * A fresh production database must not be born with the published demo password
 * or the published superadmin key. An already hashed account is left untouched:
 * the owner changes that password in the cabinet.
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
    if (user.role !== "superadmin") return [user];
    if (user.password?.includes(":")) return [user];
    if (superPassword.length < 8) return [];
    const next: User = { ...user, password: superPassword };
    if (superKey.length >= 8) next.secretKey = superKey;
    else delete next.secretKey;
    return [next];
  });
}
