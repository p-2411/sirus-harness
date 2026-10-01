# Architecture

Sirus is a terminal client that runs AI coding agents. It does not run an agent loop of its
own: each participant is a Claude Code session or a Codex thread in a separate process,
reached over the Agent Client Protocol. The code is organised as a handful of subsystems,
each behind one small entry point. Read the entry point first; the files next to it are its
implementation.

| Subsystem | Entry point | What it owns |
| --- | --- | --- |
| Session | `src/agent_runtime/session/index.ts` | One conversation: participants, their transcripts, rounds, checkpoints, queue, draft, and the workers it owns. |
| Participant | `src/agent_runtime/agent.ts` | One agent in a session: its record, its credentials, and the runtime that answers for it. |
| Runtime | `src/agent_runtime/runtime/runtime.ts` | One ACP session, and the process that holds it and every session forked from it; the contract everything above is written against. |
| Providers | `src/agent_runtime/providers/index.ts` | Credentials only: which vendor, which key or subscription, in which order. |
| Tools | `src/agent_runtime/tools/index.ts` | The tools only Sirus can offer, served to every runtime by one MCP server. |
| Permissions | `src/agent_runtime/permissions/policy.ts` | The three modes, and the queue for whatever a vendor escalates. |
| Persistence | `src/persistence/settings.ts`, `sessions.ts`, `sessionOwners.ts` | Settings and session snapshots on disk, and which window owns each session, each file imported directly. Knows nothing about the runtime. |
| Memory | `src/memory/store.ts` | Long-term memories in SQLite with vector search. |
| Commands | `src/commands/registry.ts` | Slash commands the user types. |
| Input | `src/input.ts` | The one way a line typed on any device reaches a session: its commands run as the session's own work, what they ask is asked as the session's questions, and the rest is routed, steered or queued. |
| Remote control | `src/remote/index.ts` | Tailscale listener, protocol views, and APNs for the sessions with `/rc` on that this window owns, and, in the one window serving the phone, for the ones no running window holds, which it opens when the phone does. |
| Frontend | `src/frontend/app.tsx` | The Ink UI, worker strip included. Consumes the facades above; owns no runtime logic and no input logic: it draws the session and answers what it asks. |

## Tracing one message

One user prompt, in the order a reader opens the files:

1. `frontend/chat/Chat.tsx`: `send()` hands the line to `submit` (`src/input.ts`), as the
   phone and `sirus -p` do, which runs its commands and calls `session.sendMessage(draft)`
   with what is left, or queues it for an agent that is busy or has something queued already.
2. `agent_runtime/session/index.ts`: `Session.sendMessage` reads the mentions through
   `ParticipantRoster`, stamps the entry with the session-wide sequence number and puts it
   in the transcript of every participant it addresses, and nothing else's. The entry keeps
   the prompt as typed; the model that introduced a participant is marked
   (`creationModels`) and everything a runtime reads goes without it
   (`withoutCreationModels`). The pre-turn
   checkpoint is awaited before anything is prompted, because the runtimes run their tools
   themselves and cannot wait on a barrier. Then the round goes to `TurnRunner`.
3. `agent_runtime/session/turnRunner.ts`: the round loop. Every addressed participant runs
   in parallel; what each produced is delivered to the participants it mentioned, whole and
   attributed, and those run in the next round, until nobody is mentioned.
4. `agent_runtime/agent.ts`: `SessionAgent.respond` walks the vendor's credentials in order
   and starts a runtime on one. A new runtime is seeded with this participant's own record
   in its first prompt; a warm or natively resumed one gets the turn's text alone. Everything the
   runtime reports is recorded into the assistant entry as it arrives.
5. `agent_runtime/runtime/runtime.ts`: `createRuntime` starts the vendor's adapter, or the
   scripted runtime the test suite bound to that model id.
6. `agent_runtime/runtime/acp.ts`: the ACP client. Spawn, `initialize` advertising
   compaction, notices, form elicitation and background tasks (as an AIR client, below) and
   nothing else, `session/new` (or `session/resume` for a saved vendor session), `session/set_mode`, one `session/prompt` per
   turn, `session/cancel` to stop one, `session/fork` for a worker that starts from its
   owner's conversation, and `_session/steering` to put text into a prompt in flight. One
   process can hold several sessions, so every update is routed by the session id it names.
   `runtime/launch.ts` holds the two launch specs: the command, the environment built from
   the credential, and `session()`, which every session opened on that process goes
   through.
