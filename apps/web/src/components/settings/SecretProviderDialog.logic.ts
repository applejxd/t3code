import { SecretProviderId } from "@t3tools/contracts/secretReference";
import {
  SecretProviderKind,
  SecretProviderLabel,
  type SecretProviderConfig,
} from "@t3tools/contracts/settings";
import {
  BitwardenSecretsProviderConfig,
  type BitwardenProfile,
  type BitwardenProjectId,
  type BitwardenServerUrl,
} from "@t3tools/secret-provider-definitions/bitwarden";
import {
  OnePasswordSecretProviderConfig,
  type OnePasswordAccount,
} from "@t3tools/secret-provider-onepassword/shared/definition";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import { mSource, msg } from "gt-react";

import type { MessageResolver } from "../../i18n/messages";

const decodeSecretProviderId = Schema.decodeOption(SecretProviderId);
const decodeOnePasswordConfig = Schema.decodeUnknownOption(OnePasswordSecretProviderConfig);
const decodeBitwardenSecretsConfig = Schema.decodeUnknownOption(BitwardenSecretsProviderConfig);

export type SupportedSecretProviderKind = "one_password" | "bitwarden_secrets";

export type ClassifiedSecretProvider =
  | { readonly kind: "one_password"; readonly account: OnePasswordAccount }
  | {
      readonly kind: "bitwarden_secrets";
      readonly serverUrl?: BitwardenServerUrl;
      readonly profile?: BitwardenProfile;
      readonly projectId?: BitwardenProjectId;
    }
  | { readonly kind: "unsupported" };

/** Unknown kinds and configs that no longer decode are shown read-only; removal stays available. */
export function classifySecretProvider(provider: SecretProviderConfig): ClassifiedSecretProvider {
  if (provider.kind === "one_password") {
    const decoded = decodeOnePasswordConfig(provider.config);
    return decoded._tag === "Some"
      ? { kind: "one_password", account: decoded.value.account }
      : { kind: "unsupported" };
  }
  if (provider.kind === "bitwarden_secrets") {
    const decoded = decodeBitwardenSecretsConfig(provider.config);
    return decoded._tag === "Some"
      ? {
          kind: "bitwarden_secrets",
          ...(decoded.value.serverUrl === undefined ? {} : { serverUrl: decoded.value.serverUrl }),
          ...(decoded.value.profile === undefined ? {} : { profile: decoded.value.profile }),
          ...(decoded.value.projectId === undefined ? {} : { projectId: decoded.value.projectId }),
        }
      : { kind: "unsupported" };
  }
  return { kind: "unsupported" };
}

/** Stable and readable in settings.json, so re-adding a provider under the same name restores its variables. */
function secretProviderIdFromName(name: string): SecretProviderId | null {
  const slug = name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-|-$/g, "")
    .slice(0, 64)
    .replace(/-$/, "");
  return Option.getOrNull(decodeSecretProviderId(slug));
}

/** Names with no Latin letter or digit (Cyrillic, CJK) have no slug, so they take the first free generic id. */
function fallbackSecretProviderId(
  kind: SupportedSecretProviderKind,
  existingIds: ReadonlySet<string>,
): SecretProviderId {
  const base = kind === "bitwarden_secrets" ? "bitwarden-secrets" : "one-password";
  for (let n = 1; ; n += 1) {
    const id = SecretProviderId.make(n === 1 ? base : `${base}-${n}`);
    if (!existingIds.has(id)) return id;
  }
}

export interface SecretProviderDraft {
  readonly kind: SupportedSecretProviderKind;
  readonly name: string;
  readonly account: string;
  readonly serverUrl: string;
  readonly profile: string;
  readonly projectId: string;
}

export function emptySecretProviderDraft(
  kind: SupportedSecretProviderKind = "bitwarden_secrets",
): SecretProviderDraft {
  return {
    kind,
    name: "",
    account: "",
    serverUrl: "",
    profile: "",
    projectId: "",
  };
}

