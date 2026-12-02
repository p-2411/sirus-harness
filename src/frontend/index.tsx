import React from "react";
import type { CliOptions } from "../cli";
import App from "./app";
import { render } from "ink";
import { installFrameCapture } from "./terminal/screen";
import { disposeAllRuntimes } from "../agent_runtime/runtime/runtime";
import { stopSirusMcpServer } from "../agent_runtime/tools/server";
import { closeAllMemoryStores } from "../memory/store";
import { enableCheckpoints } from "../checkpoints";
import { sendHeartbeat } from "../telemetry";
import { stopRemoteControl } from "../remote";

export function startFrontend(options: CliOptions): void {
  const lifetime = new AbortController();
  void sendHeartbeat({ signal: lifetime.signal }).catch(() => undefined);

  installFrameCapture();
  enableCheckpoints();
  const app = render(
    <App launchDirectory={options.directory ?? process.cwd()} startup={options} />,
    {
      alternateScreen: true,
      kittyKeyboard: { mode: 'auto' },
      // Ink's built-in handler only matches legacy Ctrl+C and swallows Kitty Ctrl+C.
      exitOnCtrlC: false,
    },
  );

  const shutdown = () => {
    lifetime.abort();
    disposeAllRuntimes();
    stopSirusMcpServer();
    closeAllMemoryStores();
    stopRemoteControl();
  };
  void app.waitUntilExit().then(shutdown, shutdown);
}
