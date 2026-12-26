import { useAtomValue } from "@effect/atom-react";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { AuthTerminalOperateScope, type EnvironmentId, type ThreadId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react";
import { useState } from "react";
import { useEnvironment } from "../../state/environments";
import { previewEnvironment } from "../../state/preview";
import { useEnvironmentQueryData } from "../../state/query";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { Button } from "../ui/button";
import { stackedThreadToast, toastManager } from "../ui/toast";
import { ThreadDetailsSection } from "./ThreadDetailsSection";

// 改行・方向制御文字・他の不可視文字をそのまま承認 UI に解釈させない。
const approvalText = (text: string) =>
  JSON.stringify(text).replace(
    /[\p{Cf}\p{Zl}\p{Zp}]/gu,
    (character) => `\\u{${character.codePointAt(0)?.toString(16)}}`,
  );

export function ManagedServicesPanel({
  environmentId,
  threadId,
}: {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
}) {
  const environment = useEnvironment(environmentId);
  const enabled = environment?.serverConfig?.environment.capabilities.managedServices === true;
  const permitted = useEnvironmentScope(environmentId, AuthTerminalOperateScope);
  const canDecide = useAtomValue(
    previewEnvironment.decideManagedService.permissionAtom(environmentId),
  );
  const canStop = useAtomValue(previewEnvironment.stopManagedService.permissionAtom(environmentId));
  const snapshot = useEnvironmentQueryData(
    enabled && permitted
      ? previewEnvironment.managedServices({
          environmentId,
          input: { threadId },
        })
      : null,
  );
  const gt = useGT();
  const messages = useMessages();
  const decide = useAtomCommand(previewEnvironment.decideManagedService, { reportFailure: false });
  const stop = useAtomCommand(previewEnvironment.stopManagedService, { reportFailure: false });
  const [busy, setBusy] = useState(false);
  if (
    !enabled ||
    !permitted ||
    snapshot === null ||
    snapshot.approvals.length + snapshot.services.length === 0
  )
    return null;

  const act = async (id: string, approved?: boolean) => {
    setBusy(true);
    const result =
      approved === undefined
        ? await stop({ environmentId, input: { threadId, id } })
        : await decide({ environmentId, input: { threadId, id, approved } });
    setBusy(false);
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: gt`Could not update managed service`,
          description: thrownErrorMessage(squashAtomCommandFailure(result), messages) ?? undefined,
        }),
      );
    }
  };
  return (
    <ThreadDetailsSection
      headingId="thread-details-managed-services-heading"
      title={gt`Managed servers`}
    >
      <ul className="m-0 flex list-none flex-col gap-2 p-0">
        {snapshot.approvals.map((approval) => (
          <li key={approval.id} className="min-w-0 space-y-1.5 px-2 py-1 text-xs">
            <p className="text-muted-foreground">
              <T>Run this command on the environment host?</T>
            </p>
            <code dir="ltr" className="block wrap-anywhere text-foreground">
              {approvalText(approval.command)}
            </code>
            <code dir="ltr" className="block wrap-anywhere text-muted-foreground">
              {approvalText(approval.cwd)}
            </code>
            {canDecide ? (
              <div className="flex flex-wrap gap-1.5">
                <Button size="xs" disabled={busy} onClick={() => void act(approval.id, true)}>
                  <T>Approve and start</T>
                </Button>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={busy}
                  onClick={() => void act(approval.id, false)}
                >
                  <T>Decline</T>
                </Button>
              </div>
            ) : null}
          </li>
        ))}
        {snapshot.services.map((service) => (
          <li
            key={service.id}
            className="flex min-w-0 items-center justify-between gap-2 px-2 py-1 text-xs"
          >
            <span className="truncate">
              {service.status === "starting" ? gt`Starting server…` : service.name}
            </span>
            {canStop ? (
              <Button
                size="xs"
                variant="ghost-destructive"
                disabled={busy}
                onClick={() => void act(service.id)}
              >
                <T>Stop server</T>
              </Button>
            ) : null}
          </li>
        ))}
      </ul>
    </ThreadDetailsSection>
  );
}
