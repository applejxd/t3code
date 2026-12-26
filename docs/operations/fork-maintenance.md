# fork の保守（applejxd/t3code）

`applejxd/t3code` は `pingdotgg/t3code` の fork で、`stable` が本線です。upstream のリリースタグを
`stable` に取り込み続けるため、独自パッチの**意図**と取り込み手順をこのページに残します。fork 専用の
ページなので、upstream の merge で衝突しません。

## 独自パッチ

取り込みで衝突したら、まず意図で判断します。upstream が同じ意図の変更を入れていれば upstream を優先し、
fork の重複を消します。意図が反映されていなければ、新しい upstream のコードに同じ意図の修正をします。
コミットは `git show <ハッシュ>` で読めます。

### 1. Pi の `bg_run` ジョブを生かす（`d4b23ffc`）

- 意図: Pi は終了時に pi-background のジョブ（`bg_run`）を殺します。upstream のままだと、Pi アダプタが
  「保留中の作業なし」と答え、ターン終了の 30 分後にアイドル release がセッションごとジョブを止めます。
  RPC の出力から `bg_run` の開始と終了を追跡し、保留中の作業として報告します。スレッドには
  background_task として出し、自動 settle を止めます。
- 場所: `packages/provider-pi/src/server/adapter.ts`（`backgroundJobs`、`hasPendingBackgroundWork`、
  `hasPendingBackgroundWorkForThread`）。テストは `adapter.test.ts`、利用者向けの説明は
  `docs/user/providers-pi.md` の Background Jobs。
- 取り込み時: upstream は v0.1.11（#38582）で同じ `backgroundTasksEndWithProcess: true` を足しました。
  宣言は upstream の 1 つにまとめ、`hasPendingBackgroundWork` の `|| backgroundJobs.size > 0` は残します。
  v0.1.12 は、同じ 2 つの関数に pi-subagents の非同期 run（`piAsyncRuns`、`hasPendingBackgroundWorkForThread` の
  第 2 引数 `probe`）を足しました。fork の条件と upstream の条件を `||` で両方残します。upstream は、Pi の終了を
  「何も進行中でない idle 終了」と判定する `idle` に `piAsyncRuns.size === 0` を入れたので、`backgroundJobs.size === 0` も
  同じ式に足します（ジョブが走る間の終了は、停止ではなく失敗として扱います）。
  v0.1.14 では、この宣言が Pi の `bg_run` を無期限に pin する根拠になります（パッチ 2 の欠番を参照）。ジョブの終了通知を取りこぼすと、
  サーバを再起動するまで pin が残るので、`adapter.test.ts` の宣言のテストを消さないでください。

### 2. （欠番）Pi のアイドル pin を最大 7 日にする

- v0.1.14 で upstream に吸収され、fork の変更（`maxIdlePinMs` を session runtime が宣言できる拡張と、Pi の 7 日）を消しました。
  upstream（#49438）は、プロセスと一緒に終わる作業（`backgroundTasksEndWithProcess: true`）の pin に上限を課しません。
  Pi はこれを宣言するので、`bg_run` のジョブは無音で何日走っても release されません。
- 取り込み時: `ProviderSessionManager.ts` の `releaseIfStillIdle` が、保留中の作業を持つ Pi を `processBound` として
  上限なしで pin し続けることを確認します（`docs/user/providers-pi.md` の Background Jobs もこの挙動を書いています）。

### 3. fork のリリース workflow（`11782a7d`、`5decc2b3`）

- 意図: `release.yml` は pingdotgg/t3code 専用で、Blacksmith ランナー、Cloudflare、署名の資格情報が要ります。
  GitHub ホストのランナーだけで、CLI アーカイブ、Windows CLI zip、`SHA256SUMS`、署名なしの Windows x64
  インストーラを GitHub Release に出します。タグは `v<base>-fork.<n>` です。upstream は `-nightly.` と
  `-preview.` しか付けないので、タグが衝突しません。
