import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { emptySecretProviderDraft, secretProviderFromDraft } from "./SecretProviderDialog.logic";

describe("secretProviderFromDraft", () => {
  it("adds a 1Password provider keyed by its name and reports every field that blocks it", () => {
    expect(
      secretProviderFromDraft(
        {
          ...emptySecretProviderDraft("one_password"),
          name: "  1Password!  ",
          account: "my.1password.com",
        },
        new Set(),
        { mode: "add" },
      ),
    ).toEqual(
      Result.succeed({
        id: "1password",
        config: {
          kind: "one_password",
          label: "1Password!",
          config: { account: "my.1password.com" },
        },
      }),
    );

    const blocked = secretProviderFromDraft(
      { ...emptySecretProviderDraft("one_password"), name: "1Password", account: "--help" },
      new Set(["1password"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).toSorted()).toEqual([
      "account",
      "name",
    ]);
  });

  it("adds a Bitwarden Secrets provider with optional fields and rejects invalid CLI flags", () => {
    expect(
      secretProviderFromDraft(
        { ...emptySecretProviderDraft("bitwarden_secrets"), name: "  Bitwarden  " },
        new Set(),
        { mode: "add" },
      ),
    ).toEqual(
      Result.succeed({
        id: "bitwarden",
        config: {
          kind: "bitwarden_secrets",
          label: "Bitwarden",
          config: {},
        },
      }),
    );

    expect(
      secretProviderFromDraft(
        {
          ...emptySecretProviderDraft("bitwarden_secrets"),
          name: "EU Vault",
          serverUrl: "https://vault.bitwarden.eu",
          profile: "work",
          projectId: "11111111-2222-4333-8444-555555555555",
        },
        new Set(),
        { mode: "add" },
      ),
    ).toEqual(
      Result.succeed({
        id: "eu-vault",
        config: {
          kind: "bitwarden_secrets",
          label: "EU Vault",
          config: {
            serverUrl: "https://vault.bitwarden.eu",
            profile: "work",
            projectId: "11111111-2222-4333-8444-555555555555",
          },
        },
      }),
    );

    const blocked = secretProviderFromDraft(
      {
        ...emptySecretProviderDraft("bitwarden_secrets"),
        name: "Bitwarden",
        serverUrl: "--help",
        profile: "--profile",
        projectId: "not-a-uuid",
      },
      new Set(["bitwarden"]),
      { mode: "add" },
    );
    expect(Result.isFailure(blocked) && Object.keys(blocked.failure).toSorted()).toEqual([
      "name",
      "profile",
      "projectId",
      "serverUrl",
    ]);
  });
});
