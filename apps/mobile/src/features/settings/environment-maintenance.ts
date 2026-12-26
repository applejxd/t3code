import {
  AuthEnvironmentMaintainScope,
  sessionGrantsScope,
  type AuthSessionState,
} from "@t3tools/contracts/auth";
import type { ExecutionEnvironmentCapabilities } from "@t3tools/contracts/environment";
import type { ServerProvider } from "@t3tools/contracts/server";
import {
  CLI_RELEASE_INDEX_PAGE_SIZE,
  CLI_RELEASES_PAGE_URL,
  cliReleaseChannelOf,
  cliReleaseIndexPageUrl,
  compareCliReleaseVersions,
  newestCliReleaseVersion,
} from "@t3tools/shared/cliRelease";
import { getMessages, msg } from "gt-react-native";
import * as Schema from "effect/Schema";

export function canMaintainEnvironment(session: AuthSessionState | null, connected: boolean) {
  return (
    connected &&
    session?.authenticated === true &&
    sessionGrantsScope(session, AuthEnvironmentMaintainScope)
  );
}

export function supportsEnvironmentUpdate(
  capabilities: Pick<ExecutionEnvironmentCapabilities, "serverSelfUpdate" | "desktopAppUpdate">,
) {
  return (
    capabilities.serverSelfUpdate !== undefined &&
    (capabilities.serverSelfUpdate !== "desktop-managed" || capabilities.desktopAppUpdate === true)
  );
}

export function canUpdateEnvironmentProvider(provider: ServerProvider) {
  const compatibility = provider.compatibilityAdvisory?.latestVersionStatus;
  return (
    provider.installed &&
    provider.availability !== "unavailable" &&
    provider.versionAdvisory?.status === "behind_latest" &&
    provider.versionAdvisory.canUpdate &&
    provider.versionAdvisory.latestVersion !== null &&
    compatibility !== "broken" &&
    compatibility !== "unsupported" &&
    provider.updateState?.status !== "running" &&
    provider.updateState?.status !== "queued"
  );
}

const Release = Schema.Struct({
  tag_name: Schema.String,
  draft: Schema.optionalKey(Schema.Boolean),
});
const decodeReleases = Schema.decodeUnknownSync(Schema.Array(Release));

async function fetchReleases(url: string, accept: string, signal: AbortSignal) {
  const response = await fetch(url, { signal, headers: { Accept: accept } });
  if (!response.ok) {
    throw new Error(
      (await getMessages())(
        msg`Could not check releases (${{ status: response.status }}). Try again.`,
      ),
    );
  }
  return response;
}

const RELEASE_INDEX_MAX_PAGES = 10;

export async function findEnvironmentUpdate(currentVersion: string, signal: AbortSignal) {
  const channel = cliReleaseChannelOf(currentVersion);
  let version: string | undefined;
  if (channel === "stable") {
    // Fork releases rank by base version, then number, across the whole list: /releases/latest
    // only names the newest one published, which a hotfix on an older base can outrank.
    const releases: Array<typeof Release.Type> = [];
    for (let page = 1; page <= RELEASE_INDEX_MAX_PAGES; page++) {
      const response = await fetchReleases(
        cliReleaseIndexPageUrl(page),
        "application/vnd.github+json",
        signal,
      );
      const listed = decodeReleases(await response.json());
      releases.push(...listed);
      if (listed.length < CLI_RELEASE_INDEX_PAGE_SIZE) break;
    }
    version = newestCliReleaseVersion(releases, channel);
  } else {
    // Public release pages avoid the anonymous API quota shared by devices on the same network.
    const response = await fetchReleases(
      `${CLI_RELEASES_PAGE_URL}.atom`,
      "application/atom+xml",
      signal,
    );
    const releases = Array.from(
      (await response.text()).matchAll(/<id>tag:github\.com,2008:Repository\/\d+\/([^<]+)<\/id>/g),
      ([, tag_name = ""]) => ({ tag_name }),
    );
    version = newestCliReleaseVersion(releases, channel);

    // The feed only includes ten releases, so later nightlies can displace a published preview.
    for (let page = 1; version === undefined; page++) {
      const response = await fetchReleases(
        cliReleaseIndexPageUrl(page),
        "application/vnd.github+json",
        signal,
      );
      const releases = decodeReleases(await response.json());
      version = newestCliReleaseVersion(releases, channel);
      if (releases.length < CLI_RELEASE_INDEX_PAGE_SIZE) break;
    }
  }

  if (version === undefined)
    throw new Error((await getMessages())(msg`No ${{ channel }} release was found.`));
  return compareCliReleaseVersions(version, currentVersion) > 0 ? version : null;
}
