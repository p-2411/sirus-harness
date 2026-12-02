import { Box } from 'ink';
import type { ReactNode } from 'react';

// Ink fills unrecognized backgroundColor names with plain spaces, masking text underneath.
export function Overlay({ children }: { children: ReactNode }) {
  return (
    <Box height={0} flexShrink={0} position="relative">
      <Box position="absolute" bottom={0} width="100%" flexDirection="column" backgroundColor="blank">
        {children}
      </Box>
    </Box>
  );
}