7. The adapter process runs the model and the vendor's own file, shell, search and web
   tools. Its `session/update` notifications become transcript entries: text (a new block
   for each message), timed thoughts, tool calls merged by id, the context gauge, a
   compaction boundary, and once the turn ends what it used (`TurnUsage`: the prompt
   response's tally from Claude; from Codex, whose response covers its last model call
   only, the sum of the turn's usage updates when it made several). A call the user declined at the approval prompt is marked so in `acp.ts`
   (`outcome`), since both vendors report it only as failed.
8. `agent_runtime/tools/server.ts`: a Sirus tool the model called arrives here over
   loopback HTTP, carrying the session's bearer token and the caller's name, so the call
   knows which session it belongs to and who issued it. The registry is `tools/index.ts`;
   delegation runs in `tools/subagents/`.
9. `agent_runtime/permissions/approvals.ts`: whatever the vendor escalates arrives as
   `session/request_permission` and is queued here. `Chat.tsx` hands the first request
   waiting on the selected agent or its workers to `InputBar`, whose `PromptBar.tsx` draws
   `frontend/chat/ApprovalPrompt.tsx` in place of the input box, keeps its keys and
   selection, and answers with one of the options the vendor offered. A question the agent asks arrives as `elicitation/create`, is
   queued in `permissions/questions.ts` the same way, and is drawn by `QuestionCard.tsx` once
   no approval is waiting.

## Session

`session/index.ts` holds the facade plus its input shapes, `SessionOptions`,
`SessionSnapshot` and `resolveSessionOptions`, which fills in every default. `Session` is a
facade over collaborators in the same folder, each constructible on its own:

- `Transcript`: one participant's record. Every entry directed to it, in arrival order: a
  user prompt that addressed it, another participant's message that mentioned it, its own
  responses. The same entry object sits in every transcript it was delivered to.
- `Timeline`: what sits above the transcripts. It hands out the session-wide sequence
  numbers, a reply's when its first output arrives, so replies running in parallel stand
  in the order they began; merges the transcripts into the one ordered view the UI and the snapshot read,
  keeps the activity clocks, and owns the identity of the assistant entries a round fills
  in.
- `ParticipantRoster`: the agents in the session and all `@name` routing. Users and
  participants can introduce peers with `@name <model> <task>`; names and models are
  validated before adding them. The mention grammar exists once, here.
- `TurnRunner`: the round loop, and the one place that decides what a participant is
  prompted with, including who a user or peer message added to the session
  (`withIntroductions`), since the runtimes read the message without the model that created
  them.
- `CheckpointLog`: directory snapshots taken before each turn, and the cross-session
  interlock that makes restoring one safe. Injectable `DirectoryActivity`; the default is
  process-wide.
- `MessageQueue`: what waits for agents that are busy, prompts and commands alike.
  `isCommandLine` is the one rule for which prompts a turn under way cannot take in.
- `ChangeFeed`: listeners, version counters, and the 50 ms streaming throttle.

A checkpoint records the sequence number of the prompt that started its turn. Rewinding the
chat forks the session (`Session.fork`): the new one keeps every participant's entries from
before that number, with no vendor session to reopen and none of the workers, so each
runtime is seeded from the record that is left, and the original stays as it was. The fork
opens on the tab the prompt was written in (`shownIn`, else its first recipient) with the
prompt in that tab's draft; a checkpoint taken for a worker's report, which Sirus wrote,
leaves the draft empty. A rewind
is refused, not queued, while other work could be caught by it: the chat while any of the
session's workers is working or still being set up; the files while a worker of any session
is working in the project directory itself, or another session has a turn or a restore
running there. A worker in its own worktree changes nothing in the project directory, so it
does not hold up a file restore.

A session derived from another takes its settings from one place, `Session.carriedSettings`:
the participants with their models and thinking levels, the default participant, the
permission mode, the subagent model and the directory. A vendor session is part of the
record, never of the settings, so none is carried. A fork adds a copy of the record to
those settings; `/new` and `/clear` are `Session.successor`, an empty session on them,
opened beside the old one, which keeps its history and its vendor conversation. Nothing
clears a session in place.

The snapshots themselves (`src/checkpoints.ts`) are commits in a shadow git repository per
directory under the data directory, never the project's own. A capture takes the files the
project's git would track, with literal pathspecs, and keeps the shadow index between
captures so an unchanged file is not rehashed; the shadow repository's `info/attributes`
makes captures and restores byte-exact whatever the project's `.gitattributes` say.

`cancelParticipant`, which Esc calls for the agent on screen, stops that agent alone, from
the moment its work was accepted. Each `SessionAgent` counts its cancels (`cancelCount`), and
work accepted for it (an `Invocation`, a steer) notes the count then, so a turn still waiting
on its pre-turn checkpoint, or on the agent's previous turn, does not start once the count
has moved. The `TurnRunner` treats the stop as that participant's end: its partial reply
stays in the record and routes nothing, its peers' replies still go to whoever they mention,
and a later mention wakes it as it would any idle agent. Each agent is announced when its own
turn ends, whatever its peers are doing, unless you stopped that agent. `cancel`
stops every participant and ends the exchange; it is for the CLI's signals and for deleting
the session. Workers keep running either way.

The session's workers are the subagents its participants spawned, and they are background
tasks: nothing waits on one. A foreground spawn is the exception, whose SpawnAgent call waits
for the report (`awaitForeground`); when that wait ends first, because the owner's turn was
cancelled or it reached `TOOL_WAIT_LIMIT_MS`, a little inside the five minutes after which
both vendors give up on a tool call, the run becomes a background one. When a worker ends,
`workerFinished` steers its report into its owner's turn, or queues it for the owner, and
`drain` delivers it as soon as the owner is free, whatever its peers are doing: no turn of
its own, no compaction of its own, and no rewind or directory restore. `deliverReports` gives it
to the agent that spawned it as a message from the run, which starts that agent's turn the way
a peer's message does, one turn per owner however many of its workers ended. That entry is `hidden`: the runtimes read it in the record,
the chat shows no message for it, and the same text is set as the `output` of the SpawnAgent
call the run came from (`toolCallOf`), which is where the user reads it. The snapshot
carries a `WorkerRecord` per run, so a run still working when Sirus quits comes back
`interrupted`, a record with no agent behind it, and `appendRestoredReports` reads its
report into the owner's record at the start of the next prompt rather than starting a turn
on launch. Nothing restarts on its own. A later SendMessage reopens the worker’s saved vendor
session, including an owner-context fork, before giving it the new message. `getWorkers`, `cancelWorker`, `messageWorker` and
`dismissWorker` are what `/agents` and the worker strip call, all by id; `dispose` is asynchronous for
the workers' sake, since each one is stopped and waited for, and it first waits for any
spawn still setting up its worker. A worktree a worker changed outlives the session.
`app.tsx` calls it from `deleteSession`, which the sidebar's delete control and `ctrl+d`
reach.

`drain` is the one place what waits for an agent goes out, and it runs whenever something that
held an agent lets go of it: the agent's own turn ending (`RuntimeHost.turnEnded`), a send,
compaction or rewind ending. For each agent that is free it sends that agent's reports first,
then what was queued for it, oldest first, a turn at a time; a message waits for every agent it
goes to, and what was queued after it for any of them waits behind it, as does new input for
any of them (`canRun`). A queued prompt refused before it was accepted stays where it is, with
what was queued behind it for any of its agents, until Ctrl+Enter sends it again or `↑` takes it
back; new input goes past them both, and no tool boundary steers them in (`waiting` leaves them
out; it is the one list `drain`, `canRun` and steering read). At a tool boundary
(`toolsSettled`) an agent is steered with the text queued for it alone, up to anything that
needs a turn of its own. Ctrl+Enter (`deliverQueuedMessages` with no agent) steers the text into
the turns it is for and stops only the agents that what cannot be steered waits for.

Compaction belongs to the runtime. Each one folds its own conversation when its window
fills and reports it; `Session.compact` asks a participant's runtime (the selected one's
unless named) to do it now, once that participant is free and while its peers carry on, by
sending `/compact` as a prompt, which both vendors take as a
slash command, with whatever the user wants the summary to keep after it: Claude Code reads
those as instructions, Codex compacts without any and the command says so. What comes back
is a compaction block in that participant's record, rendered as a rule in the chat. There is
no automatic step of Sirus's own and nothing to switch off.

The status row shows the selected agent's context gauge, model and thinking level, the tab
the chat is on. The gauge warns from `CONTEXT_LOW_PERCENT` on, and a window smaller than one
already seen for the model is taken for the adapter's placeholder. What each turn used is kept on the assistant entry it
wrote (`Message.usage`), whose output count its footer shows; a participant's total, which `/status` and
`/usage` show, is the sum over its entries (`getTurnUsage`), a figure of the breakdown only
when every turn reported one.

While a turn runs, `TurnStatus` shows the current thought beside its spinner and
elapsed time; clicking the line reveals its prose. The time is the tab's agent's
own turn, from the start its reply records (`getTurnStartedAt`), so a peer that
began later counts from its own start; the phone's working pill reads the same. Thoughts stay in the stored
transcript, but `ChatMessage` excludes them from history, including completed
thought durations and restored sessions. After steering, the status follows the
assistant's continuation in the displayed history.

## Participants and runtimes

`agent.ts` is one agent in a session: its name and model, its transcript, the credential its
runtime is on, and its subagents. It asks `RuntimeHost` (built by `Session.runtimeHost`) for
everything that belongs to the session rather than the participant: the system prompt, the
MCP server entry, the permission mode, and where an escalation goes.

