import SwiftUI

struct AgentTabs: View {
    let participants: [Participant]
    let selected: String
    let choose: (String) -> Void
    @State private var width: CGFloat = 0
    @Namespace private var thumb
    @Environment(\.accessibilityReduceMotion) private var reduceMotion

    private var motion: Motion { Motion(reduced: reduceMotion) }

    private static let font = UIFont.monospacedSystemFont(ofSize: 13, weight: .semibold)
    private static let attentionMark = markWidth("exclamationmark", 11, .heavy)
    private static let workingMark = markWidth("progress.indicator", 12, .semibold)
    private static func markWidth(_ symbol: String, _ size: CGFloat, _ weight: UIImage.SymbolWeight) -> CGFloat {
        let image = UIImage(systemName: symbol, withConfiguration: UIImage.SymbolConfiguration(pointSize: size, weight: weight))
        return 6 + ceil(image?.size.width ?? size)
    }
    private static let chip: CGFloat = 60

    var body: some View {
        let room = max(0, width - 12)
        let (shown, hidden) = split(room: room)
        HStack(spacing: 0) {
            ForEach(shown) { tab($0, width: tabWidth($0, room: room)) }
            if !hidden.isEmpty { overflow(hidden) }
        }
        .padding(6)
        .glassEffect(.regular, in: .capsule)
        // Measure available header width, not the tabs' intrinsic width.
        .frame(minWidth: 0, maxWidth: .infinity)
        .onGeometryChange(for: CGFloat.self) { $0.size.width } action: { width = $0 }
        .sensoryFeedback(.selection, trigger: selected)
        .animation(motion.snap, value: selected)
        .animation(motion.snap, value: participants.map { $0.needsYou || $0.working })
    }

    private func tabWidth(_ agent: Participant, room: CGFloat) -> CGFloat {
        let name = ceil((agent.name as NSString).size(withAttributes: [.font: Self.font]).width)
        let natural = name + 25 + (agent.needsYou ? Self.attentionMark : agent.working ? Self.workingMark : 0)
        return max(44, room > 0 ? min(natural, room - Self.chip) : natural)
    }

    private func split(room: CGFloat) -> ([Participant], [Participant]) {
        let widths = participants.map { tabWidth($0, room: room) }
        guard room > 0, widths.reduce(0, +) > room else { return (participants, []) }
        var shown: [Participant] = []
        var used: CGFloat = Self.chip
        for (agent, tab) in zip(participants, widths) where used + tab <= room {
            shown.append(agent)
            used += tab
        }
        if !shown.contains(where: { $0.name == selected }), let current = participants.first(where: { $0.name == selected }) {
            let tab = tabWidth(current, room: room)
            while let last = shown.last, used + tab > room {
                shown.removeLast()
                used -= tabWidth(last, room: room)
            }
            shown.append(current)
        }
        let names = Set(shown.map(\.name))
        return (participants.filter { names.contains($0.name) }, participants.filter { !names.contains($0.name) })
    }

    private func tab(_ agent: Participant, width: CGFloat) -> some View {
        let active = agent.name == selected
        return Button { select(agent.name) } label: {
            HStack(spacing: 6) {
                ZStack {
                    Text(agent.name).font(.mono(13)).foregroundStyle(Palette.muted).opacity(active ? 0 : 1)
                    Text(agent.name).font(.mono(13, .semibold)).foregroundStyle(Palette.white).opacity(active ? 1 : 0)
                }
                .lineLimit(1)
                .truncationMode(.middle)
                mark(needsYou: agent.needsYou, working: agent.working)
            }
            .padding(.horizontal, 12)
            .frame(width: width, height: 36)
            .background {
                if active { Capsule().fill(.white.opacity(0.14)).matchedGeometryEffect(id: "thumb", in: thumb) }
            }
            .contentShape(Capsule())
        }
        .buttonStyle(.plain)
        .accessibilityLabel(agent.name)
        .accessibilityValue(agent.needsYou ? "needs you" : agent.working ? "working" : "")
        .accessibilityAddTraits(active ? .isSelected : [])
    }

    private func overflow(_ hidden: [Participant]) -> some View {
        Menu {
            ForEach(hidden) { agent in
                Button {
                    select(agent.name)
                } label: {
                    Label(agent.name, systemImage: agent.needsYou ? "exclamationmark" : agent.working ? "progress.indicator" : "circle")
                }
            }
        } label: {
            HStack(spacing: 6) {
                Text("+\(hidden.count)").font(.mono(13)).foregroundStyle(Palette.muted)
                    .contentTransition(.numericText())
                mark(needsYou: hidden.contains(where: \.needsYou), working: hidden.contains(where: \.working))
            }
            .fixedSize()
            .padding(.horizontal, 12)
            .frame(width: Self.chip, height: 36)
            .contentShape(Capsule())
        }
        .accessibilityLabel("\(hidden.count) more agents")
    }

    @ViewBuilder private func mark(needsYou: Bool, working: Bool) -> some View {
        if needsYou {
            Image(systemName: "exclamationmark")
                .font(.system(size: 11, weight: .heavy))
                .foregroundStyle(Palette.amber)
                .symbolEffect(.bounce, options: .repeat(.periodic(delay: 1.8)))
        } else if working {
            Image(systemName: "progress.indicator")
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(Palette.silver)
                .symbolEffect(.variableColor.iterative, options: .repeating)
        }
    }

    private func select(_ name: String) {
        withAnimation(motion.snap) { choose(name) }
    }
}
