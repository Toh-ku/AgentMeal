import crypto from "node:crypto";
import type { PasswordHasher } from "@agent-meal/core";

const KEY_LEN = 64;

function scryptAsync(
  password: string,
  salt: string,
  keylen: number,
): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, keylen, (err, derivedKey) => {
      if (err) {
        reject(err);
        return;
      }
      resolve(derivedKey);
    });
  });
}

export class ScryptPasswordHasher implements PasswordHasher {
  async hash(password: string): Promise<string> {
    const salt = crypto.randomBytes(16).toString("hex");
    const derived = (await scryptAsync(password, salt, KEY_LEN)).toString("hex");
    return `scrypt$${salt}$${derived}`;
  }

  async verify(password: string, storedHash: string): Promise<boolean> {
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
      const actual = await scryptAsync(password, salt, expected.length);
      if (actual.length !== expected.length) {
        return false;
      }
      return crypto.timingSafeEqual(actual, expected);
    } catch {
      return false;
    }
  }
}
