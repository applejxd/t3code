# Bitwarden Secrets Manager (`bws`)

Read secrets on demand from Bitwarden Secrets Manager via the official `bws` CLI instead of storing raw credentials in T3 Code's local secret files.

## Set it up

1. In Bitwarden Secrets Manager, create a project for the secrets T3 Code needs and a machine account with read access **only** to that project. Create an access token for that machine account.
2. Install the [Bitwarden Secrets Manager CLI](https://bitwarden.com/help/secrets-manager-cli/) (`bws`) on the **T3 Code server machine** so `bws` is on `PATH`.
3. Set `BWS_ACCESS_TOKEN` in the server's environment (for a background service, add it to [`service.env`](./background-service.md#configure-the-service-environment) and run `t3 service restart`).
4. Open **Settings → Secrets → Add provider**, choose **Bitwarden Secrets**, enter a name, and optionally set:
   - **Server URL**: leave empty for Bitwarden Cloud (US), or enter an `https://` EU (`https://vault.bitwarden.eu`) or self-hosted URL (`http://` is restricted to localhost).
   - **Profile**: optional profile name from `~/.config/bws/config`.
   - **Project ID**: optional project UUID to scope batch `bws secret list` reads.

## Use secret references

Choose your Bitwarden Secrets provider in Settings credential fields (or in single-value in-thread secret request cards) and enter a reference using the secret's UUID:

```text
bws://00000000-0000-0000-0000-000000000000
```

## Notes

- **Agent scope and `Project ID`**: Agents inherit the server's environment (`BWS_ACCESS_TOKEN`) and can read any project granted to that machine account. `Project ID` only scopes batch `bws secret list` reads; fallback `bws secret get <uuid>` calls can still resolve any secret the machine account can access. Restrict the machine account itself to projects you are comfortable exposing to agents.
- **Desktop-hosted server**: The desktop app forwards a fixed environment allowlist to its bundled server, so `BWS_ACCESS_TOKEN` is not forwarded unless the server is run from your shell or configured via [`service.env`](./background-service.md#configure-the-service-environment).
- **Batching**: When multiple secrets are resolved together, T3 Code runs a single `bws secret list` call first to avoid session rate limits, falling back to `bws secret get <uuid>` for missing entries.
- T3 Code times out secret reads after 45 seconds.
