import { builtInSecretProviderDefinitions } from "@t3tools/secret-provider-definitions/registry";
import * as OnePasswordDriver from "@t3tools/secret-provider-onepassword/server/driver";

import * as BitwardenSecretsDriver from "./bitwardenSecretsDriver.ts";

/** In the shared registry's order. */
export const BUILT_IN_SECRET_PROVIDER_DRIVER_LIST = [
  OnePasswordDriver.driver,
  BitwardenSecretsDriver.driver,
] as const;

export const secretProviderDefinitions = builtInSecretProviderDefinitions;
