import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import {
  BitwardenSecretsProviderConfig,
  definition,
  parseBitwardenSecretReference,
} from "./bitwardenSecrets.ts";

describe("Bitwarden Secrets definition", () => {
  it("accepts UUID references and normalizes them to lowercase", () => {
    const id = "A1B2C3D4-E5F6-4789-ABCD-0123456789EF";
    expect(definition.isReference(`bws://${id}`)).toBe(true);
    expect(parseBitwardenSecretReference(`bws://${id}`)).toBe(id.toLowerCase());
  });

  it("rejects non-UUID or malformed references", () => {
    for (const reference of [
      "--help",
      "00000000-0000-0000-0000-000000000000",
      "bws://not-a-uuid",
      "bws://00000000-0000-0000-0000-000000000000/extra",
      "bws://00000000-0000-0000-0000-000000000000\n",
      "op://Private/OpenAI/credential",
    ]) {
      expect(definition.isReference(reference), reference).toBe(false);
    }
  });

  it("validates optional config fields and rejects unsafe CLI values", () => {
    const decode = Schema.decodeUnknownOption(BitwardenSecretsProviderConfig);
    expect(decode({})._tag).toBe("Some");
    expect(
      decode({
        serverUrl: "https://vault.bitwarden.eu",
        profile: "work_1",
        projectId: "11111111-2222-3333-4444-555555555555",
      })._tag,
    ).toBe("Some");
    expect(decode({ serverUrl: "http://127.0.0.1:8080" })._tag).toBe("Some");

    for (const invalid of [
      { serverUrl: "--help" },
      { serverUrl: "http://vault.example.com" },
      { serverUrl: "https://user:pass@vault.example.com" },
      { serverUrl: "file:///etc/passwd" },
      { profile: "--access-token" },
      { profile: "has space" },
      { projectId: "not-a-uuid" },
    ]) {
      expect(decode(invalid)._tag, JSON.stringify(invalid)).toBe("None");
    }
  });
});