A runtime is one ACP session; the process behind it holds the session it was started for and
every session forked from that one. `fork` opens such a session for a worker, in the
worker's directory and on its model, with its own mode, callbacks and MCP entry, so the
worker begins with the conversation its owner has had; `steer` puts text into the prompt a
session is running, which is how a worker is sent instructions mid-task. Disposing a fork
ends that session alone, and disposing the runtime it came from takes the process and the
fork with it. `runtime/runtime.ts` is the contract, the tool-call reduction every update
goes through, and `boundRuntimes`, the seam the test suite binds scripted runtimes to so
sessions run without an agent process. `acp.ts` is the only code that speaks the wire
protocol. `launch.ts` is the per-vendor part, and the one place Sirus's three modes are
mapped onto each vendor's own mode ids (`CLAUDE_MODES`, `CODEX_MODES`): Claude through `@agentclientprotocol/claude-agent-acp` with a tool
denylist (`CLAUDE_TOOLS_OFF`, passed as `disallowedTools`) and Sirus's addendum appended to
the Claude Code preset prompt in `_meta`, Codex through `@agentclientprotocol/codex-acp` with
the addendum inline as `developer_instructions` in `CODEX_CONFIG`, which also switches
Codex's own subagents off (`multi_agent`) and `request_user_input` on in every mode.
`launchFor` is asynchronous because Claude's launch first asks which Claude Code to run
(`providers/anthropic/claude-code.ts`, below) and hands the adapter its answer as
`CLAUDE_CODE_EXECUTABLE`.
Sirus declares itself a JetBrains AIR client (`_meta.jetbrains.air` in `CLIENT_CAPABILITIES`,
with the `asyncTasks` capability only), because that is how claude-agent-acp is asked for
background-task updates. The adapter treats any client that declares the object as AIR and
sends it the AIR shape of everything else too, which is not the shape it sends other clients:
a permission request that carries only the call's id, title and arguments (the diff, the plan
and the command are in the `tool_call` sent before it), `rawInput` without a file's text, no
result text for a read or search that names a path, and the session modes' kind and a
question's custom-answer marker under `jetbrains.air`, where they are sent to no one else.
Sirus therefore reads none of the adapters' `_meta` tags to tell its modes apart, merges a
permission request into the call the runtime already holds, and reads a question's marker in
one place (`questions.ts`). A change of the adapter that moves such a shape shows up in the
tests, whose ACP stand-ins for Claude build their answers with the adapter's own code.
`Launch.session` builds what one session carries, whether it is opened by `session/new`,
`session/fork` or `session/resume`, so the vendor's extras are written once and each
session names the participant it was opened for; `forkNeedsResume` says whether the
fork must be resumed before use. Both current adapters require it: Claude reopens the
copy in the worker's directory, and Codex subscribes the fork to session updates. On both vendors a fork keeps the system prompt of the conversation
it was forked from, so the worker's own contract arrives in its first prompt instead
(`FORKED_WORKER_HANDOVER` in `prompt.ts`). Adding a vendor starts with a launch spec and a
catalog row; Providers below lists the rest.

Each vendor runs as it would in its own terminal, with its own instruction files, settings,
skills, plugins, hooks and commands; Sirus switches off only what it has to, and adds only
the other vendor's skills. On Claude that is `CLAUDE_TOOLS_OFF`, the tools that hand work to Claude's own
agents or start turns Sirus never asked for, and `CLAUDE_SKILLS_OFF`, the bundled skills
built on them, switched off through `settings.skillOverrides`; on Codex, `multi_agent`.
`agentsPointer` adds one thing to Claude's prompt: when the session's directory and its
parents up to the git root hold an `AGENTS.md` and no `CLAUDE.md`, `.claude/CLAUDE.md` or
`CLAUDE.local.md`, it names those files and tells Claude to follow them. It is computed from
`SessionSpec.directory`, so a worker with a runtime of its own gets one for its worktree,
while a fork keeps its owner's prompt, as above. When a credential points `CODEX_HOME` at a
profile of Sirus's own, `linkCodexSkills` links the user's `~/.codex/skills` into it.
`runtime/skills.ts` hands each vendor the skills the other has and it lacks, the user's, the
project's and those of third-party plugins the user enabled, linked from `shared-skills/`
under the data directory: Claude gets them as local plugins (`claudeSkillPlugins`), Codex as
additional directories (`codexSkillDirectories`), and neither vendor's own folders change.
The bridge reads `SKILL.md` metadata only from regular files, through an opened descriptor,
and skips files larger than 1 MiB. Skill symlinks retain their existing behavior.

