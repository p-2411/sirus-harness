import SwiftUI

enum Palette {
    static let ground = Color(hex: 0x0C0E11)
    static let platinum = Color(hex: 0xC8CDD5)
    static let silver = Color(hex: 0xAEB5BF)
    static let white = Color(hex: 0xF2F3F5)
    static let text = Color(hex: 0xDDE0E4)
    static let muted = Color(hex: 0x8B919B)
    static let subtle = Color(hex: 0x5C616B)
    static let line = Color(hex: 0x33373E)
    static let mention = Color(hex: 0x8B93D6)
    static let amber = Color(hex: 0xE3B341)
    static let green = Color(hex: 0x00C853)
    static let red = Color(hex: 0xBF6A6A)
    static let fill = Color.white.opacity(0.08)
}

extension Color {
    init(hex: UInt32) {
        self.init(red: Double(hex >> 16 & 0xFF) / 255, green: Double(hex >> 8 & 0xFF) / 255, blue: Double(hex & 0xFF) / 255)
    }
}

extension Font {
    static func mono(_ size: CGFloat, _ weight: Font.Weight = .regular) -> Font {
        .system(size: size, weight: weight, design: .monospaced)
    }
}

struct Motion {
    var reduced = false

    var panel: Animation { reduced ? Self.fade : .spring(duration: 0.45, bounce: 0.16) }
    var snap: Animation { reduced ? .smooth(duration: 0.25) : .spring(duration: 0.3, bounce: 0.2) }

    static var settle: Animation { .smooth(duration: 0.28) }
    static var fade: Animation { .easeInOut(duration: 0.22) }
    static var press: Animation { .easeOut(duration: 0.12) }
    static var breathe: Animation { .easeInOut(duration: 0.9).repeatForever(autoreverses: true) }

    func menu(rising distance: CGFloat) -> AnyTransition {
        if reduced { return .opacity }
        return .offset(y: distance).combined(with: .opacity)
    }

    func note(from edge: VerticalEdge) -> AnyTransition {
        if reduced { return .opacity }
        return .offset(y: edge == .top ? -16 : 16).combined(with: .opacity)
    }

    var pop: AnyTransition {
        if reduced { return .opacity }
        return .scale(scale: 0.85).combined(with: .opacity)
    }
}

struct Hairline: View {
    var color = Palette.line
    @Environment(\.displayScale) private var scale

    var body: some View {
        Rectangle().fill(color).frame(height: 1 / scale)
    }
}

struct Pulse: View {
    let color: Color
    var active = true
    var size: CGFloat = 6
    @State private var dim = false

    var body: some View {
        Circle()
            .fill(color)
            .frame(width: size, height: size)
            .opacity(active && dim ? 0.3 : 1)
            .animation(active ? Motion.breathe : Motion.fade, value: dim)
            .onAppear { dim = active }
            .onChange(of: active) { _, now in dim = now }
    }
}

struct RowPress: ButtonStyle {
    func makeBody(configuration: Configuration) -> some View {
        configuration.label
            .opacity(configuration.isPressed ? 0.55 : 1)
            .animation(configuration.isPressed ? Motion.press : Motion.fade, value: configuration.isPressed)
    }
}

func permissionColor(_ mode: String) -> Color {
    let mode = mode.lowercased()
    if mode.hasPrefix("bypass") { return Palette.red }
    if mode.hasPrefix("auto") { return Palette.amber }
    return Palette.muted
}

@MainActor func dismissKeyboard() {
    UIApplication.shared.sendAction(#selector(UIResponder.resignFirstResponder), to: nil, from: nil, for: nil)
}

func elapsed(since milliseconds: Double, now: Date) -> String {
    let seconds = max(0, Int(now.timeIntervalSince1970 - milliseconds / 1000))
    return seconds < 60 ? "\(seconds)s" : "\(seconds / 60)m \(seconds % 60)s"
}

func ago(_ milliseconds: Double, now: Date = .now) -> String {
    guard milliseconds > 0 else { return "" }
    let seconds = max(0, Int(now.timeIntervalSince1970 - milliseconds / 1000))
    switch seconds {
    case ..<60: return "now"
    case ..<3600: return "\(seconds / 60)m"
    case ..<86400: return "\(seconds / 3600)h"
    default: return "\(seconds / 86400)d"
    }
}
