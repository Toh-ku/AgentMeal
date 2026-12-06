import fs from "node:fs";
import path from "node:path";
import type { SecretStore, StoredProviderSettings } from "@agent-meal/core";

export class FileSecretStore implements SecretStore {
  private readonly filePath: string;

  constructor(dataDir: string) {
    this.filePath = path.resolve(dataDir, "secrets.json");
  }

  getProviderSettings(): StoredProviderSettings | null {
    if (fs.existsSync(this.filePath)) {
      const raw = fs.readFileSync(this.filePath, "utf8");
      return JSON.parse(raw) as StoredProviderSettings;
    }

    const envKey = process.env.AGENTMEAL_MODEL_API_KEY?.trim();
    if (envKey) {
      return {
        provider: "deepseek",
        baseUrl: "https://api.deepseek.com",
        chatModel: "deepseek-chat",
        visionModel: "deepseek-flash",
        apiKey: envKey,
        visionProvider: null,
        visionBaseUrl: null,
        visionApiKey: null,
        updatedAt: null,
      };
    }

    return null;
  }

  saveProviderSettings(settings: StoredProviderSettings): void {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    fs.writeFileSync(this.filePath, JSON.stringify(settings, null, 2), {
      encoding: "utf8",
      mode: 0o600,
    });
  }
}
