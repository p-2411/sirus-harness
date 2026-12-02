import SwiftUI

struct Composer: View {
    let client: RemoteClient
    let sessionId: String
    let participant: String
    let working: Bool
    @Binding var draft: String
    @Binding var selection: TextSelection?
    let focus: FocusState<Bool>.Binding
    let send: (String) async throws -> Void
    let notify: (Note?) -> Void
    @State private var sending = false
    @State private var sent = 0
    @State private var stopped = 0
    @Environment(\.dynamicTypeSize) private var typeSize
    @Environment(\.accessibilityReduceMotion) private var reduceMotion
    #if DEBUG
    @State private var place: CGRect = .zero
    #endif

    private var text: String { draft.trimmingCharacters(in: .whitespacesAndNewlines) }
    private var empty: Bool { text.isEmpty }
    private var stops: Bool { working && empty }

    var body: some View {
        HStack(alignment: .bottom, spacing: 4) {
            TextField("", text: $draft, selection: $selection,
                      prompt: Text("Message \(participant)").foregroundStyle(Palette.subtle), axis: .vertical)
                .font(.body)
                .dynamicTypeSize(...DynamicTypeSize.accessibility1)
                .lineLimit(1...(typeSize.isAccessibilitySize ? 3 : 6))
                .foregroundStyle(Palette.white)
                .focused(focus)
                .padding(.leading, 18)
                .padding(.vertical, 11)
            Button { if stops { stop() } else { submit() } } label: { trailing }
            .buttonStyle(.plain)
            .disabled(!stops && (empty || sending))
            .accessibilityLabel(stops ? "Stop" : sending ? "Sending" : "Send")
            .padding(.trailing, 1)
        }
        .animation(Motion(reduced: reduceMotion).snap, value: stops)
        .animation(Motion.fade, value: empty)
        .animation(Motion.fade, value: sending)
        .sensoryFeedback(.impact(weight: .light), trigger: sent)
        .sensoryFeedback(.impact(weight: .medium), trigger: stopped)
        #if DEBUG
        .onGeometryChange(for: CGRect.self) { $0.frame(in: .global) } action: { place = $0 }
        .task {
            let preset = UserDefaults.standard.string(forKey: "composerDraft")
            if let preset { draft = preset }
            if UserDefaults.standard.bool(forKey: "composerFocused") {
                // Retry UIKit first-responder until SwiftUI's FocusState picks it up.
                for _ in 0..<6 {
                    try? await Task.sleep(for: .milliseconds(700))
                    if focus.wrappedValue { break }
                    let field = textInput(within: place)
                    field?.resignFirstResponder()
                    field?.becomeFirstResponder()
                }
            }
            if preset != nil {
                await Task.yield()
                selection = TextSelection(range: draft.endIndex..<draft.endIndex)
            }
        }
        #endif
    }

    private var trailing: some View {
        let lit = stops || !empty || sending
        return Group {
            if sending && !stops {
                ProgressView().controlSize(.small).tint(Palette.ground)
            } else {
                Image(systemName: stops ? "stop.fill" : "arrow.up")
                    .font(.system(size: stops ? 13 : 16, weight: .bold))
                    .contentTransition(.symbolEffect(.replace))
            }
        }
        .foregroundStyle(lit ? Palette.ground : Palette.subtle)
        .frame(width: 34, height: 34)
        .background(Circle().fill(lit ? Palette.platinum : Palette.fill))
        .frame(width: 44, height: 44)
        .contentShape(Circle())
    }

    private func submit() {
        let message = text
        guard !message.isEmpty, !sending else { return }
        sending = true
        sent += 1
        // Clear selection when resetting draft so indices stay valid.
        draft = ""
        selection = nil
        notify(nil)
        Task {
            defer { sending = false }
            do {
                try await send(message)
            } catch {
                if draft.isEmpty {
                    draft = message
                    selection = TextSelection(range: draft.endIndex..<draft.endIndex)
                }
                notify(Note(text: error.localizedDescription, failed: true))
            }
        }
    }

    private func stop() {
        stopped += 1
        Task {
            do { try await client.cancel(sessionId: sessionId, participant: participant) }
            catch { notify(Note(text: error.localizedDescription, failed: true)) }
        }
    }
}

#if DEBUG
@MainActor private func textInput(within place: CGRect) -> UIView? {
    let window = UIApplication.shared.connectedScenes.compactMap { ($0 as? UIWindowScene)?.keyWindow }.first
    var inputs: [UIView] = []
    func collect(_ view: UIView) {
        if view is UITextView || view is UITextField { inputs.append(view) }
        view.subviews.forEach(collect)
    }
    if let window { collect(window) }
    return inputs.first {
        let frame = $0.convert($0.bounds, to: nil)
        return place.contains(CGPoint(x: frame.midX, y: frame.midY))
    }
}
#endif
