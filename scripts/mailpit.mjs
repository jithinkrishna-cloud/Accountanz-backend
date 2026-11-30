// Development mail catcher. Starts Mailpit so the backend's MAIL_SMTP_URL (smtp://localhost:1025) has
// somewhere to deliver; read the mail at http://localhost:8025. Extra arguments are passed to Mailpit.
//
// Looks for Mailpit on PATH first, then in winget's install folder, so it also works in a terminal opened
// before Mailpit was installed (whose PATH is stale).
import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync } from "node:fs";
import { join } from "node:path";

function findMailpit() {
  const onPath = spawnSync(process.platform === "win32" ? "where" : "which", ["mailpit"], { encoding: "utf8" });
  if (onPath.status === 0) return onPath.stdout.split(/\r?\n/)[0].trim();

  if (process.platform === "win32" && process.env.LOCALAPPDATA) {
    const packages = join(process.env.LOCALAPPDATA, "Microsoft", "WinGet", "Packages");
    if (existsSync(packages)) {
      for (const dir of readdirSync(packages)) {
        const exe = join(packages, dir, "mailpit.exe");
        if (dir.startsWith("axllent.mailpit") && existsSync(exe)) return exe;
      }
    }
  }
  return null;
}

const exe = findMailpit();
if (!exe) {
  console.error(
    "Mailpit is not installed.\n" +
      "  Windows: winget install axllent.mailpit\n" +
      "  macOS:   brew install mailpit\n" +
      "  Other:   https://mailpit.axllent.org/docs/install/",
  );
  process.exit(1);
}

// Bind to this machine only: with internal requests allowed, an inbox reachable from the network could be used
// to probe it. Link Check needs to reach the dev frontend on localhost, which Mailpit blocks by default.
const args = ["--smtp", "127.0.0.1:1025", "--listen", "127.0.0.1:8025", "--allow-internal-http-requests", ...process.argv.slice(2)];
console.log("Mailpit: SMTP on 127.0.0.1:1025, inbox at http://localhost:8025");
const child = spawn(exe, args, { stdio: "inherit" });
child.on("exit", (code) => process.exit(code ?? 0));
for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => child.kill(sig));
