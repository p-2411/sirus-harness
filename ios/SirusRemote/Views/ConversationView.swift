import SwiftUI
#if DEBUG
import os

private let screensLog = Logger(subsystem: "com.sirus.remote", category: "screens")
#endif

struct ConversationView: View {
    let store: RemoteStore
    let sessionId: String
    @Binding var menuOpen: Bool
    @Binding var chromeTop: CGFloat

    var body: some View {
        if let client = store.client(for: sessionId), let session = store.session(sessionId) {
            // Pass only id/name so lastActivity updates don't redraw Conversation.
            Conversation(store: store, client: client, sessionId: session.id, sessionName: session.name,
                         participant: store.participant(for: sessionId), menuOpen: $menuOpen, chromeTop: $chromeTop)
        } else if store.link == .live && !store.clients.contains(where: { $0.link == .connecting }) {
            VStack(spacing: 10) {
                Image(systemName: "antenna.radiowaves.left.and.right.slash")
                    .font(.system(size: 24, weight: .medium))
                    .foregroundStyle(Palette.subtle)
                    .padding(.bottom, 4)
                    .accessibilityHidden(true)
                Text("This session is no longer remote controlled.")
                    .font(.system(size: 16, weight: .medium))
                    .foregroundStyle(Palette.text)
                Text("Run `/rc` in it on your Mac to bring it back.")
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.muted)
            }
            .multilineTextAlignment(.center)
            .padding(.horizontal, 32)
            .frame(maxWidth: .infinity, maxHeight: .infinity)
        } else {
            Lobby(store: store)
        }
    }
}

struct Note: Equatable {
    let text: String
    let failed: Bool

    var duration: Double { min(12, (failed ? 6 : 3.5) + Double(text.count) / 40) }
}

private struct Conversation: View {
    let store: RemoteStore
    let client: RemoteClient
    let sessionId: String
    let sessionName: String
    let participant: String
    @Binding var menuOpen: Bool
    @Binding var chromeTop: CGFloat
    @State private var draft = ""
    @State private var note: Note?
    @State private var selection: TextSelection?
    @FocusState private var composerFocused: Bool
    @State private var completions = Completions()
    @State private var chosenCompletion = 0
    @State private var openingCommand: String?
    @State private var headerHeight: CGFloat = 0
    @State private var inputHeight: CGFloat = 0
    @State private var barHeight: CGFloat = 0
    @State private var floatingHeight: CGFloat = 0
    @Namespace private var glass
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var motion: Motion { Motion(reduced: reduceMotion) }

    private struct Completions {
        var text = ""
        var items: [CompletionItem] = []
    }

    private struct CompletionQuery: Equatable {
        let text: String
        let cursor: Int
    }

    private var header: Header? { client.header }
    private var names: Set<String> { Set(header?.participants.map(\.name) ?? [participant]) }
    private var working: Bool {
        header?.participants.first { $0.name == participant }?.working ?? false
    }
    private var status: Status? { header?.status.flatMap { $0.participant == participant ? $0 : nil } }
    private var waitingQuestion: Request? {
        client.requests.first.flatMap { $0.kind == .question ? $0 : nil }
    }
    private var waitingApproval: Request? {
        client.requests.first.flatMap { $0.kind == .question ? nil : $0 }
    }
    private var showsCompletions: Bool {
        !completions.items.isEmpty && composerFocused && waitingApproval == nil
    }
    private var showsStatus: Bool {
        waitingQuestion != nil || client.link != .live || working || status != nil
    }

    private var completionQuery: CompletionQuery? {
        guard composerFocused, waitingApproval == nil, client.link == .live else { return nil }
        let cursor = caret
        let before = String(decoding: draft.utf16.prefix(cursor), as: UTF16.self)
        guard before.contains("/") || before.contains("@") else { return nil }
        return CompletionQuery(text: draft, cursor: cursor)
    }

    // Count UTF-16 offsets by comparing indices; TextSelection indices can trap in distance(from:to:).
    private var caret: Int {
        let text = draft
        guard case .selection(let range)? = selection?.indices else { return text.utf16.count }
        var count = 0
        for position in text.utf16.indices {
            if position >= range.lowerBound { break }
            count += 1
        }
        return count
    }