The vendors' own commands, skills included, are what each runtime reports in
`available_commands_update` (`runtime/commands.ts`); the last list per vendor and directory
is kept on disk. The `/` menu shows those of every vendor a participant runs on after Sirus's
commands, tagged "(claude)" or "(codex)", the selected agent's vendor first; one whose
name a Sirus command or an earlier vendor already has is listed and reached with the
vendor's prefix, `/claude:agents` or `/codex:status` (`vendorCommandNames`). `submit`
sends such a line as a prompt to the selected agent when it is on that vendor, else to one
that is (`participantOn`), and `TurnRunner` puts it in
that vendor's words (`nativePrompt`): the prefix goes, and a Codex skill reads `$name`. A
command that only reports and takes no arguments (`isReportingCommand`: Claude's `/context`,
Codex's `/status`) is not sent at all: `SessionAgent.runAside` runs it on a throwaway fork of
the participant's runtime, or on a fresh runtime while the vendor holds no conversation yet,
and the session says what it printed in the conversation (`Session.say`), which the chat shows as
a panel, so it leaves no turn, no checkpoint and nothing in any record. The entry point accepts only the vendor's known reporting commands without
arguments. These sessions receive no Sirus MCP endpoint and an empty native tool list;
permissions and questions are declined. A cold report tries the configured credentials in
order, while a live fork uses its owner's actual credential. `/mcp` distinguishes the
participant's reported connections from those of this restricted reporting session.
Sirus has no `/init` or `/review` of its own: Claude's `/init` and Codex's `/review` are the
vendors' commands like any other, and a name the participant's vendor does not offer reaches
it as the text typed. Claude reads a slash command only from the prompt's last text
block, so a cold runtime seeded with its record gets that record as a block of its own
ahead of the command (`PromptInput.context`), and every prompt sends its images before its
text.

Delegation is the participant's own: `spawnSubagent` settles the worker's model (the
session's fixed subagent model, else the one the spawn named, else its agent definition's,
else the owner's) and thinking level (the spawn's, else the definition's, else the owner's),
has `worktree.ts` cut it a checkout when the spawn asked for one, and returns as soon as the
run is under way. Until then the spawn is in
`settingUp`, and the session counts it as a working worker, so a chat rewind is refused and
`dispose` waits for it. `createSubagent` builds the worker as a
`SessionAgent` of its own under `host.forWorker(id, directory)`, with the subagent contract
and none of the delegation tools. A worker started from its owner's conversation has
`forkFrom` start its first runtime as a fork of the owner's, falling back to a fresh runtime
seeded with the owner's record as text when there is nothing to fork or the vendor refuses.
The spawning call's abort signal covers checkout creation and fork setup. Cancellation
before start cleans up an unused checkout and any late fork; after start, the worker has
its own lifetime. A foreground result that cannot reach its cancelled call is delivered
through the background report path.

Runtimes stay warm between turns. Each participant and worker snapshot carries a
`nativeSession`: vendor, vendor session id, original session directory, credential source
id, profile home and a hash of Sirus's system prompt. After restart or process loss,
including a stuck cancel or the automatic crash retry, the next turn reopens that session.
The saved credential is tried first. A fallback credential can reuse the session when it
uses the same profile home; a different home starts fresh. Claude looks up its transcript
in the original directory; Codex resumes its thread log. `acp.ts` prefers `session/resume`
and uses `session/load` only when resume is not advertised, suppressing replayed transcript
updates while preserving live session configuration and recovered background tasks.

A failed request reaches `turnFailure` (`runtime/errors.ts`) as a `VendorError` carrying the
vendor's sentence and the category its adapter gave: claude-agent-acp's `errorKind`,
codex-acp's `codexErrorInfo`, its process-exit code 1001, or ACP's auth-required code. The
category decides whether the turn hit a limit, lost its login or lost its adapter (retried
once, like an `AdapterLostError`); a failure with no category is read from its words, which
is how a Claude CLI that exits under a live adapter counts as a crash. Anything else is
shown in the vendor's own words, or Sirus's when Sirus failed the turn; only the refusal
stop reason reads as a refusal.

An incompatible model switch or a system-prompt change discards the native handle and
starts fresh with the bounded text recap; a fork, a rewind, `/new` and `/clear` never carry
one over, so their sessions start fresh too. Prompt hashes catch changes across
app restarts too. Missing sessions, directories, credentials or profile homes, and vendor
resume refusals, produce a brief notice and use the same recap fallback. A cancelled
startup keeps an existing handle for the next attempt. A turn that is cancelled or fails
marks the tool calls it left open as failed, since nothing more will be heard of them; a
cancelled one marks them cancelled. A snapshot restores an open call as cancelled.

A participant keeps the time its runtime last reported anything (`quietFor`), not counting
time spent waiting on the user's approval or inside a tool call that is still running. After
a minute of silence the turn status line says so. A worker, which nobody is watching, is stopped after 15 minutes of it, and its
report says why.

## Providers

Reduced to credentials: nothing here knows a wire protocol or runs a turn.

- `catalog.ts`: vendor and model definitions, plus the cached model lists and runtime facts. `MODELS` (id, vendor, and the profile the router reads) and
  `VENDOR_INFO` (the one name the user reads and types for each vendor, Claude and Codex,
  over a stored key that stays `claude` and `gpt`; the API-key environment variable Sirus
  reads, the one the vendor's harness reads, the credentials a subscription child must not
  inherit, the profile directory variable, the allowance window). Consumers import model
  facts straight from here, including what the vendors listed and what a runtime showed
  about its model: the efforts it offers, which `/thinking` offers, the one the vendor picks
  when nobody sets one, and the largest window it reported, which keeps the gauge from
  reading a placeholder. An agent with no thinking level of its own never sets the vendor's
  effort, so it runs at its model's default, and `/thinking default` puts it back there.
  The lists and facts share `listed-models.json` with every other window through
  `cachedJsonFile`: a read parses the file again once its revision moves, and a write
  changes one vendor's list or one model's facts in the file as it stands. Each list keeps
  the time it was reported and the time discovery last asked for it, and `discovery.ts`
  asks a signed-in vendor again when its list is missing, or when both times are a day
  old, so a refresh that fails waits a day in every window like one that answered. Only a
  vendor with no list is retried sooner, after a short capped backoff. A vendor with a
  runtime running or opening in the process is left to it, since that reports the list.
- `sources.ts`: a vendor's credentials, API keys and subscription profiles, in priority
  order, persisted through settings. The head of the list is the preferred one.
  `onProviderChange` is how the sidebar hears that a credential or the one in use changed.
- `profiles.ts`: a credential as the environment an agent process gets.
  `sourceEnvironment` is the whole of it: an API key under the name the vendor's harness
  reads, or a subscription pointed at its own profile directory, with the vendor's other
  credentials scrubbed either way. Codex ignores a key in the environment while a ChatGPT
  login sits in its home, so a Codex API key also gets a home of its own under `api/`, and
  the launch logs the adapter in there with the key.
- `provider.ts`: one vendor composed from the above, plus which credential each runtime is
  on, which is the row the sidebar shows.
- `index.ts`: the registry. `providerFor`, `allProviders`, `servedModel`, `servesModel`,
  `servableModelIds`, and the one rule for which models can be chosen to run:
  `isSignedIn`, `runnableModelIds` (the listed ids of vendors the user is signed in to,
  which the `/model` menu, a typed name and SpawnAgent's model list all offer) and
  `requireRunnableModel` (which refuses a model of a vendor that is not signed in, and
  returns the spelling to hold). Signing out does not make a model unknown: a restored
  agent keeps its model, and its turn says to sign in (`notSignedInMessage`).
- `anthropic/claude-code.ts`: the one place that decides which Claude Code Sirus runs. The
  Agent SDK ships a copy and records its release (`claudeCodeVersion`), so Sirus works with
  none installed; but an installed Claude Code updates itself past that, and the models it
  offers come with its release. So the choice is: `CLAUDE_CODE_EXECUTABLE` if the user set
  it, else the first installed Claude Code (on the PATH, `~/.local/bin/claude`,
  `~/.claude/local/claude`) whose `--version` is the same as the SDK's or newer, else the
  SDK's own copy, which is never run to find out its release and is never taken for an
  installed one. What each installed copy reported is kept for the life of the process
  under its real path, modification time and size, and launches that start together
  share one `--version`. The launch spec (`CLAUDE_CODE_EXECUTABLE` for the adapter),
  `login.ts`, `anthropic/claude-account.ts` (`pathToClaudeCodeExecutable`) and the
  doctor all take the answer from here, so the Claude Code that signs in is the one that
  runs. Codex has no such rule yet.
- `login.ts`, `usage.ts`, and the two account helpers: sign-in and allowance, which ACP
  carries nothing of. `anthropic/claude-account.ts` asks the Agent SDK for usage on a query
  that never receives a prompt, the one place that still imports it.
  `openai/codex-account.ts` runs `codex app-server` for one account request at a time over
  a small JSON-RPC client.

A model a vendor lists needs nothing here to be chosen and run; a row in `MODELS` only
profiles it.

Vendors rename their aliases between releases (Claude Code's `opus[1m]` became `opus`), so
a model id that was saved, typed or configured is never compared with the list by spelling.
`modelNamed` is the one rule for which listed id a reference means: the id in any case, or
the one listed id that differs only by its `[…]` qualifier, in either direction. Typed
references (`/model`, `@name model`) take only what the vendors list; `resolveModel` adds
the ids `MODELS` profiles, for models that were saved. A session agent and a session's
subagent model keep the id as it was given and read it through `listedSpelling`, so the
runtime is asked for, and the session file holds, the spelling the vendors list now, even
when the list changes while Sirus runs. What resolves to nothing is kept as saved, never
swapped for another vendor's, and said so (`Session`'s opening notice, `UnavailableModelError`
on a turn). It is judged gone only once some vendor has listed and every vendor the user is
signed in to has (`isGoneModel`): until then it may be one a signed-in vendor has still to name.

There is no built-in model. `startingModelOf` in `providers/index.ts` is the one rule for the
model a new session starts on (the draft, `--print` without `--model`, and `new Session()`):
the saved default (`sirusModel`) while the user can run it, else `runnableModelIds()[0]`,
the first model of the first signed-in vendor in `VENDORS` order, in the vendor's own order,
which puts the model it recommends first. With no vendor signed in it is the empty string:
the agent has no model, the terminal and the phone show none, and a prompt is refused before
it enters the conversation with `noModelMessage`, which names the vendors still to list and,
where discovery's last probe failed, why. `startingNotice` is the notice for a saved default
that has gone. A session made without a model does not copy the rule's answer: its default
agent reads `startingModelOf()` each time its model is asked for (`SessionAgent.model`), so a
draft follows the saved default, sign-ins and sign-outs and the vendors' lists, and has no
model after the last sign-out as a fresh start would. `/model` for `@sirus` on an empty
session saves the default, which the session goes on following. A model an empty session
holds instead (the conversation's, which `/new`, `/clear` and a rewind to before the first
prompt keep; one `--model` gives for the run, which saves no default) gives way to
`startingModelOf()` while its vendor is signed out, and is back with the sign-in. So an empty
session's default agent is never on a model of a vendor signed out, however the window got
there. The rule is the default agent's alone: another participant, and the subagent model the
session pins, keep the model they were given while its vendor is signed out. The
session's first prompt makes the model it runs on the agent's own, before its entry lands, so
a conversation stays on the model it began on. A prompt for an agent with no model, or on a
model of a vendor that is not signed in, is refused before it enters the conversation
(`signInRefusal`). While anyone watches a session, a sign-in change is a change to it while
it is empty or follows, so the terminal and the phone redraw it. `/model` for `@sirus` on
an empty session is the one writer of `sirusModel`; a source list that loses its vendor's last
credential clears it when it names that vendor's model, so the saved default is always runnable
or absent.

The permission mode and the thinking level follow the model's rule. `keepAsDefault` in
`commands/agents/behavior.ts` is where it lives: `/permissions` (and Shift+Tab, which sends
it), and `/thinking` or `/model`'s level for `@sirus`, save the choice as `permissionMode` or
`thinkingLevel` in `settings.json` when the session is empty, and change only that session
once it has begun. A new session reads both through `loadSessionDefaults` when it is made, and
an agent added to any session starts at the saved level as it is then (`ParticipantRoster.add`).
As the draft follows the saved model, it follows these while it is empty
(`Session.followSessionDefaults`, which the window's refresh calls, so another window's choice
reaches it within a look); a choice on an empty session is saved and followed again, and a mode
given for the run (`--permission-mode`) or carried from a conversation by `/new` is its own.

To add a vendor: a `VENDOR_TABLE` row, a
launch spec in `LAUNCHES` in `runtime/launch.ts`, its effort option in `EFFORT_OPTION_IDS`
in `runtime/acp.ts`, a row in `providers/index.ts`, the exhaustive `switch` statements in
`login.ts` and `usage.ts`, and the vendor enums in `persistence/settings.ts` and
`persistence/subscriptionLimits.ts`. Every one of those is a compile error until it is done,
so nothing fails silently.

## Tools and permissions

The vendors run their own file, shell, search and web tools, so what is left in
`tools/index.ts` is what only Sirus can do: memory and delegation. A `Tool` is a plain
object: name, description, argument schema, optional `audience` and `requires`, `label`
(how a call reads in the chat and on an approval prompt, since the vendors know it only by
its MCP name) and `run`.
Adding a tool is one entry in one family file.

`tools/server.ts` is the one MCP server inside the Sirus process, on loopback at an
ephemeral port. Every session a participant's or a worker's runtime opens lists it with a
per-session bearer token and the requester's name in the headers, so one server serves
every participant of every session and a call knows who made it. The requester is the
participant's name, or `workerRequester(id)` for a worker, which gets the subagent audience
and no delegation port. A session joins the server in `Session.mcpServerEntry`, when a
runtime first asks for its entry, rather than when it is made, so a draft nobody sent to is
never held in the server's map. Claude Code and Codex read the tool list once, when a
runtime starts, and the server never says it changed, so what is listed depends only on the
caller's audience: the memory tools are listed whether memory is on or off, and the server
refuses each memory call while it is off. `/memory on` and `off` take effect on the next
call, the system prompt carries the memory instructions either way, and the switch changes
nothing a runtime was started with, so no agent loses its vendor session to it. `agents.ts`
holds the delegation tools, SpawnAgent, CheckAgent, SendMessage, WaitAgent, CancelAgent and
ListAgents, whose `audience` hides them from a worker, so a subagent cannot spawn one.
`tools/calls.ts` reads a vendor's report of a call back into the Sirus tool it ran and its
arguments (Claude's `mcp__sirus__SaveMemory` with the arguments as they are, codex-acp's
`mcp.sirus.SaveMemory` with them wrapped in the server and tool), and the SpawnAgent row, a
call's label and a worker's report all ask it. The runs themselves live in
`tools/subagents/`: `index.ts` (the `WorkerRecord` the snapshot keeps, and the process-wide
index of runs the chat, the strip, the notifications and the rewind interlock read),
`run.ts` (lifecycle: start, check, steer, cancel, and the report handed to the owner at the
end), `report.ts` (everything a run says about itself, to the model that asked and in that
report), `worktree.ts` (the checkout a spawn with `isolation: "worktree"` gets under the
data directory, cut from the project's HEAD onto `sirus/<id>`, removed with its branch when
the run ends having changed nothing, and kept with its branch otherwise). Branch cleanup
deletes the ref only if it still points at the original commit. Only a directory outside a
repository falls back to running in place; an unborn repository or a Git inspection or
creation error fails the spawn. Rewind interlocks identify directories by their real path
so sessions and in-place workers reached through symlinks still share the same guard.

Permissions are the vendor's. `policy.ts` holds the vocabulary of the three modes;
`runtime/launch.ts` lists each vendor's own id for them (Claude's `default`, `auto` and
`bypassPermissions`; Codex's `read-only`, `agent` and `agent-full-access`), which
`session/set_mode` sends and which a mode the vendor reports is read back through. Ids
rather than the `_meta.kind` tags the adapters also put on their modes, which are the
adapters' own and moved in claude-agent-acp 0.82. A mode the session does not list is not
sent, and a vendor mode that is none of the three (Claude's plan or accept-edits) is not the
session's: the runtime reports the mode it is on (`Runtime.mode`), and the agent shows a
notice when that is not the one asked for, at startup as well as after a switch or a switch
the vendor made itself. In `ask` the vendor asks about
every action that is not a read, in `auto` its own reviewer escalates only what it judges
unsafe, in `bypass` nothing is asked. `approvals.ts` is the queue for what does get
escalated: the prompt renders from the runtime's tool call and nothing else, that being the
request's fields laid over the call the vendor reported before asking (`acp.ts` merges them,
since the protocol's request is a partial update), and the answer is one
of the vendor's own options, so "allow for this session" is the vendor's allow-always and
Sirus keeps no allowance of its own. What the user decided stays on the call itself: the
ACP client marks one they declined, and the transcript keeps saying so after a restart. There is no `permissions/index.ts`: every import names
the file that defines the symbol.

Questions are the vendors' too: Claude's AskUserQuestion (which `CLAUDE_TOOLS_OFF` leaves
on) and Codex's request_user_input (on in every mode through
`default_mode_request_user_input`), and any form an MCP server raises through either. Both
adapters send them as ACP form elicitations, which Sirus advertises; codex-acp still sends
tool approvals as permission requests. `questions.ts` reads the form into fields, folding
each question's free-text field (marked in its `_meta` by either adapter, in the one place
`otherFieldOf` reads it) into it as "Other", queues it in its own `userRequestQueue`, and answers with the form's content; the
chat shows a session's questions only once none of its approvals is waiting. A subagent's
question is declined at once. `frontend/chat/QuestionCard.tsx` asks it one field at a time
in the same `FramedCard` the approval prompt uses; time spent waiting on either is not
silence to the watchdog.

## Persistence

`src/dataDirectory.ts` is a leaf, and `persistence/atomicJson.ts` reads and writes Sirus's
JSON files: a write lands whole or not at all, and a failure is `false` rather than a throw.
There is no index module; callers import `settings.ts`, `sessions.ts`,
`sessionOwners.ts`, `subscriptionLimits.ts` and `promptHistory.ts` directly. `settings.ts` exposes
`openSettings()` with typed `get`/`set` over one `SettingsShape`. Each section of the file is
validated on its own: one this build cannot read falls back to its default alone and is
left as found by writes to the others, and unknown keys survive a write. A new setting is
four entries in that one file (schema field, shape field, default, codec) and a missing one
is a compile error. A settings file that is not valid JSON, or not version 1, is renamed
aside to `<file>.unreadable-<ms>` before anything is written over it. `sessions.ts` keeps
each session in a file of its own under `sessions/`, with `index.json` for their order and
the selected one, and reads and writes plain `SessionSnapshot` values, normalising files
written by older builds, tool calls and compaction records included; `Session.fromSnapshot`
is the only way a `Session` is rebuilt. The single `sessions.json` older builds kept is
migrated once, each session validated on its own and its file created with a hard link
only where none exists yet; a record this build cannot read is published as it was, as its
session's file, and one `sessions.json` that cannot be read or parsed at all is left where
it is, with a notice said again only once the file changes. A session file is never moved
or hidden because this build cannot make a session of it, whether it could not be read
(`readJsonFile` tells that from a file that is missing or malformed, with what the system
said) or holds what is not a session this build knows, a hand edit gone wrong or a newer
build's: it is listed in the sidebar and the resume picker under what can be told of it (its
name where the file still says it, else the file's name; its project where the file says
which, else none, never the one Sirus was started in) with a `✕`, as a `SavedSession`
whose `getProblem` gives the file and what went wrong in plain words, and no notice is said
for it. A file with no messages is not listed, as an empty session is not kept. Selecting it shows `frontend/UnreadableSession.tsx` in place of the conversation:
the file's full path, what went wrong, and what can be done (mend or delete the file, or
delete the session from the sidebar), with no input bar. It is never written over, since
nothing is held for it and a save reads the file on disk first each time and refuses one it
cannot make a session of; deleting it needs nothing read from it; and once it can be read,
the refresh lists it as any other session and opens it if it is on screen. The window
keeps one thing on screen (`screen` in `app.tsx`): a session, or the id of such a listing,
looked up in the list, so there is no second copy to keep in step. `--continue`
(`resolveResumeSelection`, for the window and `--print` alike) passes over one for the latest
it can open; `--resume` finds one by id or name as it finds any other, and `--print` says why
it cannot resume it. A file the refresh cannot look at (`fileRevision` fails on it alone) is
at a revision nobody knows: that session is left listed as it was, and the rest of the look
goes on. The same goes for `index.json` and `settings.json`, which are not
written over after a failed read.
`app.tsx` schedules a save 500 ms after the first change, coalesces changes while that
timer is pending, and saves synchronously on exit (quitting, and SIGHUP or SIGTERM, which
Ink's exit hook turns into the same unmount). Every write and every read of a session
file has a revision (inode, mtime and size): `saveSessionSnapshot` returns the revision of
the file it published, taken before the rename, or why it wrote nothing (`SaveRefusal`), and
the loaders return the revision each snapshot was read at, taken before the read.
`persistence/sessionSaves.ts` keeps the latest of either for each session the window holds,
with what it last saved of it, and is the one way the window saves: a save first checks that
the file is still at that revision, so nothing written outside the window is replaced, and
answers with what came of it (saved, unchanged, removed, taken, changed outside, or refused
for a reason that may pass), which `app.tsx` turns into what the person is told.
`index.json`, the order of the sessions, is written only when which sessions the window
holds changes. The 1.5 s refresh reads no
session to find out what changed: `loadSessionRevisions` stats the session files, and only a
listed file whose revision moved is read again, one listed as unable to be opened included
(see Session ownership below). Snapshots are
never compared with each other: reading a file normalises it, so a
snapshot and its own saved copy serialise differently. Deleting a session first writes a
durable tombstone; saves check it before and after publishing, and reads and legacy
migration respect it, so stale windows cannot resurrect a deleted session.
`promptHistory.ts` reads backward in chunks until it has the newest 1,000 valid prompt
records.
Nothing under `persistence/` imports runtime code: its value imports from outside the folder
are the zero-dependency `agent_runtime/types.ts`, `src/dataDirectory.ts` and, in
`sessions.ts`, `isCheckpointId` from `src/checkpoints.ts`; its imports of `Session` and
`WorkerRecord` are type-only.

### Session ownership

Several windows (processes) share one data directory, and a session is changed by one of
them at a time: the one that owns it. `persistence/sessionOwners.ts` keeps the claims. A
claim is a file in `owners/` named `<session id>.<generation>`, holding the owner's pid and
the moment its process started (`persistence/processStart.ts`); a pid alone would be
mistaken for whatever process is handed the number after a crash. The start is read the same
way by every window whatever its time zone or clock: `ps` is asked in UTC, and on Linux the
tick count in `/proc/<pid>/stat` is used with the boot id, since `ps` derives its date from
the wall clock and a stepped clock would move it. A window claims a session by creating the
file for the generation after the newest it sees, with a hard link from a finished temporary
file (`createJson`, the same create-if-absent step migration uses). Of any number of windows
doing that at once exactly one gets the file, and the rest look again and find its claim; a
session is claimed at most once at a time whether it was free, released or left by a dead
owner, because taking a dead owner's claim is a new generation, never a removal that two
windows could both do. Letting go writes over the window's own claim, in one step (a
rename), with a file that names nobody, so the generation stays taken and the newest claim
is always one file: a window that looked before the claim was made and wants its generation
finds it taken and looks again, and a session nobody has leaves one file behind. A dead
owner is one whose pid is gone, is a zombie, or started at another time than the claim says;
a pid in use that cannot be described counts as running, because failing to look (`ps`
missing, or given up on after a second) is not evidence of a crash, and for the same reason
a claim file that cannot be read counts as held by a window nobody can check on (unless it
is the very claim this window made, which it knows by its generation). An `owners/` that is
there and cannot be listed says nothing either: `claimSession` and `foreignOwner` answer
`'unreadable'` and `foreignOwners` null, so the session is neither taken nor treated as
free. `claimSession` answers the same when its claim finds the generation it wanted taken
twice though the listing shows no such claim, since what it lists is then not what is there. Opening, renaming and deleting it are refused with a notice, a save waits for the
session's next change, and `saveSessionSnapshot` and `deleteSessionSnapshot` refuse; the
refresh skips a look at which `owners/` or `sessions/` could not be listed, or a session
file in it could not be looked at, with a notice, rather than taking it to mean that nobody
owns anything or that every session was deleted. Whether a held session was removed outside
the window is read from the disk each time, never remembered from an earlier look, and a
file that could not be looked at (`fileRevision` answers `UNREADABLE`, where only a missing
file is null) is not taken for a removed one: a save waits for the session's next change,
and taking the session fails without forgetting its claims. What a look found is
remembered by pid and start: an owner found gone stays gone, and the refresh checks one found
running from then on with a signal alone, so it describes each owner once rather than every
1.5 s, and it asks `ps` without holding up the window (`foreignOwnersInBackground`), so a
`ps` that hangs, and is asked again at each look since a failed look is not remembered,
costs the window nothing. The refresh reads the newest claim of every session, but a
release only once: it is never written again, only removed. It needs no `ps` for itself
either: where its own start is not known yet it goes by its pid, since a claim that names
its pid with another start is a dead process's. A pid that answers a signal may by then be a zombie or another process, so claiming a
session and refusing a save describe the owner afresh, and the refresh goes by what they
find; until something does, a window that died and was not collected, or whose pid was
handed on between two looks, still shows as the owner in the list and the view on screen,
and opening the session again frees it. An owner whose start is unknown is never
remembered, since its pid alone would stand for every process that ever has the number.
Deleting a session removes its claim files, and the older claims of a
session are removed when a newer one is made; the temporary file of a process that died
between writing and linking is swept by the next claim (`removeAbandonedTemporaries`, which
recognises it by the pid in its name, as it does the ones session saves leave). Where
`owners/` will not take a claim (no hard links, or not writable), a window holds what it
claims in memory only, as before ownership existed, and says so on a line of its own that no
other notice replaces, for as long as it is so (`watchClaimsKept`): the next claim the disk
takes ends it, since one that failed, on a full disk say, says nothing of the next. `--print`
says it once on stderr. The revision check before each save is then all that keeps one
window from saving over another's changes.

