import { runFeishuBridgeCommand as runManagedFeishuBridgeCommand } from "@harness-anything/daemon/internal/feishu-bridge-manager";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { daemonUserRoot } from "@harness-anything/daemon/internal/client/local-daemon-target";
import { daemonFailure, daemonOption } from "../daemon/control-support.ts";
import { firstCliCommandIndex } from "./command-index.ts";

const bridgeAssets = new URL(
  import.meta.url.endsWith(".ts") ? "../../../../tools/" : "../../../feishu/",
  import.meta.url,
);

export function runFeishuBridgeCommand(
  argv: readonly string[],
  input: { readonly rootDir: string; readonly userRoot: string },
): Promise<number> {
  return runManagedFeishuBridgeCommand(argv, {
    ...input,
    bridgeAssets: fileURLToPath(bridgeAssets),
    ensureSdk: async () => {
      const sdkName = "@larksuiteoapi/node-sdk";
      await import(sdkName);
    },
  });
}

export function runFeishuBridgeControl(
  argv: readonly string[],
  emit: (receipt: Record<string, unknown>, json: boolean) => void,
): Promise<number> {
  const at = firstCliCommandIndex(argv);
  const help = !argv[at + 2] || argv.includes("--help") || argv.includes("-h");
  if (process.env.HARNESS_EXECUTION_CREDENTIAL && !help) {
    emit(
      daemonFailure(
        "channel-feishu",
        "execution_credential_rejected",
        "Execution credentials are restricted to the dispatched task; use a human session for bridge controls.",
      ),
      argv.includes("--json"),
    );
    return Promise.resolve(1);
  }
  return runFeishuBridgeCommand(help ? ["channel", "feishu", "help"] : argv.slice(at), {
    rootDir: path.resolve(daemonOption(argv, "--root") ?? process.cwd()),
    userRoot: path.resolve(daemonOption(argv, "--user-root") ?? daemonUserRoot()),
  });
}