    var body: some View {
        Transcript(client: client, sessionId: sessionId, participant: participant, names: names)
            .safeAreaBar(edge: .top) { top }
            .safeAreaBar(edge: .bottom) { bottom.background { Fade(edge: .bottom) } }
            .overlay { floating }
            .task(id: "\(client.endpoint.port)/\(sessionId)/\(participant)") { await subscribe() }
            .task(id: completionQuery) {
                #if DEBUG
                let query = completionQuery.map { "\($0.text)@\($0.cursor)" } ?? "none"
                let line = "menu query \(query): focused \(composerFocused), approval \(waitingApproval != nil), live \(client.link == .live), draft \(draft), caret \(caret)"
                screensLog.notice("\(line, privacy: .public)")
                #endif
                await complete(completionQuery)
            }
            .onChange(of: client.requests.first?.id) { _, id in
                guard id != nil, let request = client.requests.first else { return }
                let arrival = request.kind == .question ? "asks you something" : "needs your approval"
                let announcement: String = "\(request.requester) \(arrival)"
                AccessibilityNotification.Announcement(announcement).post()
            }
            .onChange(of: client.said?.number) { _, _ in
                if let said = client.said, !said.text.isEmpty { show(said.text, failed: said.failed) }
            }
            .onChange(of: showsCompletions, initial: true) { _, shown in menuOpen = shown }
            .onDisappear {
                menuOpen = false
                // Outgoing onDisappear runs after incoming layout, so only reset if still current.
                if store.openSession == nil || store.openSession == sessionId { chromeTop = .infinity }
            }
            .onAppear { if draft.isEmpty { draft = store.draft(for: sessionId) } }
            .onChange(of: draft) { _, text in store.keep(draft: text, for: sessionId) }
            #if DEBUG
            .task { await screenshotHooks() }
            .onChange(of: composerFocused) { _, now in screensLog.notice("composer focused \(now)") }
            #endif
            .sensoryFeedback(.impact(weight: .medium), trigger: client.requests.first?.id) { _, new in new != nil }
            .sensoryFeedback(.impact(weight: .light), trigger: chosenCompletion)
            .sensoryFeedback(.error, trigger: note) { _, new in new?.failed == true }
    }

    private var top: some View {
        VStack(spacing: 8) {
            Text(sessionName)
                .font(.system(size: 15, weight: .semibold))
                .foregroundStyle(Palette.white)
                .lineLimit(1)
                .frame(height: 20)
                .padding(.horizontal, Sidebar.gutter - Sidebar.clearance)
            if let participants = header?.participants, !participants.isEmpty {
                AgentTabs(participants: participants, selected: participant) { name in
                    store.choose(name, in: sessionId)
                }
            }
        }
        .padding(.horizontal, Sidebar.clearance)
        .padding(.bottom, 6)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { headerHeight = $0 }
        .background { Fade(edge: .top) }
    }

    private var bottom: some View {
        GlassEffectContainer(spacing: 8) {
            VStack(spacing: 10) {
                if showsStatus {
                    statusLine
                        // Keep in layout (hidden, glass off) so opening completions doesn't shift the transcript.
                        .opacity(showsCompletions ? 0 : 1)
                        .allowsHitTesting(!showsCompletions)
                        .symbolEffectsRemoved(showsCompletions)
                }
                VStack(spacing: 0) {
                    input
                    ModeCaption(header: header, participant: participant, openingCommand: openingCommand, open: openPicker)
                }
                .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { inputHeight = $0 }
            }
        }
        .padding(.horizontal, 12)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { barHeight = $0 }
        .onGeometryChange(for: CGFloat.self) { $0.frame(in: .global).minY } action: { chromeTop = $0 }
        .animation(motion.panel, value: client.requests.first?.id)
        .animation(Motion.settle, value: working || status != nil)
        .animation(Motion.settle, value: client.link)
        .animation(motion.panel, value: showsCompletions)
    }

    private var noteOnTop: Bool { barHeight > floatingHeight / 2 }

    private var statusGlass: Glass { showsCompletions ? .identity : .regular }

    private var statusLine: some View {
        VStack(spacing: 10) {
            if client.link != .live {
                Button {
                    client.start()
                    Task { await store.rescan() }
                } label: {
                    Pill(tone: Palette.muted, glass: statusGlass) {
                        Image(systemName: client.link == .offline ? "wifi.slash" : "arrow.triangle.2.circlepath")
                            .symbolEffect(.rotate, isActive: client.link == .connecting)
                            .contentTransition(.symbolEffect(.replace))
                        Text(client.link == .offline ? "Offline" : "Reconnecting…")
                        if client.link == .offline {
                            Text("Retry").foregroundStyle(Palette.platinum)
                        }
                    }
                }
                .buttonStyle(RowPress())
                .disabled(client.link != .offline)
                .accessibilityHint("Reconnects to Sirus")
                .glassEffectID("link", in: glass)
            }
            if let question = waitingQuestion {
                RequestCard(request: question, waiting: client.requests.count - 1, client: client, names: names)
                    .id(question.id)
                    .glassEffect(statusGlass, in: .rect(cornerRadius: 30, style: .continuous))
                    .glassEffectID("status", in: glass)
            } else if client.link == .live {
                StatusPill(status: status, queued: header?.queued ?? 0, glass: statusGlass)
                    .glassEffectID("status", in: glass)
            }
        }
    }

