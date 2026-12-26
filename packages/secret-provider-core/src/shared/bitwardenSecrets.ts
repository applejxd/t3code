import { SecretProviderKind } from "@t3tools/contracts/settings";
import * as Schema from "effect/Schema";

import { defineSecretProvider } from "./definition.ts";

const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROFILE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;
const REFERENCE_PATTERN =
  /^bws:\/\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/i;
const MAX_SERVER_URL_LENGTH = 2048;

const LOOPBACK_HOSTS = new Set(["localhost", "127.0.0.1", "[::1]", "::1"]);

function isValidServerUrl(value: string): boolean {
  if (value.length === 0 || value.length > MAX_SERVER_URL_LENGTH || /\s/.test(value)) {
    return false;
  }
  try {
    const parsed = new URL(value);
    const allowedProtocol =
      parsed.protocol === "https:" ||
      (parsed.protocol === "http:" && LOOPBACK_HOSTS.has(parsed.hostname.toLowerCase()));
    return (
      allowedProtocol && parsed.host.length > 0 && parsed.username === "" && parsed.password === ""
    );
  } catch {
    return false;
  }
}

export const BitwardenServerUrl = Schema.String.check(
  Schema.isMaxLength(MAX_SERVER_URL_LENGTH),
  Schema.makeFilter((value: string) =>
    isValidServerUrl(value)
      ? true
      : "Server URL must be an https:// URL (or http:// for localhost) without credentials or spaces.",
  ),
).pipe(Schema.brand("BitwardenServerUrl"));
export type BitwardenServerUrl = typeof BitwardenServerUrl.Type;

export const BitwardenProfile = Schema.String.check(
  Schema.isMaxLength(64),
  Schema.makeFilter((value: string) =>
    PROFILE_PATTERN.test(value)
      ? true
      : "Profile must start with a letter or number and contain only letters, numbers, '.', '_', or '-'.",
  ),
).pipe(Schema.brand("BitwardenProfile"));
export type BitwardenProfile = typeof BitwardenProfile.Type;

export const BitwardenProjectId = Schema.String.check(
  Schema.makeFilter((value: string) =>
    UUID_PATTERN.test(value) ? true : "Project ID must be a UUID.",
  ),
).pipe(Schema.brand("BitwardenProjectId"));
export type BitwardenProjectId = typeof BitwardenProjectId.Type;

export const BitwardenSecretsProviderConfig = Schema.Struct({
  serverUrl: Schema.optionalKey(BitwardenServerUrl),
  profile: Schema.optionalKey(BitwardenProfile),
  projectId: Schema.optionalKey(BitwardenProjectId),
});
export type BitwardenSecretsProviderConfig = typeof BitwardenSecretsProviderConfig.Type;

export function parseBitwardenSecretReference(reference: string): string | undefined {
  const match = REFERENCE_PATTERN.exec(reference);
  return match?.[1]?.toLowerCase();
}

const BITWARDEN_SECRETS_REFERENCE_EXAMPLE = "bws://00000000-0000-0000-0000-000000000000";
const BITWARDEN_SECRETS_INVALID_REFERENCE_MESSAGE = `Use a Bitwarden secret reference like ${BITWARDEN_SECRETS_REFERENCE_EXAMPLE}.`;

export const definition = defineSecretProvider({
  kind: SecretProviderKind.make("bitwarden_secrets"),
  label: "Bitwarden Secrets",
  configSchema: BitwardenSecretsProviderConfig,
  isReference: (reference) => parseBitwardenSecretReference(reference) !== undefined,
  referencePlaceholder: BITWARDEN_SECRETS_REFERENCE_EXAMPLE,
  invalidReferenceMessage: BITWARDEN_SECRETS_INVALID_REFERENCE_MESSAGE,
});
