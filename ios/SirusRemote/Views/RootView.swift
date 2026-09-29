import SwiftUI

// Setup until a Mac is known; then one screen, the open session's
// conversation with the sidebar floating over its leading edge. Links from
// the QR code and notification taps land here.
struct RootView: View {
    @Bindable var store: RemoteStore
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    // Plain state, written through to the defaults: a change to @AppStorage
    // reaches the view outside the animation it was made in, so the sidebar
    // would snap instead of springing.
    @State private var sidebarExpanded = UserDefaults.standard.bool(forKey: "sidebarExpanded")
    @State private var menuOpen = false
    // Where the conversation's bottom bar starts on screen, for the rail to
    // end above: an approval or question there must not sit under it.
    @State private var chromeTop: CGFloat = .infinity
    // A link to another Mac, waiting for the user to say yes.
    @State private var otherMac: String?
    @State private var confirmingOtherMac = false

    // A menu over the conversation takes its whole width, so the rail steps
    // aside until it closes.
    private var railAside: Bool { menuOpen && !sidebarExpanded }
    // Far enough off the leading edge for the rail's glass to clear the
    // screen, edge and all.
    private static var railAway: CGFloat { Sidebar.inset * 2 + Sidebar.railWidth }

    private var motion: Motion { Motion(reduced: reduceMotion) }

    var body: some View {
        Group {
            if store.host.isEmpty {
                SetupView(store: store)
            } else {
                ZStack {
                    // Sessions are peers, not a stack, so one gives way to
                    // another in place rather than sliding in.
                    if let id = store.openSession {
                        ConversationView(store: store, sessionId: id, menuOpen: $menuOpen, chromeTop: $chromeTop)
                            .id(id)
                            .transition(.opacity)
                    } else {
                        Lobby(store: store)
                    }
                    // Laid out above the keyboard like the conversation: one
                    // that ignored it slid down over the composer. Opening it
                    // puts the keyboard away, so the panel still runs full
                    // height. Stepping aside, the rail slides back off the
                    // edge the sidebar opens from, on the sidebar's spring,
                    // and returns the same way; with Reduce Motion it fades.
                    Sidebar(store: store, selected: store.openSession, expanded: $sidebarExpanded, railEnd: chromeTop)
                        .offset(x: railAside && !reduceMotion ? -Self.railAway : 0)
                        .opacity(railAside && reduceMotion ? 0 : 1)
                        .allowsHitTesting(!railAside)
                        .symbolEffectsRemoved(railAside)
                }
                .animation(Motion.fade, value: store.openSession)
                .animation(motion.panel, value: railAside)
            }
        }
        // Setup gives way to the conversation once a Mac answers, and comes
        // back after Change Mac, as a cross-fade rather than a cut.
        .animation(Motion.fade, value: store.host.isEmpty)
        .background(Palette.ground.ignoresSafeArea())
        .tint(Palette.platinum)
        .preferredColorScheme(.dark)
        .onChange(of: sidebarExpanded) { _, expanded in
            UserDefaults.standard.set(expanded, forKey: "sidebarExpanded")
        }
        .onOpenURL { url in
            guard url.scheme == "sirus", url.host() == "connect" else { return }
            // A link can come from anywhere. Moving to another Mac sends it
            // messages, answers and this phone's push token, so that asks
            // first; the first Mac, or the same one again, does not.
            let target = HostScanner.normalize(url.absoluteString)
            if store.host.isEmpty || target == store.host {
                Task { await store.connect(to: url.absoluteString) }
            } else if let target {
                otherMac = target
                confirmingOtherMac = true
            }
        }
        .confirmationDialog("Switch to another Mac?", isPresented: $confirmingOtherMac,
                            titleVisibility: .visible, presenting: otherMac) { target in
            Button("Connect to \(target)") { Task { await store.connect(to: target) } }
            Button("Stay on \(store.host)", role: .cancel) {}
        } message: { target in
            Text("Sirus Remote is connected to \(store.host). After switching, your messages and approvals go to \(target).")
        }
        .task {
            #if DEBUG
            if UserDefaults.standard.bool(forKey: "demo") {
                store.startDemo(scene: UserDefaults.standard.string(forKey: "demoScene") ?? "conversation")
            }
            #endif
            store.foreground()
        }
        .onChange(of: phase) { _, phase in
            switch phase {
            case .active: store.foreground()
            case .background: store.background()
            default: break
            }
        }
    }
}