    @ViewBuilder private var input: some View {
        if let approval = waitingApproval {
            RequestCard(request: approval, waiting: client.requests.count - 1, client: client, names: names)
                .id(approval.id)
                .glassEffect(.regular, in: .rect(cornerRadius: 30, style: .continuous))
                .glassEffectID("input", in: glass)
        } else {
            Composer(client: client, sessionId: sessionId, participant: participant, working: working,
                     draft: $draft, selection: $selection,
                     focus: $composerFocused,
                     send: { try await send($0) },
                     notify: notify)
                .glassEffect(.regular, in: .rect(cornerRadius: 23, style: .continuous))
                .glassEffectID("input", in: glass)
        }
    }

    private var floating: some View {
        ZStack(alignment: .bottom) {
            if let note, !showsCompletions {
                NoteToast(note: note) { notify(nil) }
                    .padding(.horizontal, 24)
                    .padding(noteOnTop ? .top : .bottom, noteOnTop ? headerHeight + 10 : barHeight + 10)
                    .frame(minHeight: 0, maxHeight: .infinity, alignment: noteOnTop ? .top : .bottom)
                    .zIndex(1)
                    .transition(motion.note(from: noteOnTop ? .top : .bottom))
            }
            if showsCompletions {
                CompletionMenu(items: completions.items, choose: chooseCompletion)
                    .padding(.horizontal, 12)
                    .padding(.top, headerHeight + 12)
                    .padding(.bottom, inputHeight + 8)
                    .transition(motion.menu(rising: inputHeight + 8))
            }
        }
        .frame(minWidth: 0, maxWidth: .infinity, minHeight: 0, maxHeight: .infinity, alignment: .bottom)
        .onGeometryChange(for: CGFloat.self) { $0.size.height } action: { floatingHeight = $0 }
        .animation(motion.panel, value: showsCompletions)
        .animation(motion.snap, value: note)
    }

    private func subscribe() async {
        do {
            try await client.subscribe(sessionId: sessionId, participant: participant)
        } catch {
            guard !Task.isCancelled, client.link == .live else { return }
            show(error.localizedDescription, failed: true)
            let fallback = header?.participants.first?.name ?? "sirus"
            if fallback != participant { store.choose(fallback, in: sessionId) }
        }
    }

    private func complete(_ query: CompletionQuery?) async {
        guard let query else {
            completions = Completions()
            return
        }
        try? await Task.sleep(for: .milliseconds(80))
        guard !Task.isCancelled else { return }
        let items = try? await client.complete(query.text, cursor: query.cursor, sessionId: sessionId, participant: participant)
        #if DEBUG
        screensLog.notice("completions for \(query.text, privacy: .public) at \(query.cursor): \(items?.count ?? -1) rows, cancelled \(Task.isCancelled)")
        #endif
        guard !Task.isCancelled else { return }
        completions = Completions(text: query.text, items: items ?? [])
    }

    private func chooseCompletion(_ item: CompletionItem) {
        guard draft == completions.text, item.start >= 0, item.end >= item.start,
              let range = Range(NSRange(location: item.start, length: item.end - item.start), in: draft) else { return }
        let offset = item.start + item.insert.utf16.count
        draft.replaceSubrange(range, with: item.insert)
        let after = String.Index(utf16Offset: offset, in: draft)
        selection = TextSelection(range: after..<after)
        chosenCompletion += 1
    }

    private func openPicker(_ command: String) {
        guard openingCommand == nil else { return }
        openingCommand = command
        Task {
            do { try await send(command) }
            catch { show(error.localizedDescription, failed: true) }
            if openingCommand == command { openingCommand = nil }
        }
        Task {
            try? await Task.sleep(for: .seconds(10))
            if openingCommand == command { openingCommand = nil }
        }
    }

    private func send(_ text: String) async throws {
        let result = try await client.send(text, sessionId: sessionId, participant: participant)
        if let restored = result.draft {
            draft = restored
            selection = TextSelection(range: draft.endIndex..<draft.endIndex)
        }
    }