A window that stops between looking and creating, for long enough that other windows claim
the session and remove the claims below theirs, can still create the generation it wanted,
since that file is gone by then. A claim is therefore held only once the window has looked
again and found nothing newer; otherwise it removes its file and starts over. So that this
stays rare, nothing that can take long sits between a look and what is done on it: a window
reads its own identity (which can spawn `ps`) before it looks, and after asking whether an
owner is still running (which can too) it looks again before it creates.

What the protocol cannot rule out is a window that another window judged dead when it was
not. The owner therefore checks before each save that its claim is
still the newest (it claims again, which is also how a window finds out), and the refresh
checks every session the window holds against the claims other windows have: a session
that turns out to be another window's is no longer saved or run here, the person is told,
and it is shown as any other window's session (below). The refresh's look only says which
sessions to ask about, since it read the claims before `ps` answered and the window may have
claimed one since: each is claimed again at that moment, as before a save, and let go of
only where that finds another running window has it. The look decides nothing else that
changes what the window holds; the marks, and which view on screen to follow or take over,
are what it is for, and taking a view over is itself a claim made then. A session that still shows as owned
by a window that is not running (a pid that the system handed to a new process that started
in the same second, say), or by a claim file that cannot be read, is freed the same way: by
deleting its files, `owners/<session id>.*`, from the data directory; the id is
percent-encoded in the names, and nothing else needs touching.