export function draftFromSecretProvider(provider: SecretProviderConfig): SecretProviderDraft {
  const classified = classifySecretProvider(provider);
  if (classified.kind === "bitwarden_secrets") {
    return {
      kind: "bitwarden_secrets",
      name: provider.label,
      account: "",
      serverUrl: classified.serverUrl ?? "",
      profile: classified.profile ?? "",
      projectId: classified.projectId ?? "",
    };
  }
  return {
    kind: "one_password",
    name: provider.label,
    account: classified.kind === "one_password" ? classified.account : "",
    serverUrl: "",
    profile: "",
    projectId: "",
  };
}

export type SecretProviderTarget =
  | { readonly mode: "add" }
  | { readonly mode: "edit"; readonly id: SecretProviderId };

export type SecretProviderDraftIssues = {
  readonly [Field in Exclude<keyof SecretProviderDraft, "kind">]?: string;
};

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
  emptyMessage: string,
): Result.Result<S["Type"], string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.fail(emptyMessage);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

function decodeOptionalField<S extends Schema.ConstraintDecoder<unknown>>(
  schema: S,
  value: string,
): Result.Result<S["Type"] | undefined, string> {
  const trimmed = value.trim();
  if (trimmed.length === 0) return Result.succeed(undefined);
  return Result.mapError(Schema.decodeResult(schema)(trimmed), (error) => error.message);
}

/** The settings entry a draft adds or replaces, or every field that blocks it, one message each. */
export function secretProviderFromDraft(
  draft: SecretProviderDraft,
  existingIds: ReadonlySet<string>,
  target: SecretProviderTarget,
  resolve: MessageResolver = mSource,
): Result.Result<
  { readonly id: SecretProviderId; readonly config: SecretProviderConfig },
  SecretProviderDraftIssues
> {
  const label = decodeField(SecretProviderLabel, draft.name, resolve(msg("Enter a name.")));

  let id: SecretProviderId | null = null;
  let nameIssue: string | undefined;
  if (Result.isFailure(label)) {
    nameIssue = label.failure;
  } else if (target.mode === "edit") {
    id = target.id;
  } else {
    id =
      secretProviderIdFromName(label.success) ?? fallbackSecretProviderId(draft.kind, existingIds);
    if (existingIds.has(id)) nameIssue = resolve(msg("A secret provider with this name exists."));
  }

  if (draft.kind === "bitwarden_secrets") {
    const serverUrl = decodeOptionalField(
      BitwardenSecretsProviderConfig.fields.serverUrl,
      draft.serverUrl,
    );
    const profile = decodeOptionalField(
      BitwardenSecretsProviderConfig.fields.profile,
      draft.profile,
    );
    const projectId = decodeOptionalField(
      BitwardenSecretsProviderConfig.fields.projectId,
      draft.projectId,
    );
    if (
      id === null ||
      nameIssue !== undefined ||
      Result.isFailure(label) ||
      Result.isFailure(serverUrl) ||
      Result.isFailure(profile) ||
      Result.isFailure(projectId)
    ) {
      return Result.fail({
        ...(nameIssue === undefined ? {} : { name: nameIssue }),
        ...(Result.isFailure(serverUrl) ? { serverUrl: serverUrl.failure } : {}),
        ...(Result.isFailure(profile) ? { profile: profile.failure } : {}),
        ...(Result.isFailure(projectId) ? { projectId: projectId.failure } : {}),
      });
    }
    return Result.succeed({
      id,
      config: {
        kind: SecretProviderKind.make("bitwarden_secrets"),
        label: label.success,
        config: {
          ...(serverUrl.success === undefined ? {} : { serverUrl: serverUrl.success }),
          ...(profile.success === undefined ? {} : { profile: profile.success }),
          ...(projectId.success === undefined ? {} : { projectId: projectId.success }),
        },
      },
    });
  }

  const account = decodeField(
    OnePasswordSecretProviderConfig.fields.account,
    draft.account,
    resolve(msg("Enter the 1Password account.")),
  );

  if (
    id === null ||
    nameIssue !== undefined ||
    Result.isFailure(label) ||
    Result.isFailure(account)
  ) {
    return Result.fail({
      ...(nameIssue === undefined ? {} : { name: nameIssue }),
      ...(Result.isFailure(account) ? { account: account.failure } : {}),
    });
  }

  return Result.succeed({
    id,
    config: {
      kind: SecretProviderKind.make("one_password"),
      label: label.success,
      config: { account: account.success },
    },
  });
}
