import { spawn } from 'child_process';
import { writeOverlay } from './screen';
import { osc } from './osc';

// OSC 52 works over SSH but Terminal.app ignores it, so also run native clipboard.
export function copyToClipboard(text: string) {
  writeOverlay(osc52(text));
  nativeCopy(text);
}

function osc52(text: string): string {
  return osc(`52;c;${Buffer.from(text, 'utf8').toString('base64')}`);
}

function nativeCopy(text: string) {
  const command =
    process.platform === 'darwin' ? ['pbcopy']
    : process.platform === 'win32' ? ['clip']
    : process.env.WAYLAND_DISPLAY ? ['wl-copy']
    : ['xclip', '-selection', 'clipboard'];
  try {
    const child = spawn(command[0], command.slice(1), { stdio: ['pipe', 'ignore', 'ignore'] });
    child.on('error', () => {});
    child.stdin.on('error', () => {});
    child.stdin.end(text);
  } catch {
  }
}
