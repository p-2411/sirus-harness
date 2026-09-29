# Agent instructions

## Fix the cause, not the symptom

Fixes should be architectural, not patches. Find out why the problem could
happen at all, and change the design so that kind of problem can't come back,
rather than covering the one case someone noticed.

1. Find the root cause before changing code, and name it in your report.
2. Remove the condition that made the bug possible: a single source of truth
   instead of two copies, a measured value instead of a guessed constant, a
   shared component instead of a hand-made duplicate. Don't add a special
   case, a magic number, a retry or a guard at the point where it failed.
   For example, a working agent's tab in the phone app cut its name to "s…us"
   because the tab reserved a fixed 19 points for its mark. Raising the
   constant would have patched it; measuring each mark's real width fixed it.
3. Look for the same mistake elsewhere, and fix those places too or list them.
4. If the proper fix is too big for the task at hand, make the smallest safe
   fix, say plainly that it's a patch, and describe the architectural fix
   that's still needed.

## Phone app issues: trace them back to the TUI

The iPhone app (`ios/SirusRemote`) was ported from the terminal interface
(`src/frontend`), and Sirus shapes what the phone shows (`src/remote`). So a
problem found in the app is often also in the TUI, or starts in the shared
code both of them draw from.

When you're fixing an issue in the iOS app:

1. Trace it to its cause before changing Swift. Check whether the TUI does
   the same thing. Menus pushing the conversation up instead of floating over
   it was in both.
2. If the cause is in shared code (`src/remote`, the protocol, or the session
   state both interfaces read), fix it there so the fix reaches both.
3. If each interface has its own copy of the behaviour, fix both in the same
   piece of work.
4. Only fix the app alone once you've confirmed the TUI doesn't have the
   problem, and say so in your report.
