import crypto from "node:crypto";
import type { PasswordHasher } from "@agent-meal/core";

const KEY_LEN = 64;

export class ScryptPasswordHasher implements PasswordHasher {
  hash(password: string): string {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = crypto.scryptSync(password, salt, KEY_LEN).toString("hex");
    return `scrypt$${salt}$${derived}`;
  }

  verify(password: string, storedHash: string): boolean {
    const parts = storedHash.split("$");
    if (parts.length !== 3 || parts[0] !== "scrypt") {
      return false;
    }
    const [, salt, expectedHex] = parts;
    if (!salt || !expectedHex) {
      return false;
    }
    try {
      const expected = Buffer.from(expectedHex, "hex");
      const actual = crypto.scryptSync(password, salt, expected.length);
      if (actual.length !== expected.length) {
        return false;
      }
      return crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
}