- 場所: `.github/workflows/release-fork.yml`。Windows のビルドは `release-desktop.yml` を変更せずに呼びます。
  公開成功後は当 run の中間 Artifacts を即削除し、GitHub Free の 500 MB ストレージ枠超過を防ぎます（`ab14781e`）。
  普段は無効にしてあり、リリースのときだけ有効にします（[fork のリリース手順](#fork-のリリース手順)）。
- 取り込み時: `release-desktop.yml` やビルドスクリプトが変わったら、fork の workflow が渡す入力が合っているか
  確認します。

### 4. インストーラと自己更新が fork のリリースを選ぶ（`5decc2b3`、`35756f32`）

- 意図: `install.sh`・`install.ps1`、`t3 update`、モバイルの更新確認、SSH と固定 runtime のアーカイブ取得は、
  pingdotgg/t3code のリリースを固定で読み、バージョンを素の semver で比べます。それだと `x.y.z-fork.n` が
  `x.y.z` より下の prerelease に見えます。リリースリポジトリを applejxd/t3code にし、stable は「fork リリースの
  うち最新（base、次に n が最大）を優先し、無いときだけ素のリリース」を選びます。fork ビルドが同じ base の
  素のリリースへ横滑りしたり、下がったりしません。
- 場所: `packages/shared/src/cliRelease.ts`（`CLI_RELEASE_REPOSITORY`、`compareCliReleaseVersions`）、
  `scripts/install.sh`・`install.ps1`、`apps/server/src/cli/update.ts`、
  `apps/server/src/cloud/serviceProtocol.ts`、`apps/mobile/src/features/settings/environment-maintenance.ts`、
  `apps/mobile-nitro/src/features/settings/environmentUpdate.logic.ts`（版の比較だけ。リリースは `/releases/latest` で読みます）。
  テストは各ファイルの隣と `scripts/install.test.ts`。
- 取り込み時: upstream 側の関数の引数やリリース取得の変更に追随します。v0.1.11 では次の 3 件がありました。
  - `runUpdate` に必須の `databasePath` が増え、fork のテスト `update.test.ts` が型検査で落ちました。
  - `packages/ssh/src/tunnel.test.ts` は、`CLI_RELEASE_REPOSITORY` が fork を指すので fork の URL を期待します。
  - `environment-maintenance.ts` は衝突しました。upstream の文言の i18n 化と fork の
    `compareCliReleaseVersions` は意図が別なので、両方残しました。

  v0.1.14 では、upstream が多数のテストを消したため、衝突の多くは「upstream が消したテストを消し、fork 固有のテスト
  （fork の版の順位、`/releases` の全ページ読み、fork の版の archive 名）だけ残す」で解決しました。`packages/ssh/src/tunnel.test.ts` は、
  fork の URL を期待していたテスト自体を upstream が消したので、fork の変更も消えました。`cliRelease.ts` の
  `newestCliReleaseVersion` は upstream の `includeDrafts` 引数を取り入れ、`update.ts` は upstream の `--github-token` に
  fork の「全ページを読んで fork の版を順位づけ」を重ねました。`update.ts` のトークン権限エラーの案内文も
  `CLI_RELEASE_REPOSITORY`（`applejxd/t3code`）を使うようにしています。

### 5. インストーラは `gh` が使えるとき、リリース一覧を `gh` で取る（`54555e85`、`a7bff4b7`）

- 意図: 匿名の GitHub API は 60 回/時間で、すぐ制限に当たります。`gh` が入っていて、`GH_TOKEN` か
  `GITHUB_TOKEN` があるか `gh auth token --hostname github.com` がトークンを返すとき、`gh api` で一覧を取ります。
  `gh auth status` は別のアカウントの検証失敗でも 1 を返すので使いません。`gh api` が失敗したら匿名に戻します。
- 場所: `scripts/install.sh`・`install.ps1`、`scripts/install.test.ts`。

### 6. README の fork 告知（`910ea5d1`）

- 意図: README の先頭に、fork の説明と fork 用の install コマンドを置きます。それより下は upstream の
  README のままです。
- 取り込み時: 先頭の「Based on upstream」の版を、取り込んだタグに更新します。

### 7. インストーラの Pages 配信

- 意図: README の install コマンドが指す `https://applejxd.github.io/t3code/install.sh`・`install.ps1` を、
  手作業のコピーなしで `stable` と一致させます。`scripts/install.*` を `stable` に push すると、
  `.github/workflows/publish-installers.yml` が Pages に配信します。入口ページは `.github/pages/index.html` です。
- 設定（一度だけ。この順に行います。applejxd/t3code は 2026-11-21 に実施し、配信を確認済みです）:
  1. Settings → Pages → Build and deployment → Source を「GitHub Actions」にします。
  2. Settings → Environments → `github-pages` の Deployment branches and tags に `stable` を足します。初期状態では
     `gh-pages` だけが許可されていて、足さないと「Branch "stable" is not allowed to deploy to github-pages」で
     配信が失敗します。`gh api -X POST repos/applejxd/t3code/environments/github-pages/deployment-branch-policies -f name=stable -f type=branch`
     でも足せます。
  3. `stable` を push します（または Actions タブの Run workflow）。

  切り替えから最初の配信が終わるまで、サイトが 404 になりえます。配信後は、`gh-pages` ブランチと環境の
  `gh-pages` のルールは使われません。削除してもかまいませんが、削除の影響は公式 docs に記載が見つからず未確認です。
  削除したら `install.sh` を取得して確かめてください。消えていたら、workflow を再実行すれば再配信できます
  （公式 docs: 成功した workflow run が新しい deployment を作ります）。

- ブランチ経由にしない理由: 公式 docs に「GITHUB_TOKEN を使う workflow が push したコミットは、Pages の
  ビルドを起動しない」とあります
  （[Configuring a publishing source](https://docs.github.com/en/pages/getting-started-with-github-pages/configuring-a-publishing-source-for-your-github-pages-site)）。

`88731dc3` と `7f289e8e` は、Actions の workflow 索引を促すだけの空コミットです。

### 8. 起動失敗の回復画面の Releases リンクが、fork の版では fork を指す

- 意図: デスクトップが起動に失敗したときの回復画面の「Releases」と「再インストール」のリンクを、fork の版（`x.y.z-fork.n`）では
  fork のリリースへ向けます。upstream のままだと、fork の版のタグ `v<版>` が upstream に無く、404 になります。
  それ以外の版（upstream の素の版、nightly、preview）は、従来どおり upstream を指します。直前に起動した版は、ユーザーデータに
  配布元の区別なく記録されるので、upstream のビルドから乗り換えた直後でも、再インストール先が切れません。
- 場所: `apps/desktop/src/app/DesktopStartupRecovery.ts` の `releasesUrlFor`。fork のリリースページは、パッチ 4 の
  `packages/shared/src/cliRelease.ts`（`CLI_RELEASES_PAGE_URL`）を使い、リポジトリ名の書き場所を 1 つにします。
- 取り込み時: upstream が回復画面のリンクの書き方を変えたら、同じ意図で直します。
  `apps/web/src/components/desktopUpdate.logic.ts` の既定の `pingdotgg/t3code` は、変えていません。ビルド時に有効な
  `owner/repo`（`T3CODE_DESKTOP_UPDATE_REPOSITORY`、無ければ `GITHUB_REPOSITORY`）が設定されていれば、使われません。fork の
  CI では `GITHUB_REPOSITORY` が自動で `applejxd/t3code` になるので、fork を指すはずです（実際のビルドでは未確認）。

### 9. テレメトリは既定 OFF（opt-in）

- 意図: upstream は、製品利用イベント（`ingest.t3.codes` 経由）と relay トレースを既定で送ります。systemd の背景サービスは
  環境変数を読まないことがあるので、環境に頼らず、コードの既定を OFF にします。これを主たる防御とし、`T3CODE_TELEMETRY_ENABLED=false` は補助です。
  `T3CODE_TELEMETRY_ENABLED=true` は、保存値が `off` のとき `minimal` に上げます（dev サーバでの試験用）。managed policy の
  `limits.telemetry=false`、`DO_NOT_TRACK=1`、`T3CODE_TELEMETRY_ENABLED=false`、`T3CODE_TELEMETRY_TIER` は、upstream の
  `resolveTelemetryStatus` のとおり、opt-out が常に勝ちます。
- 効く範囲: このパッチを含む版を入れて、サービスを再起動してから効きます。入れる前の版（`0.1.10-fork.1` など）は既定 ON のままです。
- v0.1.18 の upstream は、送信の段階を `off` / `minimal` / `full` の tier にし（保存値 `telemetryTier`）、既定を `minimal` にしました。
  fork の変更は、`packages/contracts/src/settings.ts` の `DEFAULT_TELEMETRY_TIER` を `"off"` にする 1 か所です。保存値の既定
  （`SavedTelemetryTier`）と `resolveTelemetryStatus` の未設定時が、ここを読みます。保存値が読めないときは、upstream どおり `off` です。
- v0.1.17 までの fork の変更は、upstream が同じ意図を満たすので消しました。識別子（匿名 ID ファイルの作成を含む）は
  `Effect.cached(getTelemetryIdentity)` で、最初の送信（`record`、tier が `off` でない場合）まで読みません。`DO_NOT_TRACK` と CI の判定は
  `resolveTelemetryStatus` にあります。デスクトップのシェル確認待ちは `paused` にします。
- 場所: `packages/contracts/src/settings.ts`（`DEFAULT_TELEMETRY_TIER`）。テストは `AnalyticsService.test.ts`（ハーネスの既定は
  `telemetryTier: "minimal"` の保存値。fork の行は「保存値が無いと送らない」「`T3CODE_TELEMETRY_ENABLED=true` で送る」「`DO_NOT_TRACK` が勝つ」）と
  `otelEnvironment.test.ts`（`isRelayTracingEnabled` の既定 OFF）。
- 挙動の差: `publicConfig.ts` とデスクトップの `window.ts` は `isRelayTracingEnabled(env)` を保存値なしで呼ぶので、renderer の relay
  トレースは、環境が opt-in していなければ off になります。サーバー側の relay トレースも、設定 `resolveRelayClientTracingConfig()`（`publicConfig.ts`）が起動時に
  `isRelayTracingEnabled(env)` を保存値なしで呼ぶので、環境（`T3CODE_TELEMETRY_ENABLED=true` か `T3CODE_TELEMETRY_TIER`）が opt-in するまで無効です。
  保存値だけでは有効になりません（`followSavedTier` は、設定が有効のときに、保存値で止めるだけです。安全側です）。
- 止まらないもの（v0.1.17 までの確認。v0.1.18 では再確認していません）: ブラウザ版は環境変数も policy も読みません。ただし relay トレースの
  URL・dataset・token を持つビルドだけが送り、fork の CI はこれらを埋め込みません（`release-fork.yml` を読んで確認。実際の成果物は未確認）。
  mobile のクラッシュ報告、`Publish agent activity` は別の経路です。UI の表示と `docs/user/telemetry.md` は upstream のままで、
  「Minimal（既定）」と書いてあります（i18n 全言語に及ぶため直しません）。
- 取り込み時: upstream が既定 tier や `resolveTelemetryStatus`、保存値の既定を変えたら、同じ意図（既定 OFF）で当て直します。
  upstream が opt-in 化していたら、fork の変更を消します。既定の保存値を前提にする新しいテストは、`telemetryTier` を明示して直します。

### 10. 純粋な idle セッションの安全 recycle（`fcca41ae`）

- 意図: dotfiles 更新後などに T3 Code サーバを再起動せず、実行中・承認待ち・バックグラウンド実行中・復帰不可のセッションを
  一切止めずに、純粋に idle なエージェントセッションだけ会話履歴（`nativeThreadRef`）保持のまま閉じて、次回送信時に最新設定・
  スキル・権限ポリシーで自動再起動させる。ローカルおよびリンク済み環境へ一括実行できる MCP ツールと CLI を提供する。
- 場所: `apps/server/src/orchestration-v2/ProviderSessionManager.ts`（`recycleIdleSessions`）、
  `packages/contracts/src/orchestratorMcp.ts`（`OrchestratorMcpEnvironmentRecycleIdleSessions{Input,Result}`）、
  `apps/server/src/mcp/toolkits/environment/{tools,handlers}.ts`（`t3_environment_recycle_idle_sessions`）、
  `apps/server/src/mcp/McpHttpServer.ts`（`layerEnvironmentToolkit` export）、
  `packages/shared/src/t3McpToolPresentation.ts`、`apps/server/src/cli/environment.ts`（`t3 environment recycle-idle`）、
  `apps/server/src/provider/agentContextBudget.json`。テストは各ファイルの隣と `PeerForwarding.test.ts`。
- 取り込み時: `ProviderSessionManager` の `unloadIdleThread` や `releaseIfStillIdle` の安全条件が変わったら、
  `recycleIdleSessions` も同じ流儀へ追従する（v0.1.16 で linked environments は設定フラグから常時有効／managed policy 管理に変わり、
  `releaseForLinkedEnvironments` は廃止された）。`agentContextBudget.json` の `mcpToolListJsonBytes` は上流の基準値に新ツール分（+400 bytes）を足す。
  v0.1.16 では上流の 64165 に 400 を足した 64565 で `AgentContextBudget.test.ts` の実測と一致する。
  v0.1.18 の `releaseIfStillIdle` は、準備中・準備済みの compaction と、親が結果を受け取っていない子（`awaiting_delivery`）も保持し、閉じる前に
  配信済みの子をアーカイブします。`recycleIdleSessions` は同じ条件を `holdsReleaseSensitiveState` と `archiveDeliveredChildren` で追従します
  （`ProviderSessionManager.test.ts` の「keeps a session that holds a prepared compaction」）。

### 11. Pi の project trust をチャット内から選択・保存・自動再起動できるようにする

- 意図: Pi の `--mode rpc` は起動時の trust プロンプトを出せず `/trust` も TUI 専用のため、未信頼フォルダ（特に毎回別ディレクトリになる
  worktree）ではターミナルで別途 `pi` を開いて `/trust` してから新規スレッドを作り直す必要があった。未信頼フォルダの初回ユーザー入力時に
  T3 Code の既存 `user_input_request` カード（`ctx.ui.select`）で信頼範囲（このフォルダ / 親フォルダ / セッション限定 / 信頼しない / 今回のみスキップ）を
  選べるようにし、信頼状態が変わる選択時は `PiAdapterV2` が同一スレッドのまま Pi プロセスを透過的に再起動して初回プロンプトを再送・続行する。
  チャットから `/trust` を実行すれば、いつでも状態確認・変更・保存決定のクリア（再起動含む）を行える。
- 場所: `packages/provider-pi/src/server/mcpExtension.ts`（`input` フックでの初回プロンプト・`ProjectTrustStore` 読み書き・`/trust` コマンド・`t3-project-trust-restart` シグナル。v0.1.18 で upstream が拡張本体をこのファイルに分けた）と `mcpExtensionSource.ts`（`TRUST_*` の設定定数）、
  `packages/provider-pi/src/server/mcpInjection.ts`（`trustOverride` と `T3_PI_TRUST_OVERRIDE` 環境変数）、
  `packages/provider-pi/src/server/adapter.ts`（`restartSessionForTrust` による透過再起動・interrupt/steer 競合制御）、
  `packages/provider-pi/src/server/commands.ts`（`/trust` 組み込みコマンド広告）、
  `docs/user/providers-pi.md`（トラブルシューティング更新）。テストは各ファイルの隣。
- 取り込み時: upstream が Pi の project trust UI や RPC reload 対応を入れたら upstream を優先し、重複する fork 変更を削る。
  `mcpExtensionSource.ts` の `input` フックや `adapter.ts` の `extension_ui_request` / `prompt` 応答処理が変わった場合は、
  `t3-project-trust-restart` の消費と `restartSessionForTrust` の接続入れ替え・`restartingForTrust` ガード・セッション単位の状態リセット
  （`compactionPoint` / `preparedMayBeInstalled` / `compactionPointReporting` / `piAsyncRuns` / `backgroundJobs` 等と `syncBackgroundCompaction(false)`）を維持する。
  `mcpExtensionSource.test.ts` の `loadHooks` は、v0.1.14 で upstream が 3 番目の引数 `toolPolicy` を足したので、fork の `options`（`trustStore` など）を 4 番目にしました。

### 12. 環境変数プロキシ自動適用・システム CA 自動統合・`t3 update` エラー詳細表示

- 意図: Node.js 組み込み `fetch`（undici）は既定で `HTTP_PROXY` / `HTTPS_PROXY` と OS のシステム証明書ストアを無視するため、
  社内プロキシ環境（特に Windows GUI 版の内蔵サーバーや `t3 update`）では `NODE_USE_ENV_PROXY=1` や `NODE_EXTRA_CA_CERTS` を
  手動指定しないと疎通できず、失敗時も `"Could not list t3 releases."` とだけ出て原因が分からなかった。`runCli` 起動時に
  プロキシ環境変数（`NODE_USE_ENV_PROXY=0` でオプトアウト可、`127.0.0.1`/`localhost`/`::1` は既定バイパス）とシステム CA
  （`--use-system-ca` / `--use-openssl-ca` / `--use-bundled-ca` や非列挙ストアは尊重）を自動適用し、`t3 update` と自己更新の
  失敗時に URL・トークンを漏らさず HTTP ステータス・プロキシ 407・最深の TLS/ソケットエラーコードを表示する。
- 場所: `apps/server/src/outboundHttp.ts`（`configureOutboundFetchDispatcher`、`outboundHttpErrorDetail`。システム CA は upstream の `trustSystemCertificates`）、
  `apps/server/src/binCli.ts`、`apps/server/src/cli/update.ts`、`apps/server/src/cloud/pinnedRuntime.ts`（`errorDetail`）、
  `apps/server/src/cloud/selfUpdate.ts`。テストは各ファイルの隣。
- 取り込み時: upstream が `outboundHttp.ts` の dispatcher 初期化や `cli/update.ts` / `pinnedRuntime.ts` のエラー表示を改善したら、
  同じ意図（`NODE_USE_ENV_PROXY=1` 不要化・loopback バイパス・システム CA 統合・URL 非漏洩のエラー詳細）が満たされているか確認し、
  重複分は削る。v0.1.14 は `update.ts` に `--github-token` と HTTP 401/403 の専用メッセージ、`pinnedRuntime.ts` に
  `HttpObservability.redactingEveryUrlParam` を足しました。fork の `outboundHttpErrorDetail`（URL を含まない詳細）は残し、
  上流の 401/403 の分岐は上流どおり先に判定します。
  v0.1.18 は、システム CA を `trustSystemCertificates` に、HTTP/1.1 の固定を `keepOutboundFetchOnHttp1` にしました。システム CA の統合（fork の
  `installSystemCaCertificates`）は upstream に吸収されたので消し、`binCli.ts` は `configureOutboundFetchDispatcher()`（プロキシ環境変数の自動適用と、
  `keepOutboundFetchOnHttp1` と同じ HTTP/1.1 の固定を含む）と `trustSystemCertificates()` を呼びます。

### 13. Files パネルのダウンロード・アップロード・削除（`5ab39106`、`145d87c2`）

- 意図: リモート環境のワークスペースを、ブラウザやデスクトップから操作できるようにします。ファイルと、フォルダの ZIP をダウンロードし、
  ドラッグ＆ドロップかピッカーでアップロードし、ファイルとフォルダを削除します（署名付き URL の `/api/assets` と `/api/workspace-files/upload`、
  `projects.deleteEntry`。削除とアップロードは `filesystem:write`）。
- 場所: `apps/server/src/assets/`、`apps/server/src/workspace/`、`apps/web/src/components/files/{FileBrowserPanel,FilePreviewPanel,downloadWorkspaceFile,workspaceUploadTransfer}`、
  `apps/desktop/src/ipc/methods/fileDownload.ts`、`packages/contracts/src/clientRpcPermissions.ts`。翻訳は `apps/web/src/i18n/translations`（日本語を翻訳済み）。
- 取り込み時: upstream は v0.1.14 でファイルだけのダウンロード（`useFileDownload`）と、Markdown の「Open preview」を足しました。
  Files パネルは fork のダウンロード（フォルダの ZIP を含む）を残し、upstream の「Open preview」と `data-panel-find-responder` を取り込んで
  両立させました。`FilePreviewPanel` のヘッダーのダウンロードはフォルダの ZIP だけにし、ファイルは upstream の「Save file」に任せます
  （両方出すと同じ操作が 2 つ並びます）。ほかの画面（チャットのファイルリンクなど）の `useFileDownload` は upstream のままです。
  v0.1.18 は `useFileCopy` と `dismissChatOverlaysIn` を足しました。メニューの「Download as ZIP」はフォルダだけにし、ファイルのダウンロードは
  upstream の項目に任せます。契約（`WORKSPACE_FILE_UPLOAD_*`）は `@t3tools/contracts/project` から import します（v0.1.18 は barrel import を廃止）。
  v0.1.18 の添付アップロード（`http.ts`）は、直接接続でない経路では 50 MB を超えるファイルに 413 を返し、大きいファイルを Node の要求期限から外します
  （`allowLongUpload`）。`/api/workspace-files/upload` も同じ扱いに揃え、`writeUploadedStream` の検証から rename までを `writeLocks`（保存と同じ鍵）で囲みます。
  このため中継・トンネル経由では 50〜250 MB（`WORKSPACE_FILE_UPLOAD_MAX_BYTES`）のアップロードが 413 になります。既知の差: 添付側の
  `reserveLargeUploadSpace`（ディスク容量の予約）はワークスペース側に無い。
  v0.1.14 は i18n を GT v12 に移し、`gt("…")` の呼び出し形式をタグ付きテンプレート `` gt`…` `` に変えました。fork が足した文言は
  この形式に書き直します。翻訳カタログは、衝突したら upstream の版を土台にして `vp run i18n:generate`（`apps/web`）で足りないキーを足し、
  fork の追加分だけ前の日本語を戻します（キーは英文のハッシュなので、英文が同じなら移せます）。その後 `vp fmt` で整形します。

### 14. Pi の起動失敗を、秘密を含まない形で診断する（`dfeb2fb8`）

- 意図: Pi が起動直後に終了したとき、stderr の先頭 4 KiB だけを、最初の RPC レコードが来るまで保持し、ANSI と制御文字を除いて、
  許可した失敗パターン（例: `mise` が未信頼の設定を拒んだ）にだけ当てはめます。生の stderr は利用者に見せず、`PiStartupExitError` の
  固定の文言を出します。
- 場所: `packages/provider-pi/src/server/{rpc,adapter,driver,status,textGeneration}.ts`、`packages/provider-core/src/server/failure.ts`。
  テストは `rpc.test.ts` と `failure.test.ts`。
- 取り込み時: upstream が Pi の起動失敗の表示を足したら、同じ意図（生の stderr を出さない、固定の文言）を満たすか確認します。

### 15. Bitwarden Secrets Manager（`bws` CLI）をシークレットプロバイダとして追加し、`secret_providers` を既定有効にする

- 意図: upstream のシークレットプロバイダは 1Password（`op` CLI）専用かつ `T3CODE_FEATURE_FLAGS=secret_providers` で
  既定オフのため、Bitwarden 利用者が API キー等を平文 `.bin` に置かずに運用できなかった。Bitwarden Secrets Manager
  公式 CLI（`bws`、`BWS_ACCESS_TOKEN` で非対話取得、マシンアカウント＋プロジェクト単位で権限分離可能）を
  `bitwarden_secrets` プロバイダ（参照形式 `bws://<secret-uuid>`、`serverUrl` は `https://` または localhost の `http://` のみ許可、追加ダイアログの既定種別も `bitwarden_secrets`）として追加し、`secret_providers` の既定を `true`
  （`secret_providers=0` で無効化可）にする。lockfile 衝突を避けるため新規ワークスペースは作らず既存パッケージへ配置する。
- 場所:
  - 共有定義・登録: `packages/secret-provider-core/src/shared/bitwardenSecrets.ts`、`packages/secret-provider-definitions/src/{registry,bitwarden}.ts`
  - サーバドライバ: `apps/server/src/secrets/{bitwardenSecretsDriver,secretProviderDefinitions}.ts`
  - 既定有効化: `packages/shared/src/FeatureFlags.ts`（`secretProviders` の既定を `true`）
  - UI・client-runtime: `packages/client-runtime/src/secretRequest.ts`、`apps/web/src/components/Icons.tsx`、`apps/web/src/components/settings/{SecretProviderDialog,SecretProviderDialog.logic,SecretsSettings,SecretSourceInput,settingsSearch}.ts(x)`、翻訳カタログ `apps/{web,mobile}/src/i18n/translations/`
  - 利用手順: `docs/user/secrets-bitwarden.md`
  - テスト: `bitwardenSecrets.test.ts`、`bitwardenSecretsDriver.test.ts`、`FeatureFlags.test.ts`、`secretRequest.test.ts`、`SecretProviderDialog.logic.test.ts`、`SecretSourceInput.browser.test.tsx`
- v0.1.18 の取り込み: 保存済み参照の provider が消えた fallback は kind を持たないため、`SecretRequestSource.kind` は optional にした
  （`packages/client-runtime/src/secretRequest.ts`）。upstream の 1Password 用キーは `i18n:generate` で再生成して消えた。
- 取り込み時: upstream が Bitwarden（`bws`）対応または `secret_providers` の既定有効化を入れたら upstream を優先し、
  重複分を削る。`SecretProviderDialog` / `SecretsSettings` / `SecretSourceInput` が複数プロバイダ対応に変わったら、
  upstream の UI 抽象化へ `bitwarden_secrets` を合わせる。翻訳カタログの衝突時はパッチ 13 と同じ手順（upstream を土台に
  `vp run i18n:generate` して追加分の日本語を戻し `vp fmt`）で解消する。

### 16. Pi のスレッド起動時の余計なサブプロセス起動と拡張二重ロードを抑える（`e760f22b`）

- 意図: Windows（特にファイル監視フックが動く環境）で Pi スレッドや新規 worktree を立ち上げる際、
  (1) `makePiTextGeneration` が `thinking` 指定のたびに `pi --version` を毎回別プロセス起動し、
  (2) `discoverPiCommandsForCwd` が本番セッションとは別にフル装備（全ユーザー拡張・`~/.pi/agent/npm/node_modules` 読込）の
  `pi --mode rpc --no-session --offline` を起動していたため、大量のファイルオープンが二重発生して重くなっていた。
  テキスト生成では `snapshot.getSnapshot` の既知 `version` を再利用し（`null` のみ `runPiVersionCommand` へフォールバック、`compatibility` チェックは毎回維持）、
  ワークスペースのコマンド探索では `machineSnapshot.status === "ready"`・明示 `-e`/`--extension` なし・対象 `cwd` 直下に
  `.pi/extensions` も `.pi/settings.json` も無い場合に限り `--no-extensions --no-tools` で軽量起動し、ユーザー拡張コマンド・スキルを
  `machineSnapshot` からマージして補完する。
- 場所: `packages/provider-pi/src/server/textGeneration.ts`（`getKnownVersion` オプショナル引数）、
  `packages/provider-pi/src/server/status.ts`（`discoverPiCommandsForCwd` の `options.disableExtensions`）、
  `packages/provider-pi/src/server/driver.ts`（`snapshot` 先行生成・`canSkipWorkspaceExtensions`・`mergeMachineCommands`）。
  テストは `textGeneration.test.ts` と `driver.test.ts`。
- 取り込み時: upstream が Pi のバージョンキャッシュまたはワークスペースコマンド探索の軽量化・共有を入れたら upstream を優先し、
  重複分を削る。Pi 本体がプロジェクト拡張を `.pi/extensions`・`.pi/settings.json` 以外からも読む仕様に変わったら、
  `canSkipWorkspaceExtensions` の判定条件を追従させる。

### 17. （欠番）組み込みシェルへの CRLF ペーストで空行が入る不具合を修正

- upstream が同じ修正を持ち、fork の実装差分は無くなっていました。v0.1.18 の取り込みで、重複して残っていた fork のテストを消しました。upstream は
  `packages/terminal-ghostty/src/core.ts` の `encodePaste` で `\r\n` を `\n` にしてから WASM へ渡し、同じ内容のテストを
  `apps/web/src/terminal/ghostty/core.test.ts` に持ちます。
- 取り込み時: 上のテストが残っていることを確認します。

### 18. Windows 子プロセス shim 回避・ツリー kill とパイプ回収・非 Git フォルダ走査の `git` spawn 抑止

- 意図: Windows（特にファイル監視フックが常駐する環境）で発生していた 3 系統の子プロセスボトルネックとハングを防ぐ。
  1. Pi の既定バイナリ（`binaryPath` 未指定または `"pi"`）解決で、`PATH` が `.cmd`/`.bat` shim（`mise\shims\pi.cmd` によるピン留めを含む）
     または未解決かつ `%LOCALAPPDATA%\Programs\pi\current\pi.exe` が実在するときはネイティブ `pi.exe` を優先し、メンテナンス判定にも同じ
     実体パスを渡す。また `ProcessRunner`・Pi・`bws` では純粋なネイティブ `.exe` 用 npm cmd-shim も `bypassNpmShim: true` で直接起動する
     （一般コマンドの `mise\shims\*.cmd` 無条件バイパスはプロジェクトローカル `mise.toml` や `[env]`・`mise trust` を壊すため行わず、
     `PATHEXT` の既存 `.exe` 優先を維持する）。
  2. Windows で `cmd.exe` 等の親ラッパーだけ先に終了し孤児化した子孫が stdio パイプを握り続けた際、タイムアウトまで・タイムアウト後も
     長時間ブロックしていた問題を修正する。Windows の `taskkill /PID <pid> /T /F` は生存中のルート PID からしか辿れず終了済み PID への
     実行は PID 再利用誤殺リスクがあるため `hasExited` ガードを維持しつつ成功時冪等・上限時間付き（`killWindowsProcessTree`）にし、
     親終了後は孤児への `taskkill` は行わず無通信パイプ待機のみ打ち切る（Windows 限定・I/O poll 2 ターン確認付きの
     `makePostExitStreamDrain` と `rpc.ts`）。あわせてスコープ終了上限（`runScopedWithBoundedClose`）、`SpawnWorker` の親終了後パイプ
     `destroy` 転送と、Windows の親終了後の reaper（`launchReaper`。upstream の `killTree` を置き換えた）、`CodexProvider` の POSIX 専用 `pgrep -g` スキップを入れる。
  3. `.t3/scratch/...` 等の非 Git ディレクトリに対する毎回の `git` spawn 連鎖を防ぐため、`cwd` から親方向への `.git`（ディレクトリ・
     ファイル・symlink）と bare/gitdir `HEAD`、および明示 `GIT_DIR` 等の環境変数を保守的に FS 先行判定する `hasGitRepositoryCandidate` を
     `GitVcsDriver` / `GitVcsDriverCore` / `GitWorkflowService.headPath` に入れ、`VcsStatusBroadcaster.awaitInitializedHead` の初回
     空振り呼び出しも止める（T3 は `unsetInheritedRepositoryEnv` でサーバー継承の `GIT_DIR` 等を常に除去するためそれと整合する）。
- 場所:
  - プロセスツリー回収・パイプ上限: `packages/provider-core/src/server/{processGroup,collectStreamText,snapshotProbe,maintenanceResolver}.ts`、
    `apps/server/src/processRunner.ts`、`apps/server/src/process/SpawnWorker.ts`
  - Pi バイナリ解決・RPC 回収・shim 回避: `packages/provider-pi/src/server/{rpc,status,driver}.ts`、`apps/server/src/secrets/bitwardenSecretsDriver.ts`、
    `apps/server/src/provider/CodexProvider.ts`
  - 非 Git FS 先行判定: `apps/server/src/vcs/{GitVcsDriverCore,GitVcsDriver,VcsStatusBroadcaster}.ts`、`apps/server/src/git/GitWorkflowService.ts`
  - テスト: `rpc.test.ts`、`snapshotProbe.test.ts`、`processRunner.test.ts`、`SpawnWorker.test.ts`、`GitVcsDriver.test.ts`、`VcsDriverRegistry.test.ts`
- 取り込み時: upstream が `@effect/platform-node-shared` の Windows stdio ドレイン上限、Pi ネイティブ `.exe` 探索、
  または `GitVcsDriver` の非リポジトリ FS 先行判定を入れたら upstream を優先し、重複分を削る。
  v0.1.18 は Effect を 4.2.2 に上げ、`patches/@effect__platform-node-shared@4.2.2.patch` に移しました（fork の変更は `taskkill` とパイプ回収、
  `layerWithSpawn`、`"lost"`、`proxyProcess*`）。4.2.2 は、scope を閉じるとき `isReferenced` の子の stdio を破棄するので、fork の「`releaseProcess` の後に
  `killSpawn` の stdout/stderr を破棄する」hunk は消しました。`SpawnWorker.ts` の Worker 本体は upstream の `spawn.raw.cjs` に移ったので、
  FD 1/2 の `destroy` を読み捨てにする fork の変更は、そのファイルの `case "destroy":` にあります。`StdioMcp.ts` は piped な Worker の子を
  `"killsTree" in child` で判別するので、`WorkerChild.killsTree`（`spawnPiped` が `true` にする）を残します。
  `t3 project` の CLI が Windows で `SpawnWorker.layer` を使う変更（`layerProjectCliSpawner`）は、upstream が移した `cli/projectOffline.ts` にあります。

### 19. Forgejo / Gitea の Actions チェックログ取得と再実行（PR #1、`a5f87efad` / `ffb2e866c`）

- 意図: Forgejo / Gitea ホストの PR に対しても `ci_logs`（`getCheckLogs`）と `ci_rerun`（`rerunChecks`）を使えるようにする。
- 場所:
  - `packages/source-control-forgejo/src/server/ForgejoPullRequestProvider.ts`（`getCheckLogs` / `rerunChecks`、`GET .../actions/runs/{run}/jobs` での照合、`byRun` + `rerun-failed-jobs`、16 MiB 切り捨て、Actions 専用 404 文言）
  - `packages/source-control-forgejo/src/server/ForgejoCli.ts`（任意の `maxOutputBytes` / `allowTruncated` / `timeoutMs`、非 2xx エラー本文の 2,000 文字制限）
  - テスト: `ForgejoPullRequestProvider.test.ts`、`ForgejoSourceControlProvider.test.ts`
- 取り込み時: upstream が `ForgejoPullRequestProvider` に `getCheckLogs` / `rerunChecks` を実装したら upstream を優先して統合判断する。

### 20. Windows でのサブプロセス嵐・PowerShell / netstat 定期起動の Win32 API 化と並列抑制

- 意図: 企業エンドポイントのファイルフック（`ISMCCFHook64.exe` 等）が入る Windows PC で、Pi スレッド起動時や常駐ポーリング中に
  `git.exe` / `netstat.exe` / `powershell.exe` / `tasklist.exe` が並列多重起動・中断・ブロックして UI が固まるのを防ぐ。
  1. **インプロセス Win32 API 化**: v0.1.17 からネイティブ呼び出しは upstream の `ffi-rs` / `koffi` 実装に統一した。
     - `windowsTcpListeners.query`: `iphlpapi.dll` `GetExtendedTcpTable`（IPv4/IPv6）でリスナーを取得し、`netstat.exe` spawn を廃止
       （フォールバック時も single-flight・直列化・短 TTL キャッシュを適用）。
     - `terminal.windowsProcessTableSnapshot`: `kernel32.dll` `CreateToolhelp32Snapshot` / `Process32FirstW` / `Process32NextW` で
       プロセステーブルを取得し、20 秒級タイムアウトを起こす `powershell.exe (Get-CimInstance Win32_Process)` 定期起動を排除
       （Windows フォールバック時も defect 耐性つき single-flight を適用）。
     - `refreshWindowsPath` / `fixPath`（`loadProfile: false`）: 共有の `WindowsPathRegistry` でレジストリ分を直接読む。起動時の PATH と
       レジストリ分を区別し、更新でレジストリから消えたディレクトリだけを除去する。
     - `PortScanner.withWindowsProcessNames`・`HostResources.discoverSubprocessMounts`: それぞれ `QueryFullProcessImageNameW`
       （保護プロセスも `null` として TTL キャッシュ）と `GetLogicalDrives` / `GetDriveTypeW` / `GetVolumeInformationW` で `tasklist.exe`・`powershell.exe` spawn を回避。
  2. **Git 解決の single-flight 保護と Windows 並列数抑制**:
     - `RepositoryIdentityResolver`: `hasGitRepositoryCandidate` による非 Git フォルダ先行スキップ、`refresh: true` 時の in-flight 合流キャッシュ
       （`Duration.zero` で完了後は残留させない）、タイムアウト結果のネガティブキャッシュ抑止、Windows 限定の `Effect.uninterruptible` 保護・10 秒タイムアウト・git 同時実行数上限（4）・`remote`/`config` 直列化を追加。
     - `GitVcsDriverCore`・`VcsProcess`: Windows 限定で foreground git 同時実行数を `8 → 4`、`statusFetchProcesses` を `4 → 2` に抑え、
       共有キャッシュ lookup を `Effect.uninterruptible` で保護（POSIX の挙動は無変更）。
- 場所:
  - Win32 helper: `apps/server/src/process/{windowsTcpListeners,windowsProcessTable,windowsProcessNames}.ts`、
    `apps/server/src/resourceTelemetry/windowsFixedDrives.ts`、`packages/shared/src/shell.ts`（`WindowsPathRegistry`）
  - 呼び出し側: `apps/server/src/os-jank.ts`、`apps/server/src/preview/PortScanner.ts`、`apps/server/src/terminal/Manager.ts`、
    `apps/server/src/resourceTelemetry/HostResources.ts`、`apps/server/src/project/RepositoryIdentityResolver.ts`、
    `apps/server/src/vcs/{GitVcsDriverCore,VcsProcess}.ts`
  - テスト: `windowsTcpListeners.test.ts`、`os-jank.test.ts`、`RepositoryIdentityResolver.test.ts`、`Manager.test.ts`
- 取り込み時: upstream が各箇所をネイティブ API（または `t3-resource-monitor` 等）へ置き換えたら upstream を優先し、重複分を整理する。
  `windowsProcessEnvironment.ts` も v0.1.17 から upstream のネイティブ実装を使用する。
  v0.1.18 では upstream がネイティブ読み取りを `windowsProcessTableSnapshot` の先頭に置いていたが、fork は `Manager.ts` の
  `fallbackProcessTableSnapshot` へ移し、ネイティブが `null` のときだけ PowerShell を single-flight で呼ぶ。
  `windowsTcpListeners.query` の netstat 結果は 1.5 秒キャッシュするが、`PortScanner.hasAgentServerForThreads` のようにセッションを閉じる・保つ判断は
  `{ fresh: true }` でキャッシュを使わず読み直す（upstream の「PID の再利用で pin しない」テストが、時計を進めずに listener を入れ替えるため）。
  upstream が download や transport 失敗に待ちつきの再試行（`DOWNLOAD_RETRY`）を入れたため、fork の `pinnedRuntime`・`selfUpdate` の TLS エラー試験は
  最初の要求の後で `TestClock.adjust` する。

### 21. Windows の起動時プローブ・子プロセス入場・Git 検出の負荷を抑える

- 意図: Windows で監視ソフトがプロセス生成を遅らせても、バックグラウンドの検出や終了処理を無制限に積まない。
- 場所:
  - Desktop 起動・WSL: `apps/desktop/src/shell/DesktopShellEnvironment.ts`、`apps/desktop/src/wsl/DesktopWslEnvironment.ts`、
    `apps/desktop/src/backend/DesktopBackend{Configuration,Manager}.ts`。既定では Windows の profile を読まず、バックエンドが
    `os-jank.ts` から共有のネイティブ PATH 読み取りでレジストリ分を補う。FFI が使えないか読み取りに失敗した場合は、期限付きの
    PowerShell `-NoProfile` にフォールバックする。旧 profile 読み込みは `T3CODE_LOAD_POWERSHELL_PROFILE=1` で明示する。
    既定経路はサーバーをシェル探索待ちにしない。
  - 入場制御: `apps/server/src/process/{SpawnWorker,WindowsSpawnAdmission}.ts`。全 Worker プールで単一の `windowsSpawnLock` を共有する。
    ACK 期限切れでは Worker の終了を要求し、その Worker がロックを保持しなくなってから起動チケットを返す。Windows で破棄を
    要求された出力のうち FD 1/2 だけはネイティブ EOF まで読み捨て、ローカルの破棄を停止確認に使わない。`taskkill` 自体の停止は
    再入場させず元のハンドルで行う。停止未確認の子は short/reaper 専用枠を占有せず総数にのみ算入する。PID 消失で `reclaim-slot` が
    総数の枠を返しても、変更系 Git の checkout 隔離フェンスは停止確認まで残す。
  - Git と検索: `apps/server/src/vcs/{WindowsGitCheckout,VcsDriverRegistry,VcsStatusBroadcaster}.ts`、`apps/server/src/git/GitWorkflowService.ts`、
    `packages/shared/src/gitRepositoryCandidate.ts`、`apps/server/src/workspace/WorkspaceSearchIndex.ts`。`WindowsGitCheckout` は `.git` の
    gitfile もたどり、変更系 Git の隔離キーを正規化した Git ディレクトリで揃える。表示用のレイアウトはキャッシュ可、信頼判定は Git の
    実行結果を再確認する。`VcsStatusBroadcaster` は HEAD を Git で解決し、作業ディレクトリや途中の `.git`（初期化途中を含む）を監視する。
    レイアウトの単調増加世代で古い結果の反映を防ぎ、`index.lock` の解放時も必要に応じて再試行する。
  - 検出: `apps/server/src/sourceControl/` と Web／モバイルの discovery 購読、`apps/server/src/environment/TailscaleDiagnostics.ts`。
    `apps/server/src/provider/ProviderRegistry.ts` はモデルカタログ更新時に CLI 版キャッシュを失効させ、Windows ではプロバイダーを直列で再プローブする。
- 取り込み時: 単一の spawn ロックと起動チケット、ACK と終了の区別、総数の枠を返した後も残る checkout 隔離を一緒に検証する。
  v0.1.18 から Worker 本体は upstream の `process/spawn.raw.cjs`（`SpawnWorker.ts` は `rawAsset` で読む）で、fork の `destroy` 転送は
  その `case "destroy":` にある。`SpawnWorker.ts` の `WorkerChild.killsTree`（piped Worker の子は `true`）は `mcp/StdioMcp.ts` が
  `"killsTree" in child` で判別するので外さない。
  実 Worker 回帰テストと有限入場モデルは Win32 実機での停止確認に代わらない。診断用 Tailscale キャッシュを
  `policy/managedLimits.ts` の Serve 検査（fail-closed）へ流用しない。
- 既知の残件（第 2 弾候補）: `process/externalLauncher.ts`（手動のファイル操作）、`peer/PeerNameLookup.ts`（peer DNS）、
  `provider/DocumentText.ts`（添付の文書抽出）は起動時・定常時の spawn 集中経路ではないため、直接起動のまま。
- 取り込み時（`VcsStatusBroadcaster`）: v0.1.18 で、checkout 後の更新が 3 段（枝・ローカル状態・リモート）に分かれた。`index.lock` の解放再試行
  （`retryAfterIndexUnlock`）は、index.lock で失敗するローカル状態の読み取り（中段の `publishCheckedOutStatus`）に掛ける。最終段（リモートの照合）に
  掛けると、解放イベントが更新を起こさずテスト（`reconciles index.lock removal`）が止まる。
- 取り込み時（テスト）: fork の `CheckpointStore.isGitRepository` は信頼を再検証する `detectVerified` を使うため、upstream の `CheckpointCaptureService.test.ts` の Git コマンド列 assertion に `rev-parse` が増える（`forkProbes`）。upstream がそのコマンド列を変えたら、この分だけ足して合わせる。
- 既知の限界: ネイティブ呼び出しが永久に戻らず Worker も停止できない場合は安全側で起動チケットを保持し続ける。有限モデルはこの場合の進行を保証しない。

### 22. MCP OAuth の自動更新と No project 移動の安全策

- `apps/server/src/mcp/McpClientOAuth.ts`: 待機していた更新は送信直前に現行の MCP 設定で OAuth の信頼先とクライアントを照合し、無効化・削除・変更で旧資格情報を送らない。
- `apps/server/src/peer/handoff/HandoffScratch.ts`: 検査と tar の読み取りの間に元ファイルを差し替えられるため、No project の送信元でのパックだけを拒否する。通常の Git 移動と受信は変えない。
- v0.1.18 の取り込み: `settings.mcpGatewayEnabled` が upstream で廃止されたため、`McpClientOAuth.test.ts` の「設定保存と競合する更新」は
  `mcpServers` を全削除して更新を無効にする形に置き換えた。更新の可否は `gatewayCandidate` / `gatewayStillAllows` で判断する。
- 取り込み時: upstream が各対策を実装したら upstream を優先する。scratch はリンクを追わず検査済みのファイル記述子から内容を取得するようになったら、ゲートを削除して公式実装に戻す。

### 23. 承認を尋ねられないクライアントでは、push フックを無効にして push せず失敗させる（`git log -S PUSH_HOOKS_UNASKABLE` で探せる）

- 意図: Full access 未満の `pull_request_create` は、リポジトリの push フックを実行する前に人へ承認を尋ねる。upstream は、MCP の elicitation を宣言しないクライアント（Pi は `capabilities: {}` で初期化する）では尋ねられず、`core.hooksPath=/dev/null` でフックを無効にして push し、結果の note で知らせていた。dotfiles 側の全 repo 共通 `pre-push` を「保有しない repo への push を止めるガード」にしているので、Full access 未満の Pi のスレッドだけガードが素通りになる。尋ねられないときは fail closed にする: push も PR 作成もせず、`push-hooks-unconfirmed`（契約は増やさない）の `PullRequestForgeError` で、端末から push するよう伝える。
- 場所: `apps/server/src/mcp/toolkits/pullRequests/handlers.ts` の `pull_request_create`、`createOnceApproved` の `answer === "unavailable"` の分岐 1 つ（新しい文面 `PUSH_HOOKS_UNASKABLE` を足し、使われなくなった `hooksSkipped` と `PUSH_HOOKS_SKIPPED` を消した）。試験は `handlers.test.ts` の「pushes nothing for a client that did not declare elicitation」、利用者向けの説明は `docs/user/permission-modes.md` の Git push hooks below Full access と `docs/internals/04_environment-auth.md`。Full access の経路（`create()`）、フックの無い repo、elicitation を宣言するクライアントの `accepted` / `declined` / `asked` は変えていない。`GitManager` の `pushHooks: "off"` は、`handlers.ts` からは使わなくなったが、`GitManager.test.ts` の契約として残してある。
- 取り込み時: 衝突しうるのは `handlers.ts` のこの分岐と旧試験だけ。upstream が `unavailable` を別に扱っていたら、「フックを無効にした push をしない」意図が守られているかで判断する。
- 撤去条件: upstream が同じ意図で、尋ねられないときに push しないようにしたら、fork の変更を消して upstream を優先する。upstream が Pi の承認の質問に対応する、または Pi が elicitation を宣言するようになれば、Pi ではこの分岐に来なくなるので実質的に不要になる。ただし、宣言しない他のクライアントのガードとして、この分岐は残す方が安全。消すなら、宣言しないクライアントでフックを無効にして push されないことを upstream 側で確かめてから消す。

## upstream の取り込み手順

定期実行（T3 の scheduled task）は、この手順に従います。束縛したスレッドへ、実行ごとに新しいセッションで投稿されます。
エージェントがするのは、worktree での取り込みと検証、報告までです。本体の checkout への統合、push、下見ビルド、公開は、
利用者が端末で実行します（手順 7）。worktree と枝（`t3/merge-upstream-tag-into-stable`）は実行をまたいで使い回すので、
枝には `stable` へ未統合の成果（統合待ち）が残っていることがあります。その扱いは [統合待ちのとき](#統合待ちのとき) にあります。

作業ツリーの外（本体の checkout、`~/.pi`、`.git/shallow`）は、調査のためにも読みません。外への読み取りは確認
（Permission Required）が出て、答えが無いと run が止まります。想定外の結果になっても原因を探さず、`要確認` として報告します。

1. **最新タグ**: `gh api repos/pingdotgg/t3code/releases/latest --jq .tag_name`（nightly と preview は対象外）。
2. **判定**: 次の 3 つで分けます。この手順では、枝にも本体にも触れず、`git fetch` もしません。clone は浅く、履歴が切れると
   `git merge-base --is-ancestor` は取り込み済みのタグにも 1（祖先でない）を返します（v0.1.17 の取り込み後に実際に起きました）。
   そのため、タグと push の判定は clone の深さに依存しない GitHub API で行います。
   - タグ: `gh api "repos/applejxd/t3code/compare/stable...pingdotgg:<新タグ>" --jq .status`。`behind` か `identical` は
     `stable` に入っています。`ahead` か `diverged` は入っていません。エラー（404 など）は偽の結果として扱わず、`要確認` で止まります。
     入っていないときだけ、枝に入っているかを `git merge-base --is-ancestor <新タグのコミット> HEAD` で確かめます
     （コミットは `gh api repos/pingdotgg/t3code/commits/<新タグ> --jq .sha`。終了コードは 0 が祖先、1 が祖先でない、それ以外はエラー）。
   - 枝の未統合: `git rev-list --count stable..HEAD`。0 より大きければ、枝に `stable` へ未統合のコミットがあります
     （前回の取り込みでも、docs の更新でもかまいません。枝が `stable` より古いだけなら 0 です）。
     最も古いコミットの日付（`git log --format=%cs stable..HEAD | tail -1`）を、統合の前に控えます。
     件数が不自然に多い、または日付が古いときは、浅い履歴の誤判定です。`git fetch --no-tags --shallow-since=<30 日前> origin stable`
     を 1 回だけ行って、再判定します。
   - 未 push: `gh api repos/applejxd/t3code/branches/stable --jq .commit.sha` と `git rev-parse stable` を比べます。一致すれば 0 です。
     不一致なら `gh api "repos/applejxd/t3code/compare/<リモート>...<ローカル>" --jq .status` が `ahead` か 404 のとき、未 push があります。
   - リリース: `gh api repos/applejxd/t3code/releases` に、`<タグ>-fork.` で始まるリリース（draft を含む）があるか。

   分け方は次のとおりです。
   - タグが `stable` に入っていて、未統合が 0、未 push が 0、`<タグ>-fork.*` リリースがある: 取り込み済みです。何もせず、報告して終わります。
   - タグが `stable` か `HEAD` に入っていて、それ以外: 前回の待ちです。マージをやり直さず、手順 4 で追いつかせ、手順 6 の検証が通ることを確かめて、
     手順 7 に進みます。
   - どちらにも入っていない: 新しいリリースです。手順 3 から続けます（未統合があれば、その上に）。

3. **fetch**（新しいリリースのときだけ）: タグが数十個入るのを避けるため `--no-tags` を付けます。日付は、前回の基準版の 2 日前では
   履歴が切れて誤判定になるので、30 日前にします。

   ```sh
   git fetch --no-tags --shallow-since=<30 日前> origin stable
   git fetch --no-tags --shallow-since=<同じ日付> https://github.com/pingdotgg/t3code.git \
     refs/tags/<新>:refs/tags/<新> refs/tags/<旧>:refs/tags/<旧>
   ```

4. **枝を stable に追いつかせる**: worktree の枝で `git merge stable` を実行します。ローカルの `stable`（未 push の分を
   含む）に追いつきます。`origin/stable` から切らず、合わせません。`stable` に未統合のコミットがある枝は、
   捨てません（`reset` や作り直しをしません）。衝突したら、手順 5 と同じく上のパッチの意図で判断します。
5. **マージ**: `git merge <新タグ>`。枝に統合待ちがあれば、その上にさらにマージします（`stable` からやり直さず、
   統合は枝ごとにまとめて 1 回です）。衝突は上のパッチの意図で判断します。解決の確認は
   `git show --remerge-diff <マージコミット>` で見られます。upstream がテストを消し、fork のテストと同じ場所で衝突した
   ときは、upstream の削除に従い、fork 固有の挙動を試すテストだけ残します。続けて README 先頭の「Based on upstream」の版を
   新タグに更新し、同じ枝でコミットします。
6. **検証とセキュリティ診断**: マージとコミットの後に `vp run check:changed <基準>` を実行します。基準は、`<新タグ>` が `stable` に
   入っていなければ `<新タグ>`、入っていれば `stable` です（docs だけの統合待ちを、全パッケージの検査にしないため）。
   衝突しない不整合（引数の追加、期待 URL など）もここで見つかります。workflow が変わると、
   全パッケージの型検査などが対象になります。全テスト、build、release smoke は CI が実行するので、
   出力の最後の「CI also runs」を見てください。
   あわせて、新しいリリースの差分（`<旧タグ>..<新タグ>` とマージ後の独自パッチ周辺）について毎回次のセキュリティ診断を行います:
   - 依存・サプライチェーン: `package.json` / `pnpm-lock.yaml` の不審な新規依存や `postinstall` 追加、`.github/workflows/*` の Action SHA ピン留め外れ・過剰な `permissions`・`pull_request_target`
   - テレメトリ・外部通信: 既定 ON の外部送信の追加（パッチ 9 の opt-in 原則の維持）
   - 認証・権限・秘密・コマンド実行: `apps/server/src/{auth,secrets,mcp}`、provider adapter での権限バイパス・任意コマンド実行・秘密漏洩リスク
   - fork 上の定期 workflow: 新規 `schedule:`（cron）ワークフローの有無（`push` 後に `gh workflow disable` が必要）
     重大な懸念があれば手順 7 のコマンドを出さず、`セキュリティ要確認` として根拠箇所を報告して止まります。問題がなければ報告に診断結果を記載します。
7. **統合から公開までのコマンドを、1 ブロックで報告します**。エージェントは、本体にも GitHub の workflow にも触れません。
   `git push` は deny、`gh workflow enable` と `gh release edit` は ask で、定期実行が自動で行うと承認の待ちで止まるためです。
   まず、本体に触れずに確かめます。衝突があれば、ブロックを出さず `統合不可（衝突）` で止まります。
   - `git worktree list` で、本体が `[stable]` であること。
   - `git merge-tree --write-tree stable <枝>` が 0 で終わること。
   - `git diff --quiet stable <枝> -- pnpm-lock.yaml`（0 は変更なし、1 は変更あり、それ以外はエラーとして止まります）。

   次の行を `&&` でつないで 1 ブロックにし、状態行（[報告の先頭](#報告の先頭)）の次に書きます。行は条件で出し分けます。

   - 先頭の行（毎回、`&&` なし）: `cd <本体の checkout>`
   - 枝に未統合があるとき: `&& git merge --no-ff -m "Merge branch '<枝>' into stable" <枝>`
   - lockfile が変わるとき: `&& mise x pnpm -- pnpm install --frozen-lockfile --ignore-scripts`
     （`mise` が無い機では `pnpm`。`--ignore-scripts` は git hooks の書き換えを避けます）
   - 統合するか、未 push があるとき: `&& git push origin stable`
     （`scripts/install.*` が変わっていれば、push で `publish-installers.yml` が Pages に配信します）
   - `<タグ>-fork.*` リリースが無いとき（版は `<タグ>-fork.<n+1>`、初回は `.1`）: 下見ビルドから公開まで。
     [fork のリリース手順](#fork-のリリース手順) の手順 2〜4 をつなげたものです。順に、`gh workflow enable`、
     `gh workflow run`（`-f draft=true`）、数秒待つ、`gh workflow disable`、run ID の取得、`gh run watch --exit-status`、
     draft の成果物が 8 件であることの確認、`gh release edit --draft=false --latest`、
     `gh api repos/applejxd/t3code/actions/workflows/release-fork.yml --jq .state` で `disabled_manually` のままであることの表示です。

   下見ビルドから公開までは、約 12〜30 分、ターミナルが塞がります。途中で失敗したら、その行で止まります。`enable` の後で
   止まったときは、`gh workflow disable release-fork.yml -R applejxd/t3code` を実行してください。
   - このブロックは、Linux x64 の動作確認（`sha256sum -c` と `--version`）を含みません。公開前に確かめたいときは、
     `gh run watch` の行までで止めて、エージェントに依頼してください。
   - 本体の依存更新は、ブロックに含めてあります。Electron の postinstall 等が要るときだけ、本体で `vp i` を実行します。

   枝は、統合のマージコミット分だけ `stable` より古くなります。次の実行が手順 4 で追いつかせます。

### 報告の先頭

最初の行に状態を書きます。コマンドが要るときは、次の行に、そのまま実行できる 1 ブロックを書きます
（`<本体の checkout>`、`<枝>`、版を実際の値に置き換えたもの）。

- 取り込み済み: `取り込み済み` で始まる 1 行で終わります。
- 新しいリリースを枝にマージして検証した: `検証済み（v<タグ> を取り込み）`。続けて 1 ブロック、変更の要点、検証の結果、セキュリティ診断の結果を書きます。
- 前回の待ちを見つけた: `統合待ち（<未統合の最も古いコミットの日付> から）`。日付は手順 2 で控えたものです。未統合が 0 で、未 push かリリース待ちだけのときは、`統合待ち（push・リリース待ち）` です。続けて 1 ブロックを書きます。
- `git merge-tree` が 0 以外（衝突）: `統合不可（衝突）`。コマンドは書かず、衝突したファイルを書きます。
- セキュリティ診断で重大な懸念を見つけた: `セキュリティ要確認`。コマンドは書かず、該当箇所と根拠を書きます。
- 判定が想定外（API のエラー、本体の checkout の状態が違う、など）: `要確認（<理由>）`。原因を探さず、結果と根拠を書いて止まります。
- 想定外の確認（Permission Required）が出て、答えが無かった: `承認待ち`。繰り返さず止まります。

### 統合待ちのとき

利用者がコマンドを実行する前は、worktree の枝にコミットが残って止まります。`stable` も `origin/stable` も動きません。
枝に残るのは、upstream の取り込みだけではありません。docs の更新なども同じです。判定はタグではなく
`stable..HEAD`（手順 2）を見るので、タグが取り込み済みでも、毎日の実行が未統合のコミットを見つけて、そのコマンドを報告し直します。
タスクの表示は、run が失敗・中断・キャンセルで終わったときだけ「失敗」になります（サーバーが run の終了を待って更新します）。
状態は、報告の最初の行で見ます。

- 次の実行は、手順 2 で統合待ちと判定し、手順 4 から検証までをやり直します。新しいリリースが来ていれば、枝の上に
  さらにマージして、まとめて報告します。
- 利用者は、報告のブロックを端末で実行します（Pi の承認は要りません）。
- 枝と、束縛したスレッドは、統合が済むまで削除しません。スレッドを削除するとタスクも消えます。

### toolchain と既知の失敗

- `packageManager` は `pnpm@12.26.0`、`engines.node` は `26.15.1` です（v0.1.18 時点）。無い機では、`pnpm` を作業ツリー直下の
  `.tmp/` に入れ、`pnpm install --frozen-lockfile --ignore-scripts` で `node_modules/.bin/vp` を得ます。
  `prepare`（`vp config --no-agent`）は git hooks の dispatcher を入れ、設定を clone 単位で記録します。
  worktree から実行すると本体の clone にも影響しうるので、`--ignore-scripts` を付けます。
- web の browser テスト（`*.browser.test.tsx`）は Playwright の Chromium が要ります。無い機では `vp run check:changed` の
  test が `browserType.launch: Executable doesn't exist` で落ちます。作業ツリー直下の `.tmp/pw` に入れれば、本体の環境を変えずに済みます:
  `PLAYWRIGHT_BROWSERS_PATH=$PWD/.tmp/pw node node_modules/.pnpm/playwright-core@<版>/node_modules/playwright-core/cli.js install chromium-headless-shell`。
  その後 `apps/web` で `PLAYWRIGHT_BROWSERS_PATH=… vp test run <対象のファイル>` を実行します。
- `apps/desktop/scripts/browser-secret-native.test.mjs` は `pkg-config` が `libsecret-1` を見つけられない機（`libsecret-1-dev` が無い Linux）で
  suite ごと落ちます。マージとは無関係です。
- `packages/client-runtime/src/state/threadSnoozed.test.ts` は、機のロケールが日本語だと曜日が `木`/`月` になり、期待値の `Thu`/`Mon` と合わず落ちます。
  マージとは無関係です（`LANG=C` で確認できます）。
- `packages/ssh/src/tunnel.test.ts` の次の 2 件は、テストの子プロセスが `sh` の既定 PATH しか持たないので、
  node を `/usr/bin` の外（mise など）に入れた機では `exec: node: not found` で落ちます。マージとは無関係です。
  - `archive launch script > a reconnect from an older client keeps a newer managed server running`
  - `archive launch script > a newer client still replaces an older managed server`
- `apps/server` の `src/peer/PeerLinks.test.ts`（`reaches a peer by host name while unseen slow names are held and more names queue`、
  `resolves a link at its answering address without waiting out a sleeping first`）と、`src/provider/Drivers/AntigravityRuntimeHealth.test.ts`
  （`reports error for an incompatible PATH agy and recovers after an in-place upgrade`）は、v0.1.18 のままでも、この機で落ちます
  （`PeerLinkError: Box did not answer at http://127.0.0.1:…`）。マージとは無関係と見ていますが、原因は調べていません。
- web の browser テストは、`node_modules/.vite` が冷えている最初の実行で、依存の再最適化が走って `Failed to fetch dynamically imported module` や
  `Invalid hook call`（React が 2 つ）で落ちることがあります。もう一度実行すると通ります（`FileBrowserPanel.browser.test.tsx` で確認）。
  `imageDecode.browser.test.ts` の TIFF の 1 件は、日本語ロケールだとメッセージが翻訳されて落ちます（`LANG=C` で通ります）。

## fork のリリース手順

`v<base>-fork.<n>`（例: `v0.1.11-fork.1`）を GitHub Release に出す手順です。`release-fork.yml` が、CLI アーカイブ 3 つ、
Windows CLI zip、`SHA256SUMS`、署名なしの Windows x64 インストーラ（`.blockmap` と `latest.yml` を含めて 8 ファイル）を作ります。
定期実行は、新しい upstream リリースを取り込んだとき、下の手順 2〜4 をつないだコマンドを報告します
（[取り込み手順](#upstream-の取り込み手順) の手順 7）。実行するのは利用者です。

- **`release-fork.yml` は、普段は無効にしておきます**（GitHub 上の設定で、状態は `disabled_manually`）。無効のまま起動すると
  `HTTP 422: Cannot trigger a 'workflow_dispatch' on a disabled workflow` で失敗します。誰が・なぜ無効にしたかの記録は
  ありません。v0.1.10 と v0.1.11 は、どちらも「下見の間だけ有効にし、公開は無効のまま」という流れで出しました。
- **有効化しても `HTTP 422: Actions has been disabled for this repository.` が出るとき**: upstream の `.github/workflows/` 更新を
  取り込んだ後など、fork の Actions 実行同意フラグが外れていることがあります（REST API の `actions/permissions` は `enabled: true` のまま、
  モバイルアプリにも表示されません）。Web ブラウザで `https://github.com/applejxd/t3code/actions` トップ画面を開き、緑の有効化ボタン
  （`I understand my workflows, go ahead and enable them`）を押すと解消します。不要な upstream の `schedule:`（cron）ワークフローは
  `disabled_manually` にしておきます。
- **CI は `stable` では走りません**（`ci.yml` は PR と `main` への push だけ）。下見ビルドが、取り込んだコードを全プラットフォームで
  ビルドして確かめる、唯一の機会です。
- **draft は `install.sh` と `install.ps1` から見えません**（どちらも draft を除外します）。GitHub の「latest」にも入りません
  （`make_latest: false`）。

次の `R`、`V` を使います。`V` は先頭の `v` を付けない版です。

```sh
R=applejxd/t3code; V=0.1.11-fork.1
```

1. **前提を確かめます**。`stable` を push 済みで、同じ版のタグ・リリース・draft が無く、実行中の run が無いことが条件です。
   同じ版は、タグ push と dispatch で並行実行のキーが違うので、排他されません。

   ```sh
   gh api repos/$R/branches/stable --jq .commit.sha                  # git rev-parse stable と一致
   gh api repos/$R/git/matching-refs/tags/v$V --jq length            # 0
   gh api repos/$R/releases --jq "[.[] | select(.tag_name==\"v$V\")] | length"   # 0
   gh run list -R $R --workflow release-fork.yml --limit 5 --json status --jq '[.[] | select(.status!="completed")] | length'   # 0
   ```

2. **下見ビルド（draft、タグなし）**: 有効にして起動し、完了を待ってから、無効に戻します。

   ```sh
   gh workflow enable  release-fork.yml -R $R
   gh workflow run     release-fork.yml -R $R --ref stable -f version=$V -f draft=true
   gh run list -R $R --workflow release-fork.yml --limit 1           # 完了まで約 12〜30 分
   gh workflow disable release-fork.yml -R $R                        # 完了後
   ```

   GitHub Actions の `macos-15` ランナー障害（[actions/runner-images#15291](https://github.com/actions/runner-images/issues/15291)）で
   `Build macOS arm64` が 15 分タイムアウトし続ける場合のみ、`-f skip_macos=true` を付けて Linux + Windows の 7 ファイルで
   出せます（既定は `false` なので、ランナー復帰後はそのまま通常どおり macOS 込みになります）。

   有効な間は、`v*-fork.*` のタグを push しないでください（ビルドが走ります）。run が実行中のまま無効にした場合の挙動は
   未確認です（v0.1.11 では、完了の約 1 分前に無効にしても、run は最後まで成功しました）。

3. **確かめます**: run の全 job が success で、draft に 8 ファイルがあること。

   ```sh
   gh release view v$V -R $R --json isDraft,assets --jq '{isDraft, assets: [.assets[].name]}'
   ```

   成果物は `t3-<V>-{darwin-arm64,linux-arm64,linux-x64}.tar.gz`、`t3-<V>-win32-x64.zip`、`T3-Code-<V>-x64.exe`
   （と `.blockmap`）、`latest.yml`、`SHA256SUMS` です。動作は、Linux x64 のアーカイブを取得して見られます。
   `sha256sum -c --ignore-missing SHA256SUMS` が OK で、`./t3 --version` が `t3 v<V>` と出れば十分です。

4. **公開します**（workflow は無効のまま）: Releases ページの「Publish release」、または次のコマンド（未検証）です。
   公開で、タグ `v<V>` が、下見をしたコミットに作られます。

   ```sh
   gh release edit v$V -R $R --draft=false --latest
   ```

   有効のまま公開すると、タグの作成でビルドが再び走るおそれがあります（有効のときの挙動は未確認です。v0.1.10 と
   v0.1.11 は無効のまま公開し、再ビルドは走りませんでした）。

5. **公開後に確かめます**:

   ```sh
   gh api repos/$R/releases/latest --jq .tag_name                    # v<V>
   gh api repos/$R/git/ref/tags/v$V --jq '.object.sha[0:8]'          # 下見をしたコミット
   ```

6. **やめるとき**: draft を削除します（`gh release delete v$V -R $R`）。タグは作られていないので、他の片付けは要りません。

下見を飛ばして、有効にしてからタグを push する方法もあります。ビルドが終わると、すぐ公開されて「latest」になります。
取り消しに手間がかかるので、使いません。

## 定期見直しアイテム（運用検討事項）

### フォーク上の PR CI（`ci.yml` / `mobile-fingerprint-check.yml`）の扱い

- **現象**（2026-12-09、PR #1 での確認）: `applejxd/t3code` の `stable` 向け PR で、上流由来の
  `.github/workflows/ci.yml` と `.github/workflows/mobile-fingerprint-check.yml` が `blacksmith-*-ubuntu-2404` /
  `blacksmith-6vcpu-macos-27` ランナー指定のまま発火し、フォーク側に Blacksmith ランナーが無いため 11 ジョブ
  （`Changes` / `Lint` / `Test Server 1`〜`8` / `Native fingerprint diff`）が永遠に `pending`（queued）で止まった。
  GitHub 標準ランナー（`ubuntu-24.04`）を使う `agent-context-budget.yml` のみ成功した。
- **現状**（2026-12-09 確認）: `ci.yml`・`mobile-fingerprint-check.yml`・`agent-context-budget.yml` はいずれも `active`。
  `release.yml` には `pingdotgg/t3code` 限定のガードがあるが、`ci.yml` にはリポジトリ制限が無い。
- **検討選択肢**（次回運用見直し時に利用者判断）:
  1. `gh workflow disable ci.yml -R applejxd/t3code` と `gh workflow disable mobile-fingerprint-check.yml -R applejxd/t3code` で
     フォーク上の不要ワークフローを無効化する（上流取り込み時のコンフリクトを回避でき、既存の `schedule:` 無効化運用とも揃う）。
  2. 上流 `ci.yml` 等は無効化したうえで、フォーク向けに `ubuntu-24.04` で動く軽量 PR CI（`vp run check:changed` 相当）を別ワークフローで用意する。
  3. 現状維持（ローカルで `vp run check:changed origin/stable` を回してマージする。必須チェックではないためマージ自体は可能）。
