import Foundation

// A small Sirus inside the app for review. It speaks the same frames as the
// socket, using the screenshot stand-in's sessions, views and command shapes.
@MainActor final class DemoSource {
    private let scene: String
    private let now = Date().timeIntervalSince1970 * 1000
    private var rows: [String: [[String: Any]]] = [:]
    private var answered: Set<String> = []
    private var models = ["sirus": "claude-sonnet-5", "codex": "gpt-6-sol", "reviewer": "claude-sonnet-5"]
    private var thinkingLevels = ["sirus": "high", "codex": "high", "reviewer": "high"]
    private var permissionMode = "ask for approval"
    private var weatherWorking = true
    private var sequence = 0
    private var replyTask: Task<Void, Never>?

    init(scene: String) { self.scene = scene }

    private var focusId: String {
        switch scene {
        case "approval": "review"
        case "question": "forecast"
        default: "weather"
        }
    }

    private var sessions: [[String: Any]] { [
        ["id": "weather", "name": "Build the weather dashboard", "directory": "~/code/weather-app", "status": "working", "working": weatherWorking, "needsYou": false, "lastActivity": now - 20_000, "assistantVersion": 12],
        ["id": "review", "name": "Review the forecast cards", "directory": "~/code/weather-app/ios", "status": "working", "working": false, "needsYou": !answered.contains("approval"), "lastActivity": now - 180_000, "assistantVersion": 8],
        ["id": "forecast", "name": "Plan the hourly chart", "directory": "~/code/weather-app/design", "status": "working", "working": false, "needsYou": !answered.contains("question"), "lastActivity": now - 600_000, "assistantVersion": 4],
    ] }

    func start() -> Data {
        json(["type": "sessions", "focus": ["sessionId": focusId, "participant": "sirus", "at": now], "sessions": sessions])
    }

