import SwiftUI

struct RootView: View {
    @Bindable var store: RemoteStore
    @Environment(\.scenePhase) private var phase
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    // @State synced to UserDefaults because @AppStorage updates outside SwiftUI animations.
    @State private var sidebarExpanded = UserDefaults.standard.bool(forKey: "sidebarExpanded")
    @State private var menuOpen = false
    @State private var chromeTop: CGFloat = .infinity
    @State private var otherMac: String?
    @State private var confirmingOtherMac = false

    private var railAside: Bool { menuOpen && !sidebarExpanded }
    private static var railAway: CGFloat { Sidebar.inset * 2 + Sidebar.railWidth }

    private var motion: Motion { Motion(reduced: reduceMotion) }

    var body: some View {
        Group {
            if store.host.isEmpty {
                SetupView(store: store)
            } else {
                ZStack {
                    if let id = store.openSession {
                        ConversationView(store: store, sessionId: id, menuOpen: $menuOpen, chromeTop: $chromeTop)
                            .id(id)
                            .transition(.opacity)
                    } else {
                        Lobby(store: store)
                    }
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
        .animation(Motion.fade, value: store.host.isEmpty)
        .background(Palette.ground.ignoresSafeArea())
        .tint(Palette.platinum)
        .preferredColorScheme(.dark)
        .onChange(of: sidebarExpanded) { _, expanded in
            UserDefaults.standard.set(expanded, forKey: "sidebarExpanded")
        }
        .onOpenURL { url in
            guard url.scheme == "sirus", url.host() == "connect" else { return }
            // Confirm before switching hosts via deep link since messages and push tokens follow.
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

struct Lobby: View {
    let store: RemoteStore

    private enum Phase { case connecting, offline, empty }

    private var phase: Phase {
        switch store.link {
        case .live: store.clients.contains(where: { $0.link == .connecting }) ? .connecting : .empty
        case .offline: .offline
        case .connecting: store.problem == nil ? .connecting : .offline
        }
    }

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
        .animation(Motion.fade, value: store.scanning)
        .task {
            while !Task.isCancelled {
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