    private func show(_ text: String, failed: Bool) {
        notify(Note(text: text, failed: failed))
    }

    #if DEBUG
    private func screenshotHooks() async {
        let defaults = UserDefaults.standard
        let command = defaults.string(forKey: "openPicker"), message = defaults.string(forKey: "sendOnLaunch")
        guard command != nil || message != nil else { return }
        var waited = 0
        while (client.link != .live || header == nil) && waited < 100 {
            try? await Task.sleep(for: .milliseconds(100))
            waited += 1
        }
        if let command { openPicker(command) }
        if let message {
            do { try await send(message) } catch { show(error.localizedDescription, failed: true) }
        }
    }
    #endif

    private func notify(_ shown: Note?) {
        note = shown
        guard let shown else { return }
        AccessibilityNotification.Announcement(shown.text).post()
        Task {
            try? await Task.sleep(for: .seconds(shown.duration))
            if note == shown { note = nil }
        }
    }
}

private struct Fade: View {
    let edge: VerticalEdge

    var body: some View {
        LinearGradient(stops: edge == .top
                       ? [.init(color: Palette.ground, location: 0), .init(color: Palette.ground.opacity(0.97), location: 0.8), .init(color: Palette.ground.opacity(0), location: 1)]
                       : [.init(color: Palette.ground.opacity(0), location: 0), .init(color: Palette.ground.opacity(0.8), location: 0.6), .init(color: Palette.ground, location: 1)],
                       startPoint: .top, endPoint: .bottom)
            .padding(edge == .top ? .bottom : .top, -28)
            .ignoresSafeArea()
            .allowsHitTesting(false)
    }
}

private struct Pill<Content: View>: View {
    let tone: Color
    var glass: Glass = .regular
    @ViewBuilder let content: Content

    var body: some View {
        HStack(spacing: 8) { content }
            .font(.mono(12))
            .foregroundStyle(tone)
            .padding(.horizontal, 14)
            .frame(minHeight: 34)
            .glassEffect(glass, in: .capsule)
    }
}

private struct NoteToast: View {
    let note: Note
    let dismiss: () -> Void

    var body: some View {
        Button(action: dismiss) {
            HStack(alignment: .firstTextBaseline, spacing: 8) {
                Image(systemName: note.failed ? "exclamationmark.circle.fill" : "checkmark.circle")
                    .font(.system(size: 13, weight: .semibold))
                    .foregroundStyle(note.failed ? Palette.red : Palette.muted)
                Text(note.text)
                    .font(.system(size: 14))
                    .foregroundStyle(Palette.text)
                    .lineLimit(3)
                    .multilineTextAlignment(.leading)
            }
            .padding(.horizontal, 16)
            .padding(.vertical, 9)
            .frame(minHeight: 38)
            .glassEffect(.regular, in: .rect(cornerRadius: 19, style: .continuous))
        }
        .buttonStyle(RowPress())
        .accessibilityHint("Dismisses the message")
    }
}

private struct StatusPill: View {
    let status: Status?
    let queued: Int
    var glass: Glass = .regular

    var body: some View {
        TimelineView(.periodic(from: .now, by: 1)) { context in
            Pill(tone: Palette.silver, glass: glass) {
                Image(systemName: "progress.indicator")
                    .font(.system(size: 13, weight: .semibold))
                    .symbolEffect(.variableColor.iterative, options: .repeating)
                Text(firstLine(status?.thought) ?? "Working")
                    .foregroundStyle(Palette.muted)
                    .lineLimit(1)
                if queued > 0 {
                    Text("\(queued) queued").foregroundStyle(Palette.subtle)
                }
                if let started = status?.startedAt {
                    Text(elapsed(since: started, now: context.date)).monospacedDigit()
                }
            }
        }
    }

    private func firstLine(_ text: String?) -> String? {
        let line = text?.split(whereSeparator: \.isNewline).first.map { $0.trimmingCharacters(in: .whitespaces) }
        return line?.isEmpty == false ? line.map { $0.replacingOccurrences(of: "**", with: "") } : nil
    }
}

private struct ModeCaption: View {
    let header: Header?
    let participant: String
    let openingCommand: String?
    let open: (String) -> Void

    private var model: String? { header?.participants.first { $0.name == participant }?.model }