    func reply(to frame: ClientFrame, emit: @escaping @MainActor (Data) -> Void) -> Data {
        let session = frame.sessionId ?? focusId
        let participant = frame.participant ?? "sirus"
        var result: [String: Any] = ["type": "result", "id": frame.id, "ok": true]
        switch frame.type {
        case "subscribe":
            emit(view(session, participant, reset: true))
        case "complete":
            result["items"] = completions(frame.text ?? "", cursor: frame.cursor ?? 0)
        case "send":
            let text = (frame.text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if let picker = picker(for: text, participant: participant) {
                result["picker"] = picker
            } else if text.hasPrefix("/model ") {
                let model = String(text.dropFirst(7))
                models[participant] = model
                result["feedback"] = "Model changed to \(model)."
                emit(view(session, participant, reset: false))
            } else if text.hasPrefix("/thinking ") {
                let thinking = String(text.dropFirst(10))
                thinkingLevels[participant] = thinking
                result["feedback"] = "Thinking set to \(thinking)."
                emit(view(session, participant, reset: false))
            } else if text.hasPrefix("/permissions ") {
                permissionMode = text.hasSuffix("auto") ? "auto approve" : "ask for approval"
                result["feedback"] = "Permissions set to \(permissionMode)."
                emit(view(session, participant, reset: false))
            } else if !text.isEmpty {
                if session == "weather" { weatherWorking = true }
                let key = "\(session)/\(participant)"
                var conversation = transcript(session, participant)
                sequence += 1
                let replyId = "demo-reply-\(sequence)"
                conversation.append(Self.row("demo-user-\(sequence)", "user", "you", text))
                rows[key] = conversation
                emit(view(session, participant, reset: true))
                replyTask?.cancel()
                replyTask = Task { @MainActor [weak self] in
                    guard let self else { return }
                    let parts = [
                        "I’ll check the forecast view and its data flow.",
                        "I’ll check the forecast view and its data flow. The next step is to update the hourly cards, then run the app in the simulator."
                    ]
                    for part in parts {
                        try? await Task.sleep(for: .milliseconds(450))
                        guard !Task.isCancelled else { return }
                        let row = Self.row(replyId, "assistant", participant, part)
                        self.rows[key]?.removeAll { $0["id"] as? String == replyId }
                        self.rows[key, default: []].append(row)
                        emit(self.view(session, participant, reset: false, changed: [row]))
                    }
                    if session == "weather" {
                        self.weatherWorking = false
                        emit(self.view(session, participant, reset: false, changed: []))
                        emit(self.start())
                    }
                }
            }
        case "approve", "answer":
            let id = frame.requestId ?? ""
            answered.insert(id == "demo-approval" ? "approval" : "question")
            let text = frame.type == "answer" ? "Choice saved. I’ll use it for the hourly chart." :
                (frame.optionId == "deny" ? "Command denied. I’ll continue without running it." : "Approved. I’ll run the preview build.")
            let target = id == "demo-approval" ? "review" : "forecast"
            let key = "\(target)/sirus"
            sequence += 1
            rows[key, default: transcript(target, "sirus")].append(Self.row("demo-action-\(sequence)", "assistant", "sirus", text))
            emit(view(target, "sirus", reset: true))
            emit(start())
        case "cancel":
            replyTask?.cancel()
            weatherWorking = false
            emit(view(session, participant, reset: false, changed: []))
            emit(start())
            result["feedback"] = "Stopped."
        default: break
        }
        return json(result)
    }

    private func view(_ session: String, _ participant: String, reset: Bool, changed: [[String: Any]]? = nil) -> Data {
        json(["type": "view", "sessionId": session, "participant": participant, "reset": reset,
              "header": header(session, participant), "rows": changed ?? transcript(session, participant),
              "removed": [], "requests": requests(session, participant)])
    }

    private func header(_ session: String, _ participant: String) -> [String: Any] {
        let agents: [[String: Any]] = [
            ["name": "sirus", "model": models["sirus"] ?? "", "vendor": "Claude", "working": session == "weather" && weatherWorking, "needsYou": (session == "review" && !answered.contains("approval")) || (session == "forecast" && !answered.contains("question"))],
            ["name": "codex", "model": models["codex"] ?? "", "vendor": "Codex", "working": false, "needsYou": false],
            ["name": "reviewer", "model": models["reviewer"] ?? "", "vendor": "Claude", "working": false, "needsYou": false],
        ]
        var value: [String: Any] = ["participants": agents, "queued": 0, "permissionMode": permissionMode,
                                     "context": ["text": "ctx 42k (21%)", "tone": "subtle"], "thinking": thinkingLevels[participant] ?? "high"]
        if session == "weather" && participant == "sirus" && weatherWorking {
            value["status"] = ["participant": "sirus", "thought": "**Checking** the forecast API and the dashboard layout", "startedAt": now - 83_000]
        } else if session == "review" && !answered.contains("approval") {
            value["status"] = ["participant": "sirus", "thought": "waiting for your approval", "startedAt": now - 60_000]
        } else if session == "forecast" && !answered.contains("question") {
            value["status"] = ["participant": "sirus", "thought": "waiting for your answer", "startedAt": now - 90_000]
        }
        return value
    }

    private func transcript(_ session: String, _ participant: String) -> [[String: Any]] {
        let key = "\(session)/\(participant)"
        if let saved = rows[key] { return saved }
        if participant == "codex" { return [
            Self.row("codex-user", "user", "you", "@codex review the forecast cache before I merge."),
            Self.row("codex-reply", "assistant", "codex", "The cache key should include the selected city. I’d also check the empty state when the forecast service has no hourly data.")
        ] }
        if participant == "reviewer" { return [
            Self.row("review-user", "user", "you", "@reviewer take a look at the dashboard changes."),
            Self.row("review-reply", "assistant", "reviewer", "The layout reads well. The temperature units need a VoiceOver label, and the chart should announce its range.")
        ] }
        switch session {
        case "review": return [
            Self.row("review-start", "user", "you", "Check the forecast cards and run the preview build."),
            Self.row("review-thinking", "assistant", "sirus", "The card spacing looks consistent. I’m ready to check the simulator build."),
            ["id": "review-tool", "kind": "tool", "author": "sirus", "tool": ["title": "Read ios/WeatherApp/ForecastCard.swift", "kind": "read", "state": "done", "detail": []]]
        ]
        case "forecast": return [
            Self.row("forecast-start", "user", "you", "Sketch an hourly forecast chart for the home screen."),
            Self.row("forecast-reply", "assistant", "sirus", "I have two layout options. Which one should I use?")
        ]
        default: return [
            Self.row("weather-start", "user", "you", "Build a simple weather dashboard with an hourly forecast."),
            Self.row("weather-intro", "assistant", "sirus", "I’ll start with the forecast data and a small SwiftUI card."),
            ["id": "weather-read", "kind": "tool", "author": "sirus", "tool": ["title": "Read Sources/Forecast/WeatherService.swift", "kind": "read", "state": "done", "detail": []]],
            ["id": "weather-edit", "kind": "tool", "author": "sirus", "tool": ["title": "Edit Sources/Views/ForecastCard.swift", "kind": "edit", "state": "done", "detail": [["kind": "code", "language": "swift", "text": "struct ForecastCard: View {\n    let forecast: Forecast\n    var body: some View {\n        Text(forecast.summary)\n    }\n}"]]]],
            ["id": "weather-plan", "kind": "assistant", "author": "sirus", "blocks": [
                ["kind": "heading", "level": 2, "text": "Dashboard plan"],
                ["kind": "paragraph", "text": "The service already returns hourly temperatures. I’ll show the current conditions first, then a compact forecast below."],
                ["kind": "list", "items": ["Use the selected city in the cache key.", "Add a clear empty state for missing forecasts.", "Check the layout in the simulator."], "ordered": false]
            ]],
            ["id": "weather-running", "kind": "tool", "author": "sirus", "tool": ["title": "Run the weather app preview", "kind": "execute", "state": "running", "detail": []]]
        ]
        }
    }

    private func requests(_ session: String, _ participant: String) -> [[String: Any]] {
        guard participant == "sirus" else { return [] }
        if session == "review" && !answered.contains("approval") { return [[
            "id": "demo-approval", "kind": "approval", "requester": "sirus",
            "title": "Run the WeatherApp simulator preview build",
            "detail": [["kind": "code", "text": "xcodebuild -project WeatherApp.xcodeproj -scheme WeatherApp -destination 'platform=iOS Simulator,name=iPhone 17 Pro Max' build"]],
            "options": [["id": "allow", "label": "Allow", "kind": "allow_once"], ["id": "deny", "label": "Deny", "kind": "reject_once"]]
        ]] }
        if session == "forecast" && !answered.contains("question") { return [[
            "id": "demo-question", "kind": "question", "requester": "sirus",
            "message": "How should the hourly forecast appear on the home screen?",
            "fields": [["kind": "choice", "key": "layout", "title": "Chart layout", "description": "Choose a starting point for the forecast.", "required": true, "multiple": false,
                        "options": [["value": "strip", "label": "Compact hourly strip", "description": "Temperatures and conditions in one scrolling row"],
                                    ["value": "chart", "label": "Temperature chart", "description": "A line chart with the day’s high and low"]]]]
        ]] }
        return []
    }

    private func completions(_ text: String, cursor: Int) -> [[String: Any]] {
        let before = String(decoding: text.utf16.prefix(max(0, cursor)), as: UTF16.self)
        let token = String(before.split(whereSeparator: \.isWhitespace).last ?? "")
        let start = max(0, cursor - token.utf16.count)
        // Sirus's own commands, and a vendor's tagged with the vendor, as Sirus sends them.
        let commands: [(String, String, String?)] = [
            ("/model [name]", "Choose the model for this agent", nil),
            ("/thinking [level]", "Set how hard the agent thinks", nil),
            ("/permissions", "Choose what Sirus asks before running", nil),
            ("/compact", "Summarise the conversation", nil),
            ("/review", "Review the current changes", "gpt")
        ]
        if token.hasPrefix("/") { return commands.filter { $0.0.hasPrefix(token) || token == "/" }.map { label, description, tag in
            var item: [String: Any] = ["kind": "command", "label": label, "description": description, "start": start, "end": cursor, "insert": "\(label.split(separator: " ")[0]) "]
            if let tag { item["tag"] = tag }
            return item
        } }
        if token.hasPrefix("@") { return ["@codex", "@reviewer", "@Sources/Forecast/WeatherService.swift"].filter { $0.hasPrefix(token) || token == "@" }.map { label in
            ["kind": label.contains("/") ? "file" : "participant", "label": label, "description": label == "@codex" ? "gpt-6-sol" : "", "start": start, "end": cursor, "insert": "\(label) "]
        } }
        return []
    }

    private func picker(for text: String, participant: String) -> [String: Any]? {
        let model = models[participant] ?? ""
        let thinking = thinkingLevels[participant] ?? "high"
        switch text {
        case "/model": return ["title": "/model", "entries": [
            ["kind": "heading", "label": "Claude"],
            ["kind": "item", "label": "Claude Sonnet 5", "description": "Fast, for everyday work", "command": "/model claude-sonnet-5", "current": model == "claude-sonnet-5"],
            ["kind": "item", "label": "Claude Opus 5.5", "description": "Most capable, slower", "command": "/model claude-opus-5-5", "current": model == "claude-opus-5-5"],
            ["kind": "heading", "label": "Codex"],
            ["kind": "item", "label": "gpt-6-sol", "description": "Everyday coding", "command": "/model gpt-6-sol", "current": model == "gpt-6-sol"]
        ]]
        case "/thinking": return ["title": "/thinking", "entries": ["off", "low", "medium", "high", "max"].map { level in
            ["kind": "item", "label": level, "command": "/thinking \(level)", "current": thinking == level] as [String: Any]
        }]
        case "/permissions": return ["title": "/permissions", "entries": [
            ["kind": "item", "label": "Ask for approval", "command": "/permissions ask", "current": permissionMode == "ask for approval"],
            ["kind": "item", "label": "Auto approve", "command": "/permissions auto", "current": permissionMode == "auto approve"]
        ]]
        default: return nil
        }
    }

    private static func row(_ id: String, _ kind: String, _ author: String, _ text: String) -> [String: Any] {
        ["id": id, "kind": kind, "author": author, "blocks": [["kind": "paragraph", "text": text]]]
    }

    private func json(_ value: [String: Any]) -> Data {
        (try? JSONSerialization.data(withJSONObject: value)) ?? Data()
    }
}