// No session open, or the one asked for can't be shown yet: still reaching
// the Mac, unable to, or nothing on it is remote controlled yet.
struct Lobby: View {
    let store: RemoteStore

    private enum Phase { case connecting, offline, empty }

    // A look that failed keeps the offline screen up through the quiet
    // looks below, rather than flashing to connecting and back. With two
    // Sirus windows, one still connecting isn't "no sessions" yet.
    private var phase: Phase {
        switch store.link {
        case .live: store.clients.contains(where: { $0.link == .connecting }) ? .connecting : .empty
        case .offline: .offline
        case .connecting: store.problem == nil ? .connecting : .offline
        }
    }

    // Unreachable is nearly always Tailscale, so what to check comes with it.
    private var showsChecklist: Bool {
        phase == .offline && (store.problem?.concernsTailscale ?? true)
    }

    var body: some View {
        VStack(spacing: 12) {
            Image(decorative: "Horse")
                .resizable()
                .scaledToFit()
                .frame(width: 64)
                .foregroundStyle(Palette.line)
                .padding(.bottom, 8)
            Text(title)
                .font(.system(size: 17, weight: .semibold))
                .foregroundStyle(Palette.text)
                .lineLimit(2)
                .truncationMode(.middle)
            if let detail {
                Text(LocalizedStringKey(detail))
                    .font(.system(size: 15))
                    .foregroundStyle(Palette.muted)
            }
            if showsChecklist {
                ConnectionHelp()
                    .frame(maxWidth: 400)
                    .padding(.top, 10)
                    .transition(.opacity)
            }
            if phase == .connecting {
                ProgressView()
                    .tint(Palette.silver)
                    .padding(.top, 8)
                    .accessibilityLabel("Connecting")
            } else {
                Button { Task { await store.rescan() } } label: {
                    Label {
                        Text(phase == .offline ? "Try Again" : "Look Again")
                    } icon: {
                        // A look under way, including the quiet ones.
                        if store.scanning {
                            ProgressView().controlSize(.small).tint(Palette.silver)
                        } else {
                            Image(systemName: "arrow.clockwise")
                        }
                    }
                    .font(.system(size: 15, weight: .medium))
                    .padding(.horizontal, 6)
                    .frame(minHeight: 36)
                }
                .buttonStyle(.glass)
                .disabled(store.scanning)
                .padding(.top, showsChecklist ? 4 : 12)
            }
        }
        .multilineTextAlignment(.center)
        .padding(.horizontal, 24)
        .frame(maxWidth: .infinity, maxHeight: .infinity)
        .animation(Motion.settle, value: phase)
        // The button's arrow turns to a spinner while it looks, and back.
        .animation(Motion.fade, value: store.scanning)
        .task {
            // While nothing answers, look again every few seconds, so
            // running /rc on the Mac is enough to bring the app back.
            while !Task.isCancelled {
                // Gone from the screen, it looks no more.
                do { try await Task.sleep(for: .seconds(5)) } catch { return }
                if phase == .offline { await store.rescan() }
            }
        }
    }

    private var title: String {
        switch phase {
        case .connecting: "Connecting to \(store.host)…"
        case .offline: "Can't reach \(store.host)"
        case .empty: "No sessions yet"
        }
    }

    // The checklist says what to try; a Mac that turned the phone away
    // also says so.
    private var detail: String? {
        switch phase {
        case .connecting:
            return nil
        case .offline:
            if case .refused? = store.problem { return store.problem?.errorDescription }
            return showsChecklist ? nil : store.problem?.errorDescription
        case .empty:
            return "Run `/rc` in a Sirus session on your Mac."
        }
    }
}
