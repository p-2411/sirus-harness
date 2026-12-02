// tmux swallows OSC unless wrapped in DCS passthrough with ESC doubled.
export function osc(payload: string): string {
  const sequence = `\x1b]${payload}\x1b\\`;
  if (process.env.TMUX) {
    return `\x1bPtmux;${sequence.replace(/\x1b/g, '\x1b\x1b')}\x1b\\`;
  }
  return sequence;
}