`app.tsx` holds a whole `Session` for the sessions the window owns, for the sessions begun
here that have not been saved yet, and for the view on screen (below); every other session
is a listing. A session belongs to the window that opens it, and that window keeps it until
it exits: switching to another session or leaving one idle does not let go of it. A window
opens a session when it is selected, resumed at startup (`--continue`, `--resume`), opened for
the phone, or taken over (below). Whatever is to be done to
a saved session starts the same way, with `takeSession` in `persistence/sessions.ts`: claim,
then read the file, and go on only from what was read, which is what the previous owner last
saved; no object read before the claim is ever made editable. Opening (`open`), startup,
renaming a listed session and `--print` all take it so, and deleting one claims it first. A
session started from the draft or forked (`openSession` in `windowFor`) has no file another window could open,
and is claimed by its first save (every save claims first), so one that never has anything
to save leaves no claim. Renaming a session in the sidebar does not open it: a session
nobody has is claimed only while it is read, renamed and saved, and let go of at once
(`renameSession`), so it stays nobody's and nothing of it is built, run or served here; a
rename or a delete asked for while the session is being opened waits for the open
(`openSettled`), which would otherwise hold the session again after it. When
the window finds that a session on screen was changed or taken outside it, it lets go and
opens it again; the notice says it was read again when the window holds it after that, and
that it stopped saving it when another window does. The claims go after the window's final
saves on exit, and a window that is killed leaves them for the others to see as dead.
`sessionOwners` keeps the record of the claims the window has made, for letting go of them
on exit; the workspace keeps the sessions it holds.

