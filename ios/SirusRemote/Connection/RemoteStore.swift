import Foundation
import Network
import Observation

@MainActor @Observable final class RemoteStore {
    private(set) var host = UserDefaults.standard.string(forKey: "host") ?? ""
    private(set) var isDemo = false
    private(set) var clients: [RemoteClient] = []
    private var scans = 0
    var scanning: Bool { scans > 0 }
    private(set) var problem: HostScanner.Failure?
    var openSession: String?
    private(set) var previousHost: String?

    private var participants: [String: String] = [:]
    @ObservationIgnored private var drafts: [String: String] = [:]
    @ObservationIgnored private var openedAtLaunch = false
    @ObservationIgnored private var connects = 0
    @ObservationIgnored private var active = true
    @ObservationIgnored private var device: (token: String, environment: String)?
    @ObservationIgnored private var monitor: NWPathMonitor?

    private var owned: [String: (client: RemoteClient, session: RemoteSession)] {
        var owned: [String: (client: RemoteClient, session: RemoteSession)] = [:]
        for client in clients {
            for session in client.sessions {
                if let current = owned[session.id] {
                    let currentLive = current.client.link == .live
                    if currentLive != (client.link == .live) {
                        if currentLive { continue }
                    } else if current.session.lastActivity > session.lastActivity
                        || (current.session.lastActivity == session.lastActivity && (current.session.working || !session.working)) {
                        continue
                    }
                }
                owned[session.id] = (client, session)
            }
        }
        return owned
    }

    var sessions: [RemoteSession] {
        owned.values.map(\.session).sorted { $0.lastActivity > $1.lastActivity }
    }

    var link: RemoteClient.Link {
        if clients.contains(where: { $0.link == .live }) { return .live }
        if scanning || clients.contains(where: { $0.link == .connecting }) || (clients.isEmpty && problem == nil) {
            return .connecting
        }
        return .offline
    }

    func client(for sessionId: String) -> RemoteClient? { owned[sessionId]?.client }

    func session(_ id: String) -> RemoteSession? { sessions.first { $0.id == id } }

    func participant(for sessionId: String) -> String {
        participants[sessionId] ?? "sirus"
    }

    @discardableResult
    func connect(to raw: String) async -> Bool {
        if isDemo { exitDemo() }
        guard let host = HostScanner.normalize(raw) else {
            problem = .invalid
            return false
        }
        connects += 1
        let attempt = connects
        scans += 1
        defer { scans -= 1 }
        do {
            let endpoints = try await HostScanner.scan(host)
            guard attempt == connects else { return false }
            if host != self.host {
                clients.forEach { $0.stop() }
                clients = []
                openSession = nil
                openedAtLaunch = false
            }
            self.host = host
            UserDefaults.standard.set(host, forKey: "host")
            problem = nil
            adopt(endpoints)
            Push.register(asking: true)
            return true
        } catch {
            if attempt == connects { problem = error }
            return false
        }
    }

    func rescan() async {
        guard !isDemo, !host.isEmpty, !scanning else { return }
        await connect(to: host)
    }

    func forget() {
        if isDemo { exitDemo(); return }
        clients.forEach { $0.stop() }
        clients = []
        previousHost = host
        host = ""
        openSession = nil
        problem = nil
        UserDefaults.standard.removeObject(forKey: "host")
    }

    func foreground() {
        active = true
        if !isDemo { watchNetwork() }
        clients.forEach { $0.start() }
        if !isDemo { Task { await rescan() } }
    }

    func background() {
        active = false
        monitor?.cancel()
        monitor = nil
        clients.forEach { $0.stop() }
    }

    func open(_ sessionId: String, participant: String? = nil) {
        if let participant { participants[sessionId] = participant }
        if !isDemo { UserDefaults.standard.set(sessionId, forKey: "lastSession") }
        openSession = sessionId
    }

    func startDemo(scene: String = "conversation") {
        connects += 1
        clients.forEach { $0.stop() }
        let client = RemoteClient(endpoint: Endpoint(host: "demo", port: 0), demo: DemoSource(scene: scene))
        client.onSessions = { [weak self] _ in self?.openAtLaunch() }
        isDemo = true
        host = "Demo"
        problem = nil
        previousHost = nil
        openSession = nil
        openedAtLaunch = false
        participants = [:]
        drafts = [:]
        clients = [client]
        client.start()
    }

    func exitDemo() {
        guard isDemo else { return }
        clients.forEach { $0.stop() }
        clients = []
        isDemo = false
        host = ""
        openSession = nil
        problem = nil
        previousHost = nil
        participants = [:]
        drafts = [:]
        openedAtLaunch = false
    }

    func choose(_ participant: String, in sessionId: String) {
        participants[sessionId] = participant
    }

    func draft(for sessionId: String) -> String { drafts[sessionId] ?? "" }

    func keep(draft: String, for sessionId: String) {
        drafts[sessionId] = draft.isEmpty ? nil : draft
    }

    func open(fromPush sessionId: String, participant: String?, host pushHost: String?) {
        guard !isDemo else { return }
        participants[sessionId] = participant ?? participants[sessionId]
        if let pushHost, let normal = HostScanner.normalize(pushHost), normal != host {
            Task {
                if await connect(to: normal) { openSession = sessionId }
            }
        } else {
            openSession = sessionId
        }
    }

    func register(token: String, environment: String) {
        guard !isDemo else { return }
        device = (token, environment)
        for client in clients where client.link == .live {
            Task { try? await client.registerDevice(token: token, environment: environment) }
        }
    }

    private func adopt(_ endpoints: [Endpoint]) {
        let keeps = { (client: RemoteClient) in endpoints.contains(client.endpoint) || client.link == .live }
        let kept = clients.filter(keeps)
        clients.filter { !keeps($0) }.forEach { $0.stop() }
        let added = endpoints.filter { endpoint in !kept.contains { $0.endpoint == endpoint } }.map { endpoint in
            let client = RemoteClient(endpoint: endpoint)
            client.onLive = { [weak self] client in self?.clientBecameLive(client) }
            client.onSessions = { [weak self] _ in self?.openAtLaunch() }
            return client
        }
        clients = (kept + added).sorted { $0.endpoint.port < $1.endpoint.port }
        guard active else { return }
        added.forEach { $0.start() }
        watchNetwork()
    }

    private func clientBecameLive(_ client: RemoteClient) {
        guard let device else { return }
        Task { try? await client.registerDevice(token: device.token, environment: device.environment) }
    }

    private func openAtLaunch() {
        guard !openedAtLaunch, openSession == nil, let first = sessions.first else { return }
        openedAtLaunch = true
        if let focus = clients.compactMap(\.focus).max(by: { $0.at < $1.at }), session(focus.sessionId) != nil {
            open(focus.sessionId, participant: focus.participant)
        } else if let last = UserDefaults.standard.string(forKey: "lastSession"), session(last) != nil {
            open(last)
        } else {
            open(first.id)
        }
    }

    private func watchNetwork() {
        guard !isDemo, monitor == nil, !clients.isEmpty else { return }
        let monitor = NWPathMonitor()
        monitor.pathUpdateHandler = { [weak self] path in
            guard path.status == .satisfied else { return }
            Task { @MainActor in
                self?.clients.filter { $0.link == .offline }.forEach { $0.start() }
            }
        }
        monitor.start(queue: .main)
        self.monitor = monitor
    }
}
