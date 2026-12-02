import { createHmac, timingSafeEqual } from "node:crypto";

export class MigrationGate {
  private readonly paused = new Set<string>();
  private readonly active = new Map<string, number>();
  private readonly waiters = new Map<string, (() => void)[]>();

  enter(name: string) {
    if (this.paused.has(name)) throw new Error("document-migrating");
    this.active.set(name, (this.active.get(name) ?? 0) + 1);
  }
  leave(name: string) {
    const count = (this.active.get(name) ?? 1) - 1;
    if (count > 0) this.active.set(name, count);
    else {
      this.active.delete(name);
      for (const resolve of this.waiters.get(name) ?? []) resolve();
      this.waiters.delete(name);
    }
  }
  async pause(name: string) {
    this.paused.add(name);
    if ((this.active.get(name) ?? 0) > 0)
      await new Promise<void>((resolve) =>
        this.waiters.set(name, [...(this.waiters.get(name) ?? []), resolve]),
      );
  }
  resume(name: string) {
    this.paused.delete(name);
  }
  isPaused(name: string) {
    return this.paused.has(name);
  }
}

export function verifyMigrationToken(raw: string, secret: string, id: string) {
  if (secret.length < 32) throw new Error("migration-secret-required");
  const [header, body, signature, extra] = raw
    .replace(/^Bearer /, "")
    .split(".");
  if (!header || !body || !signature || extra)
    throw new Error("invalid-migration-token");
  if (JSON.parse(Buffer.from(header, "base64url").toString()).alg !== "HS256")
    throw new Error("invalid-migration-algorithm");
  const expected = createHmac("sha256", secret)
    .update(`${header}.${body}`)
    .digest();
  const actual = Buffer.from(signature, "base64url");
  if (actual.length !== expected.length || !timingSafeEqual(expected, actual))
    throw new Error("invalid-migration-signature");
  const claims = JSON.parse(Buffer.from(body, "base64url").toString()) as {
    purpose?: string;
    sub?: string;
    exp?: number;
    migration_id?: string;
    fence?: number;
    epoch?: number;
  };
  if (
    claims.purpose !== "migration" ||
    claims.sub !== id ||
    typeof claims.exp !== "number" ||
    claims.exp * 1000 <= Date.now()
  )
    throw new Error("expired-migration-token");
  if (
    !claims.migration_id ||
    !Number.isSafeInteger(claims.fence) ||
    claims.fence! < 1 ||
    !Number.isSafeInteger(claims.epoch) ||
    claims.epoch! < 1
  )
    throw new Error("invalid-migration-generation");
  return claims as typeof claims & {
    migration_id: string;
    fence: number;
    epoch: number;
  };
}
