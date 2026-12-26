// oxlint-disable effecttsgo/node-builtin-import, t3code/no-global-process-runtime -- Effect の起動前に動く隔離子プロセス。
import * as NodeChildProcess from "node:child_process";

// 親が制御パイプを閉じれば、起動コマンドと同じグループをここから終了できる。
export function runManagedChild() {
  let started = false;
  const end = () => {
    if (started && process.platform !== "win32") {
      process.kill(-process.pid, "SIGKILL");
    }
    process.exit(0);
  };
  let input = "";
  process.stdin.setEncoding("utf8");
  process.stdin
    .on("end", end)
    .on("error", end)
    .on("data", (chunk: string) => {
      if (started) return;
      input += chunk;
      if (input.length > 64 * 1024) return end();
      const newline = input.indexOf("\n");
      if (newline < 0) return;
      const [file, ...args]: string[] = JSON.parse(input.slice(0, newline));
      started = true;
      const env = { ...process.env };
      // Electron ランタイムが監督子を起動するための設定はサービスへ渡さない。
      delete env.ELECTRON_RUN_AS_NODE;
      const child = NodeChildProcess.spawn(file!, args, {
        env,
        stdio: "ignore",
        windowsHide: true,
      });
      child
        .on("error", end)
        .on("exit", end)
        .on("spawn", () => {
          process.stdout.write("spawned\n");
        });
    });
  process.stdout.on("error", end);
}
