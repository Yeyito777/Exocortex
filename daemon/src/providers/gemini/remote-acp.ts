import { homedir } from "node:os";
import { AcpProcess, type AcpProcessOptions } from "./acp";
import { agyEnv, sshAgy } from "./cli";
import { WORKSPACE_PREFIX } from "./transport";

/** SSH stdout starts with the workspace, then carries only ACP. Never start
 * the remote process with a local hook, MCP socket or permission override. */
export class RemoteAcp {
  private path: string | null = null;
  readonly acp: AcpProcess;

  constructor(readonly alias: string, cwd: string | undefined, handlers: Pick<AcpProcessOptions, "onRequest" | "onNotification" | "onExit">) {
    this.acp = new AcpProcess({
      ...handlers,
      label: `Antigravity on ${alias}`,
      binary: "ssh",
      args: sshAgy(alias, "acp", cwd),
      cwd: homedir(),
      env: agyEnv(),
      onPreamble: line => {
        if (this.path || !line.startsWith(WORKSPACE_PREFIX + "/")) return false;
        this.path = line.slice(WORKSPACE_PREFIX.length);
        return true;
      },
    });
  }

  /** The shell emitted the path before initialize returned. */
  get cwd(): string {
    if (!this.path) throw new Error(`Antigravity on ${this.alias} did not report its workspace.`);
    return this.path;
  }
}
