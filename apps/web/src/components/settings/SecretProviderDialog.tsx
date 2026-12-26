import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { SecretProviderId } from "@t3tools/contracts/secretReference";
import type { SecretProviderConfig } from "@t3tools/contracts/settings";
import * as Result from "effect/Result";
import { useState } from "react";
import { T, useGT, useMessages, Var } from "gt-react";

import { useUpdateEnvironmentSettings } from "../../hooks/useSettings";
import { Button } from "../ui/button";
import {
  Dialog,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogPanel,
  DialogPopup,
  DialogTitle,
} from "../ui/dialog";
import { Input } from "../ui/input";
import { Label } from "../ui/label";
import { Select, SelectItem, SelectPopup, SelectTrigger, SelectValue } from "../ui/select";
import {
  draftFromSecretProvider,
  emptySecretProviderDraft,
  secretProviderFromDraft,
  type SecretProviderDraft,
  type SupportedSecretProviderKind,
} from "./SecretProviderDialog.logic";

const PROVIDER_KIND_LABELS: Readonly<Record<SupportedSecretProviderKind, string>> = {
  bitwarden_secrets: "Bitwarden Secrets",
  one_password: "1Password",
};

/** Mounted per open, so each open starts from a fresh draft. */
export function SecretProviderDialog({
  onClose,
  environmentId,
  environmentLabel,
  existingIds,
  existing,
}: {
  readonly onClose: () => void;
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly existingIds: ReadonlySet<string>;
  readonly existing?: { readonly id: SecretProviderId; readonly config: SecretProviderConfig };
}) {
  const messages = useMessages();
  const gt = useGT();
  const updateSettings = useUpdateEnvironmentSettings(environmentId);
  const [draft, setDraft] = useState<SecretProviderDraft>(() =>
    existing ? draftFromSecretProvider(existing.config) : emptySecretProviderDraft(),
  );
  const [submitted, setSubmitted] = useState(false);
  const result = secretProviderFromDraft(
    draft,
    existingIds,
    existing ? { mode: "edit", id: existing.id } : { mode: "add" },
    messages,
  );
  const issues = Result.isFailure(result) ? result.failure : {};
  const nameError = submitted ? issues.name : undefined;
  const accountError = submitted ? issues.account : undefined;
  const serverUrlError = submitted ? issues.serverUrl : undefined;
  const profileError = submitted ? issues.profile : undefined;
  const projectIdError = submitted ? issues.projectId : undefined;

  const update = (patch: Partial<SecretProviderDraft>) => setDraft({ ...draft, ...patch });
  const save = () => {
    setSubmitted(true);
    if (Result.isFailure(result)) return;
    updateSettings({ secretProviders: { [result.success.id]: result.success.config } });
    onClose();
  };

  return (
    <Dialog
      open
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <DialogPopup className="max-w-md">
        <DialogHeader>
          <DialogTitle>
            {existing ? gt`Edit ${{ label: existing.config.label }}` : gt`Add a secret provider`}
          </DialogTitle>
          <DialogDescription>
            {draft.kind === "bitwarden_secrets" ? (
              <T>
                Provider variables on <Var>{environmentLabel}</Var> can read values from Bitwarden
                Secrets Manager. Values are read with the bws CLI and BWS_ACCESS_TOKEN on that
                server when a provider starts.
              </T>
            ) : (
              <T>
                Provider variables on <Var>{environmentLabel}</Var> can read values from it by name.
                Values are read with the op CLI on that server when a provider starts.
              </T>
            )}
          </DialogDescription>
        </DialogHeader>
        <DialogPanel>
          <form
            id="secret-provider-form"
            className="grid gap-4"
            onSubmit={(event) => {
              event.preventDefault();
              save();
            }}
          >
            {existing === undefined ? (
              <div className="grid gap-1.5">
                <Label htmlFor="secret-provider-kind">
                  <T>Provider type</T>
                </Label>
                <Select
                  value={draft.kind}
                  onValueChange={(next) => {
                    if (next === "bitwarden_secrets" || next === "one_password") {
                      setSubmitted(false);
                      update({ kind: next });
                    }
                  }}
                >
                  <SelectTrigger id="secret-provider-kind">
                    <SelectValue>{PROVIDER_KIND_LABELS[draft.kind]}</SelectValue>
                  </SelectTrigger>
                  <SelectPopup align="start" alignItemWithTrigger={false}>
                    <SelectItem value="bitwarden_secrets">
                      {PROVIDER_KIND_LABELS.bitwarden_secrets}
                    </SelectItem>
                    <SelectItem value="one_password">
                      {PROVIDER_KIND_LABELS.one_password}
                    </SelectItem>
                  </SelectPopup>
                </Select>
              </div>
            ) : null}
            <div className="grid gap-1.5">
              <Label htmlFor="secret-provider-name">
                <T>Name</T>
              </Label>
              <Input
                id="secret-provider-name"
                placeholder={draft.kind === "bitwarden_secrets" ? gt`Bitwarden` : gt`Personal`}
                value={draft.name}
                onChange={(event) => update({ name: event.target.value })}
                maxLength={64}
                aria-invalid={nameError !== undefined}
                aria-describedby={
                  nameError !== undefined ? "secret-provider-name-error" : undefined
                }
                autoFocus
              />
              {nameError !== undefined ? (
                <p
                  id="secret-provider-name-error"
                  role="alert"
                  className="text-xs text-destructive"
                >
                  {nameError}
                </p>
              ) : null}
            </div>
            {draft.kind === "bitwarden_secrets" ? (
              <>
                <div className="grid gap-1.5">
                  <Label htmlFor="secret-provider-server-url">
                    <T>Server URL (optional)</T>
                  </Label>
                  <Input
                    id="secret-provider-server-url"
                    placeholder="https://vault.bitwarden.com"
                    value={draft.serverUrl}
                    onChange={(event) => update({ serverUrl: event.target.value })}
                    maxLength={2048}
                    spellCheck={false}
                    aria-invalid={serverUrlError !== undefined}
                    aria-describedby={
                      serverUrlError !== undefined ? "secret-provider-server-url-error" : undefined
                    }
                  />
                  {serverUrlError !== undefined ? (
                    <p
                      id="secret-provider-server-url-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {serverUrlError}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    <T>Leave empty for Bitwarden Cloud, or enter your EU or self-hosted URL.</T>
                  </p>
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="secret-provider-profile">
                    <T>Profile (optional)</T>
                  </Label>
                  <Input
                    id="secret-provider-profile"
                    placeholder="default"
                    value={draft.profile}
                    onChange={(event) => update({ profile: event.target.value })}
                    maxLength={64}
                    spellCheck={false}
                    aria-invalid={profileError !== undefined}
                    aria-describedby={
                      profileError !== undefined ? "secret-provider-profile-error" : undefined
                    }
                  />
                  {profileError !== undefined ? (
                    <p
                      id="secret-provider-profile-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {profileError}
                    </p>
                  ) : null}
                </div>
                <div className="grid gap-1.5">
                  <Label htmlFor="secret-provider-project-id">
                    <T>Project ID (optional)</T>
                  </Label>
                  <Input
                    id="secret-provider-project-id"
                    placeholder="00000000-0000-0000-0000-000000000000"
                    value={draft.projectId}
                    onChange={(event) => update({ projectId: event.target.value })}
                    maxLength={36}
                    spellCheck={false}
                    aria-invalid={projectIdError !== undefined}
                    aria-describedby={
                      projectIdError !== undefined ? "secret-provider-project-id-error" : undefined
                    }
                  />
                  {projectIdError !== undefined ? (
                    <p
                      id="secret-provider-project-id-error"
                      role="alert"
                      className="text-xs text-destructive"
                    >
                      {projectIdError}
                    </p>
                  ) : null}
                  <p className="text-xs text-muted-foreground">
                    <T>Scopes batch reads to one project. Authentication uses BWS_ACCESS_TOKEN.</T>
                  </p>
                </div>
              </>
            ) : (
              <div className="grid gap-1.5">
                <Label htmlFor="secret-provider-account">
                  <T>Account</T>
                </Label>
                <Input
                  id="secret-provider-account"
                  placeholder="my.1password.com"
                  value={draft.account}
                  onChange={(event) => update({ account: event.target.value })}
                  maxLength={253}
                  spellCheck={false}
                  aria-invalid={accountError !== undefined}
                  aria-describedby={
                    accountError !== undefined ? "secret-provider-account-error" : undefined
                  }
                />
                {accountError !== undefined ? (
                  <p
                    id="secret-provider-account-error"
                    role="alert"
                    className="text-xs text-destructive"
                  >
                    {accountError}
                  </p>
                ) : null}
                <p className="text-xs text-muted-foreground">
                  <T>
                    The account shorthand, sign-in address without https://, or ID that op account
                    list shows.
                  </T>
                </p>
              </div>
            )}
          </form>
        </DialogPanel>
        <DialogFooter variant="bare">
          <Button variant="outline" onClick={onClose}>
            <T>Cancel</T>
          </Button>
          <Button
            type="submit"
            form="secret-provider-form"
            disabled={submitted && Result.isFailure(result)}
          >
            {existing ? gt`Save changes` : gt`Add provider`}
          </Button>
        </DialogFooter>
      </DialogPopup>
    </Dialog>
  );
}
