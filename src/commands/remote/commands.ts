import QRCode from 'qrcode';
import { phoneConnected, remoteAddress, toggleRemote } from '../../remote';
import type { CommandSpec } from '../types';

const QUIET_ZONE = 2;

export function connectionQr(url: string): string {
  const { modules } = QRCode.create(url, { errorCorrectionLevel: 'M' });
  const light = (row: number, column: number) => row < 0 || column < 0 || row >= modules.size || column >= modules.size
    || !modules.get(row, column);
  const lines: string[] = [];
  for (let row = -QUIET_ZONE; row < modules.size + QUIET_ZONE; row += 2) {
    let line = '';
    for (let column = -QUIET_ZONE; column < modules.size + QUIET_ZONE; column++) {
      const top = light(row, column);
      const bottom = row + 1 < modules.size + QUIET_ZONE && light(row + 1, column);
      line += top ? bottom ? '█' : '▀' : bottom ? '▄' : ' ';
    }
    lines.push(line);
  }
  return lines.join('\n');
}

export const rcCommandSpec: CommandSpec = {
  name: 'rc',
  description: 'toggle remote control of this session from the Sirus iPhone app',
  run: async (_args, { session }) => {
    const text = await toggleRemote(session);
    const address = remoteAddress();
    if (!session.isRemote() || !address || phoneConnected()) return { kind: 'success', text };
    const url = `sirus://connect?host=${encodeURIComponent(address.host)}`;
    return {
      kind: 'info', panel: true, showIcon: false,
      text: `${text}\n\nScan with the iPhone Camera to set up the Sirus app:\n\n${connectionQr(url)}\n\n${url}`,
    };
  },
};