Every other saved session is a `SavedSession` in the sidebar and the resume picker: its name,
directory and last activity as its file has them, and the revision they were read at. The
refresh lists the directory by revision and reads again only a file that changed, keeping the
list's order, and reads which sessions other running windows own, which the sidebar marks
with `◐`, all but those the window holds when the look is done. What goes on in a session is shown only where it is held: a listed session has no
spinner or unread mark, since a session nobody holds is not running and one another window
holds says so with its mark. The phone, notifications and `keepAwake` are handed the
sessions the window holds and the draft, so the phone never reaches a session through two
windows, and `keepAwake` is one watcher handed the current list, so opening a session does
not restart the `caffeinate` a working one needs. The phone is also handed the listed
sessions serving `/rc` that no running window holds, which it lists as idle; the phone
reaching one has the window open it on the spot (`open` with nothing put on screen), a claim
and a read like any other, and it runs there from then on. So a session serving `/rc` is out
of the phone's reach only while no Sirus window runs, and nothing claims one at startup: the
first window the phone reaches it through opens it, and another window lists it no longer
once its refresh finds it owned. Only one window is handed them: the one holding the phone's
claim (`PHONE_SERVER` in `sessionOwners`), a claim like a session's but of no session: a
symbol rather than an id, in a file named `@phone-server.<generation>`, which no session's
percent-encoded id can be. A window makes it while there are such sessions and no other running window has it,
and lets go of it once there are none; a claim the disk would not take, held in memory only,
does not count, since every window could hold one (`claimPhoneServer`). The refresh reads
another window's phone claim apart from the sessions windows own (`foreignOwners`).
So however many windows run, each such session is listed once and one window listens for
it; when that window goes, the next refresh elsewhere takes the claim over. While a window
serves them, `keepAwake` keeps the Mac awake for them as for a session it holds with `/rc`
on. A window still serves the `/rc` sessions it holds itself.