    var body: some View {
        ViewThatFits(in: .horizontal) {
            HStack(spacing: 6) {
                mode(height: 44).layoutPriority(1)
                gaugeSlot
                agent(height: 44).layoutPriority(1)
            }
            VStack(spacing: 0) {
                ViewThatFits(in: .horizontal) {
                    ForEach(gaugeForms, id: \.self) { form in
                        HStack(spacing: 6) {
                            mode(height: 36)
                            Spacer(minLength: 4)
                            gauge(form)
                        }
                    }
                    HStack(spacing: 6) {
                        mode(height: 36).layoutPriority(1)
                        Spacer(minLength: 4)
                        gauge(gaugeForms.last).fixedSize()
                    }
                }
                HStack(spacing: 6) {
                    Spacer(minLength: 0)
                    agent(height: 36)
                }
            }
        }
        .font(.mono(11))
        .lineLimit(1)
        .padding(.horizontal, 4)
        .sensoryFeedback(.selection, trigger: openingCommand) { _, new in new != nil }
    }

    @ViewBuilder private func mode(height: CGFloat) -> some View {
        if let mode = header?.permissionMode, !mode.isEmpty {
            let notice = Text(header?.modeNotice.map { " · \($0)" } ?? "").foregroundStyle(Palette.subtle)
            CaptionChip(name: "Permission mode", value: mode, busy: openingCommand == "/permissions", height: height) {
                open("/permissions")
            } label: {
                Text("\(Text(mode).foregroundStyle(permissionColor(mode)))\(notice)")
            }
        }
    }

    private var gaugeForms: [String] {
        guard let text = header?.context?.text, !text.isEmpty else { return [] }
        let parts = text.components(separatedBy: " · ")
        var forms = (1...parts.count).reversed().map { parts.prefix($0).joined(separator: " · ") }
        if let shortest = forms.last, let aside = shortest.range(of: " ("), aside.lowerBound > shortest.startIndex {
            forms.append(String(shortest[..<aside.lowerBound]))
        }
        return forms
    }

    private var gaugeSlot: some View {
        Color.clear
            .frame(height: 26)
            .frame(minWidth: Self.gaugeRoom, maxWidth: .infinity)
            .overlay(alignment: .trailing) {
                ViewThatFits(in: .horizontal) {
                    ForEach(gaugeForms, id: \.self) { form in gauge(form) }
                }
            }
    }

    private static let gaugeRoom: CGFloat = {
        let font = UIFont.monospacedSystemFont(ofSize: 11, weight: .regular)
        return ("ctx 000k" as NSString).size(withAttributes: [.font: font]).width.rounded(.up) + 2 + 4
    }()

    @ViewBuilder private func gauge(_ text: String?) -> some View {
        if let text, let context = header?.context {
            Text(text)
                .foregroundStyle(tone(context.tone))
                .padding(.trailing, 2)
        }
    }

    @ViewBuilder private func agent(height: CGFloat) -> some View {
        if let model {
            CaptionChip(name: "Model", value: model, busy: openingCommand == "/model", height: height, truncation: .middle) {
                open("/model")
            } label: {
                Text(model)
            }
        }
        if let thinking = header?.thinking {
            CaptionChip(name: "Thinking", value: thinking, busy: openingCommand == "/thinking", height: height) {
                open("/thinking")
            } label: {
                Text(thinking)
            }
        }
    }

    private func tone(_ tone: Header.Gauge.Tone) -> Color {
        switch tone {
        case .subtle: Palette.subtle
        case .warning: Palette.amber
        case .danger: Palette.red
        }
    }
}

private struct CaptionChip<Content: View>: View {
    let name: String
    let value: String
    let busy: Bool
    var height: CGFloat = 44
    var truncation: Text.TruncationMode = .tail
    let action: () -> Void
    @ViewBuilder let label: Content

    var body: some View {
        Button(action: action) {
            HStack(spacing: 5) {
                label
                    .foregroundStyle(Palette.muted)
                    .truncationMode(truncation)
                Image(systemName: "chevron.up.chevron.down")
                    .font(.system(size: 7.5, weight: .bold))
                    .foregroundStyle(Palette.subtle)
                    .symbolEffect(.pulse, isActive: busy)
            }
            .padding(.horizontal, 10)
            .frame(height: 26)
            .background(Capsule().fill(.white.opacity(busy ? 0.11 : 0.06)))
            .animation(Motion.fade, value: busy)
            .frame(minHeight: height)
            .contentShape(Rectangle())
        }
        .buttonStyle(RowPress())
        .accessibilityLabel(name)
        .accessibilityValue(value)
        .accessibilityHint("Opens a menu to change it")
    }
}