A session another window owns is not claimed when it is selected. It is shown as a view: a
`Session` built from its file, read live (its open tool calls are shown as still going,
since the owner is running them), which is not among the sessions the window holds and so
is never saved, run, served or kept awake for. The input bar is replaced by
`chat/ReadOnlyBar.tsx`; ←/→ and the agent tabs move the view's own place in it, which is this
window's alone. When the file's revision moves and its owner is still running, the refresh
reads the file once, live, for both the list and the view, and builds the view again from
that without claiming anything; the new view keeps the reader's agent tab and scroll
position, and every message that did not change is the same object as before, so only the
rows the owner changed are drawn again (`keepingUnchanged`). A view is disposed once it is
off screen. When
the owner has exited or died, the next look takes the session on screen over by opening it,
which reads it again as nobody's running session, with its open tool calls ended; a session
off screen whose owner has gone is only listed without its mark until it is opened. Renaming
or deleting a session another window owns is refused in the sidebar, and again by the claim
that deleting or renaming a listed session starts with. `saveSessionSnapshot` and
`deleteSessionSnapshot` refuse a session another running window owns whatever the caller
believes, and `--print` takes the session it resumes as a window does, refuses one another
window owns, and says so when it is no longer on disk.

Two `Session` objects for one id never live at once: a view gives way to the session opened
from the same file only after it has been disposed (`retire` and `settled` in `app.tsx`),
since disposal unregisters the id's tool server binding and workers. A window that opens
many sessions holds them all, as it did before ownership existed; a held session off screen
keeps its runtimes and whatever it has running, as a session switched away from always
has.

Not covered: a worker still running in the owning window shows as interrupted in another
window's view.

## Commands

A command is a `CommandSpec` with `run(args, context)` where `context` is
`{ session: CommandSession, signal, notify }` plus opt-in capabilities (`QuitsApp`, and the
session manager's `newSession`, `openSession`, `resumeSession`, `deleteSession` and `confirm`).
`CommandSession` is the structural subset of `Session` that commands use, so
the command layer never depends on the class. The registry array fixes the user-visible
order. See `src/commands/README.md` for the file-layout rule.

Commands have no device of their own. `submit` in `src/input.ts` is the one entry point for a
line typed into an agent's conversation, from the terminal, the phone or `sirus -p`: it reads
the line's commands (`splitPrompt`), runs each as a task of the session (`Session.runTask`)
and sends or queues what is left for the agents. A task is the session's whoever typed it and
whether or not they stay: it holds what its `waitsFor` says (the agent it is for, the one its
first argument names with @ or the tab it was typed on; every agent, for `/rewind`, `/fork`,
`/new`, `/clear`, `/delete`, `/quit` and `/exit`; or nothing, for the commands that only read or set what a turn
under way does not mind), what is sent to that meanwhile waits for it, and Stop or Esc on its
agent ends it as they end a turn. A command whose agent is busy, or has something queued
already, waits in that agent's queue,
and the session's `drain` runs it when its turn comes, whether or not any frontend shows the
session; a command's picker opens at once whatever the agents are doing, since it only reads,
and what is chosen in it waits its turn. What a command needs of the user (its picker, the one
value an item needs, a confirmation) is asked as a question of the session
(`askQuestion` in `permissions/questions.ts`, with `prompt` saying which), so whichever device
shows the session answers it: the terminal draws it as the command's menu, entry or
confirmation, the phone as a question. Which requests mark an agent and its session as
needing the user (the `!` on its tab, the sidebar's and the phone's marks, the status line,
notifications) is one rule, `needsUser` and `requestsNeedingUser` in the same file: every
approval and every question an agent asks, and a command's question only when work that
waited in the queue asks it (`deferred`, set by `queueCommand`; one Ctrl+Enter sent with nothing
queued before it has not waited), since the user may be anywhere by then. A command's question asked at once answers what the user just typed and is
in front of them already. What a command comes to, the session says in the
conversation it was typed in (`Session.say`), for every device to show. Only what a single
window can do (open, resume or delete a session, quit) is the window's, passed to `submit`
as `WindowCapabilities`; the phone and `--print` pass none. `app.tsx` makes all of them in
one place (`windowFor`), for the session the command was typed in: a command that runs
once the user has left that session neither opens a new session or the search nor quits,
and says why, and a fork it makes is kept without being put on screen.

`/agents` is the user's side of the workers: `agents/behavior.ts` lists the session's runs,
shows one's record as a panel, cancels it, dismisses its line, or sends it a message. That
message is the one thing a menu cannot supply, so its entry carries `input`, which hands the
input bar over to its entry prompt and sends what the user types as the command's last
argument. The worker strip above the status row (`frontend/chat/WorkerStrip.tsx`) reads the
run index directly rather than waiting for the session to hand it an array, since runs are
mutated in place. It is one line: of the selected agent's runs, the one with the freshest
`updatedAt` of those working or finished within the last second, with a counter for the rest. `↓` from the input bar hands
it the keyboard against a list frozen as focus arrives, so nothing moves under the user, and
`enter` sends `/agents <id>` down the path typing it takes; the ordering is the strip's own,
while `/agents` keeps listing every run nobody has dismissed. A worker goes by the name its owner gave it (`workerName`), or its id when it has none, in
all of these and on its approval prompts. Names are unique per owner, so what names a worker to the user
adds the owner, `review (@peer)` (`workerLabel`; `describeRequester` is the one place a prompt reads it
from, for the TUI's cards, notifications and the phone's requests alike). Which worker a typed id or name
means is decided by `resolveSubagent` in `tools/subagents/index.ts`, for `/agents` and for an agent's
CheckAgent, SendMessage, WaitAgent and CancelAgent alike: an id always works, a name means the acting
agent's own worker of that name first (the tab `/agents` is typed on, the calling agent for a tool) and
otherwise the one other worker of that name, and several candidates are refused for the id to settle. The
commands and the phone pass the tab's participant (`context.participant`, and the menu's fourth argument);
a tool can reach only its caller's workers, so its name is never another agent's; the session's own
worker methods take ids only. In the history, `ChatMessage.tsx` lets the
SpawnAgent row follow the run it started and keeps it out of the groups of ordinary calls. The
row is laid out like Claude Code's Agent row: the worker and its task, then how the run stands
(`runSummary`, "Working (2 tool uses) · Read greet.ts" with the latest call, then "Done (3
tool uses · 24k tokens · 16s)"). Like every tool row it stays folded until clicked; opened, it
shows the task in full while the run works, and once the run has ended the report the session
set as the call's output, whole and as Markdown. A spawn that
started no worker shows the tool's error instead. How every other call reads is
`frontend/chat/toolCalls.ts`: its line (the kind's verb unless the vendor's title has one,
Sirus's own tools by their `label`), the change it made as a numbered line diff, why it
failed, and a group of calls summed up by kind ("Read 2 files, edited 1 file").

## Verification

```
bun run typecheck
HOME=<scratch> SIRUS_DATA_DIR=<scratch>/data bun test tests
FORCE_COLOR=1 HOME=<scratch> SIRUS_DATA_DIR=<scratch>/data bun test tests
```

Point `HOME` and `SIRUS_DATA_DIR` at a scratch directory; otherwise tests and smoke runs
read and write the real data directory. Run the suite a second time with `FORCE_COLOR=1`:
Ink trims the trailing spaces of a rendered line only when colour is off, so a render test
can pass without colour and fail in a colour terminal.
