import BoardKit
import SwiftUI

/// The society's runners, read only, as the web's runners view reads them: how many are in each
/// state; each registered runner, connected ones first, with its CLIs, name, OS, release,
/// capabilities, the projects living on it, and its state; then each CLI login's plan quota as the
/// board last recorded it, a meter per window, runners reporting the same numbers in one row. The
/// app asks no CLI for its numbers, so each row says how old they are. A row's lines wrap rather
/// than cut, since nothing here has a pointer to show the rest; at the accessibility sizes the list
/// is plain, as a project's is.
struct RunnersView: View {
  @Environment(AppModel.self) private var model
  @Environment(\.dynamicTypeSize) private var typeSize

  var body: some View {
    let store = model.store
    let runners = store.runners.sorted(by: connectedFirst)
    let plain = typeSize.isAccessibilitySize
    // Ages count every 30 seconds, and a failed sync's next try every second, as on the web.
    let syncing = runners.contains { runnerSyncing($0) != nil }
    TimelineView(.periodic(from: .now, by: syncing ? 1 : 30)) { context in
      let now = context.date.epochMilliseconds
      let rows = quotaRows(runners)
      List {
        if !runners.isEmpty {
          Section {
            RunnerCounts(runners: runners, server: store.serverVersion, now: now)
              .islandRow(plain: true)
              .listRowSeparator(.hidden)
              .listRowInsets(.vertical, 0)
          }
          .listSectionMargins(.vertical, 0)
          Section("Registered") {
            ForEach(runners, id: \.name) { runner in
              RunnerRow(
                runner: runner, server: store.serverVersion,
                living: living(on: runner.name), now: now
              )
              .islandRow(plain: plain)
            }
          }
        }
        if !rows.isEmpty {
          Section("Plan quota") {
            ForEach(rows, id: \.key) { row in
              QuotaRowView(row: row, now: now)
                .islandRow(plain: plain)
            }
          }
        }
      }
      .modifier(ProjectListStyle(plain: plain))
      .islandList()
      .environment(\.defaultMinListRowHeight, 0)
    }
    .overlay { RunnersState(state: store.runnersState, rows: !runners.isEmpty) }
    .navigationTitle("Runners")
    .refreshable { await store.loadRunners(using: model) }
    .task { await store.loadRunners(using: model) }
  }

  /// The projects living on a runner, archived ones aside.
  private func living(on runner: String) -> [String] {
    model.store.projects.filter { $0.runner == runner && $0.archived == nil }.map(\.slug)
  }
}

/// Connected runners first, each group by name, as the web's `byStatus` orders them.
private func connectedFirst(_ a: Runner, _ b: Runner) -> Bool {
  let away = (a.status != .known(.connected), b.status != .known(.connected))
  return away.0 == away.1 ? byName(a.name, b.name) < 0 : !away.0
}

extension QuotaRow {
  /// A row's key: its CLI and its first runner, which no other row shares.
  fileprivate var key: String { "\(cli.rawValue)/\(runners.first ?? "")" }
}

/// What the runners screen shows while its first read is on its way, when it fails, or when the
/// board has no runner: nothing once it has a row.
private struct RunnersState: View {
  @Environment(AppModel.self) private var model
  let state: Loading
  let rows: Bool

  var body: some View {
    if !rows {
      switch state {
      case .idle, .loading:
        ProgressView()
      case .loaded:
        ContentUnavailableView("No runners yet", systemImage: "server.rack")
      case .failed(let reason):
        ContentUnavailableView {
          Label(reason, systemImage: "wifi.exclamationmark")
        } actions: {
          Button("Retry") {
            Task { await model.store.loadRunners(using: model) }
          }
        }
      }
    }
  }
}

/// How many runners are in each state, the server's release, and how many runners lack something,
/// as the web's header counts them, but for the runners waiting for approval, which the app doesn't
/// read. A line of the list rather than the title's subtitle, which iOS keeps to one line and cuts.
struct RunnerCounts: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let runners: [Runner]
  let server: String?
  let now: Int64

  var body: some View {
    // A number stays with its word, `server` with its release, and a dot with what it follows, but
    // at the accessibility sizes, where a number and its word can be wider than the narrowest
    // window's row and would break inside the word.
    let space = typeSize.isAccessibilitySize ? " " : "\u{00A0}"
    Text(words(space: space))
      .font(.footnote)
      .foregroundStyle(MessageColor.tertiary)
      .fixedSize(horizontal: false, vertical: true)
  }

  /// The counts that aren't zero and the release, with `space` where a line shouldn't break.
  private func words(space: String) -> String {
    func count(_ test: (Runner) -> Bool) -> Int { runners.filter(test).count }
    let connected = count { $0.status == .known(.connected) }
    let states: [(Int, String)] = [
      (runners.count - connected, "away"),
      (
        count { runner in
          runner.paused != nil || runner.clis.contains { runner.pausedClis?[$0.rawValue] != nil }
        }, "paused"
      ),
      (count { heldClis($0, now: now).contains { !$0.paused } }, "held by a limit"),
      (count { runnerSyncing($0) != nil }, "syncing"),
    ]
    let marks: [(Int, String)] = [
      (count { offVersion($0, server: server) }, "on another version"),
      (count { identityGap($0) != nil }, "without a git identity"),
      (count { !cliGapMarks($0).isEmpty }, "with a CLI missing or signed out"),
    ]
    func shown(_ counts: [(Int, String)]) -> [String] {
      counts.filter { $0.0 > 0 }.map { "\($0.0)\(space)\($0.1)" }
    }
    return
      (["\(connected)\(space)connected"] + shown(states)
      + (server.map { ["server\(space)v\($0)"] } ?? [])
      + shown(marks))
      .joined(separator: "\(space)· ")
  }
}

/// The colours the web's runners view reads a state and a meter in, beyond the theme's: Tailwind's
/// amber and red, 300 for words and 400 for a bar.
enum RunnerColor {
  static let amber = Color(sky: SkyColor(hex: "#fcd34d"))
  static let red = Color(sky: SkyColor(hex: "#fca5a5"))
  static let amberFill = Color(sky: SkyColor(hex: "#fbbf24"))
  static let redFill = Color(sky: SkyColor(hex: "#f87171"))

  static func of(_ tone: ReadoutTone) -> Color {
    switch tone {
    case .muted: MessageColor.muted
    case .secondary: MessageColor.secondary
    case .amber: amber
    case .red: red
    }
  }
}

/// A runner: its heading, then its OS, release, and capabilities, the projects living on it, and,
/// as each applies, what its account or a CLI lacks there, its state in full, and how far its
/// board sync has come.
private struct RunnerRow: View {
  let runner: Runner
  let server: String?
  let living: [String]
  let now: Int64

  var body: some View {
    let state = runnerState(runner, now: now)
    let lives = living.isEmpty ? "no projects" : living.joined(separator: ", ")
    VStack(alignment: .leading, spacing: 4) {
      RunnerHeading(runner: runner, state: state)
      about
      Text("\(Image(systemName: "folder")) \(lives)")
        .font(.footnote)
        .foregroundStyle(MessageColor.muted)
        .accessibilityLabel(living.isEmpty ? lives : "projects \(lives)")
      if let gap = identityGap(runner) {
        mark(gap.label, detail: gap.detail)
      }
      ForEach(cliGapMarks(runner), id: \.cli) { gap in
        mark(gap.label, detail: gap.detail)
      }
      if state.detail != state.label {
        Text(state.detail)
          .font(.footnote)
          .foregroundStyle(RunnerColor.of(state.tone))
      }
      if let line = syncLine(runner, now: now) {
        SyncProgress(line: line)
      }
    }
    // Every line at its full height, so a text that wraps shows whole rather than cut short.
    .fixedSize(horizontal: false, vertical: true)
    .padding(.vertical, 2)
    .accessibilityElement(children: .combine)
    .accessibilityIdentifier("runner-\(runner.name)")
  }

  /// The OS, the release, amber when it is not the server's, and the capabilities.
  private var about: some View {
    let off = offVersion(runner, server: server)
    var line = Text(runner.os)
    var words = runner.os
    if let version = runner.version {
      let release = Text("v\(version)").foregroundStyle(
        off ? RunnerColor.amber : MessageColor.muted)
      line = Text("\(line) · \(release)")
      words += ", v\(version)" + (off ? ", not the server's v\(server ?? "")" : "")
    }
    if !runner.capabilities.isEmpty {
      let capabilities = runner.capabilities.joined(separator: ", ")
      line = Text("\(line) · \(capabilities)")
      words += ", \(capabilities)"
    }
    return
      line
      .font(.footnote)
      .foregroundStyle(MessageColor.secondary)
      .accessibilityLabel(words)
  }

  private func mark(_ label: String, detail: String) -> some View {
    Text(label)
      .font(.footnote)
      .foregroundStyle(RunnerColor.amber)
      .accessibilityLabel(detail)
  }
}

/// A runner's heading: its CLIs' marks, a paused one dimmed, its name, and its state's label at the
/// end of the line, or under the name where the line has no room. At the accessibility sizes the
/// marks take a line of their own above the name.
struct RunnerHeading: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let runner: Runner
  let state: RunnerState
  @ScaledMetric(relativeTo: .body) private var markSize: CGFloat = 15

  var body: some View {
    VStack(alignment: .leading, spacing: 4) {
      if typeSize.isAccessibilitySize {
        // Beside three marks, the largest type leaves a name less than half of the narrowest
        // window's row, and it breaks inside a word.
        marks
      }
      ViewThatFits(in: .horizontal) {
        // The name takes its width first, since an HStack offers its texts even shares and a
        // name given less breaks, as runner-1 did at its hyphen beside a wider label.
        HStack(spacing: 8) {
          title
            .layoutPriority(1)
          Spacer(minLength: 8)
          label
        }
        VStack(alignment: .leading, spacing: 4) {
          title
          label
        }
      }
    }
  }

  /// The name, after the marks but where they have a line of their own.
  @ViewBuilder private var title: some View {
    if typeSize.isAccessibilitySize {
      name
    } else {
      HStack(spacing: 8) {
        marks
        name
      }
    }
  }

  private var marks: some View {
    HStack(spacing: 3) {
      ForEach(runner.clis, id: \.self) { cli in
        CliMarkGlyph(cli: cli, size: markSize)
          .opacity(runner.pausedClis?[cli.rawValue] == nil ? 1 : 0.3)
      }
    }
  }

  private var name: some View {
    Text(runner.name)
      .foregroundStyle(MessageColor.primary)
  }

  private var label: some View {
    Text(state.label)
      .font(.footnote)
      .foregroundStyle(RunnerColor.of(state.tone))
  }
}

/// How far a runner's board sync has come: the count, a bar while the total is known, and after a
/// failed try, when the next is and why it failed.
private struct SyncProgress: View {
  let line: SyncLine

  var body: some View {
    VStack(alignment: .leading, spacing: 3) {
      Text(line.label)
        .font(.footnote)
        .foregroundStyle(line.error == nil ? MessageColor.secondary : RunnerColor.amber)
      if let fraction = line.fraction {
        Meter(fraction: fraction, fill: MessageColor.tertiary, height: 2)
      }
      if let error = line.error {
        Text(error)
          .font(.footnote)
          .foregroundStyle(MessageColor.muted)
      }
    }
  }
}

/// A bar `fraction` full, on the theme's `surface-2`.
private struct Meter: View {
  let fraction: Double
  let fill: Color
  var height: CGFloat = 6

  var body: some View {
    Capsule()
      .fill(MessageColor.surface2)
      .frame(height: height)
      .overlay(alignment: .leading) {
        GeometryReader { proxy in
          Capsule()
            .fill(fill)
            .frame(width: proxy.size.width * min(1, max(0, fraction)))
        }
      }
      .accessibilityHidden(true)
  }
}

/// One CLI login's quota: its heading, the CLI, its plan and any balance, its words and how old its
/// numbers are, a meter per window, and which runners share its numbers. The CLI's line and the
/// words share a line where it has room.
private struct QuotaRowView: View {
  let row: QuotaRow
  let now: Int64

  var body: some View {
    let state = quotaRowState(row, now: now)
    VStack(alignment: .leading, spacing: 4) {
      QuotaHeading(cli: row.cli, runners: row.runners)
      ViewThatFits(in: .horizontal) {
        HStack(spacing: 8) {
          plan
            .layoutPriority(1)
          Spacer(minLength: 8)
          words(state)
        }
        VStack(alignment: .leading, spacing: 4) {
          plan
          words(state)
        }
      }
      if let quota = row.quota {
        ForEach(quota.windows, id: \.key) { window in
          WindowMeter(cli: row.cli, quota: quota, window: window, now: now)
        }
      }
      if row.runners.count > 1 {
        Text("Same numbers on \(row.runners.joined(separator: " and "))")
          .font(.footnote)
          .foregroundStyle(MessageColor.muted)
      }
    }
    .fixedSize(horizontal: false, vertical: true)
    .padding(.vertical, 2)
    .accessibilityElement(children: .contain)
    .accessibilityIdentifier("quota-\(row.cli.rawValue)-\(row.runners.first ?? "")")
  }

  private var plan: some View {
    let parts =
      [row.cli.rawValue] + [row.quota?.plan, row.quota.flatMap(quotaBalance)].compactMap { $0 }
    return Text(parts.joined(separator: " · "))
      .font(.footnote)
      .foregroundStyle(MessageColor.muted)
  }

  private func words(_ state: QuotaRowState) -> some View {
    Text(state.words)
      .font(.footnote)
      .foregroundStyle(RunnerColor.of(state.tone))
      .accessibilityLabel("\(state.words), \(state.detail)")
  }
}

/// A quota's heading: its CLI's mark and the runners reporting it. At the accessibility sizes the
/// mark takes a line of its own above the names, as a runner's marks do, and each name its own.
struct QuotaHeading: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let cli: OrUnknown<CliKind>
  let runners: [String]
  @ScaledMetric(relativeTo: .body) private var markSize: CGFloat = 15

  var body: some View {
    let large = typeSize.isAccessibilitySize
    let layout =
      large
      ? AnyLayout(VStackLayout(alignment: .leading, spacing: 4))
      : AnyLayout(HStackLayout(spacing: 8))
    // In one text, a name with a letter after its hyphen breaks there to fill the line before it,
    // though a line of its own holds it whole.
    let texts = large ? runners : [runners.joined(separator: " · ")]
    layout {
      CliMarkGlyph(cli: cli, size: markSize)
      ForEach(texts, id: \.self) { text in
        Text(text)
          .foregroundStyle(MessageColor.primary)
      }
    }
    .accessibilityElement(children: .combine)
  }
}

/// One window of a quota: its name and when it starts afresh, how full in words at the line's end,
/// or on a line of its own at the accessibility sizes, and under them a bar across the row, so
/// every bar on the screen starts and ends where the others do. It is red when used up, or named by
/// the limit that holds; amber when near full; else in the CLI's colour.
struct WindowMeter: View {
  @Environment(\.dynamicTypeSize) private var typeSize
  let cli: OrUnknown<CliKind>
  let quota: CliQuota
  let window: QuotaWindow
  let now: Int64

  var body: some View {
    let reading = windowReading(window, now: now)
    let fill: Color =
      switch meterTone(quota, window, now: now) {
      case .limit?: RunnerColor.redFill
      case .high?: RunnerColor.amberFill
      case nil: Color(sky: SkyColor(hex: CliMark.of(cli).accent))
      }
    VStack(alignment: .leading, spacing: 3) {
      Group {
        if typeSize.isAccessibilitySize {
          // Beside the percent, the largest type leaves the name and the reset less than a word's
          // width in the narrowest window, and their words break.
          title(reading)
          percent(reading)
        } else {
          HStack(alignment: .firstTextBaseline, spacing: 8) {
            // The name and the reset take the line first, leaving the spacer its minimum, and wrap
            // where what the percent leaves is too narrow for them.
            title(reading)
              .layoutPriority(1)
            Spacer(minLength: 8)
            // The percent at its own width, never wrapped or cut.
            percent(reading)
              .fixedSize()
          }
        }
      }
      .font(.footnote)
      Meter(fraction: (reading.percent ?? 0) / 100, fill: fill)
    }
    .accessibilityElement(children: .ignore)
    .accessibilityLabel(words(reading))
  }

  /// The window's name, and when it starts afresh, as one text that wraps between its words.
  private func title(_ reading: WindowReading) -> Text {
    let name = Text(reading.name).foregroundStyle(MessageColor.secondary)
    if reading.reset.isEmpty {
      return name
    }
    let reset = Text(reading.reset).foregroundStyle(MessageColor.muted)
    return Text("\(name) · \(reset)")
  }

  private func percent(_ reading: WindowReading) -> some View {
    Text(reading.label)
      .monospacedDigit()
      .foregroundStyle(MessageColor.secondary)
  }

  /// The window as VoiceOver reads it: its name, how full, when it starts afresh, and the reset's
  /// own time, which the web's view gives a pointer as the reset's title.
  private func words(_ reading: WindowReading) -> String {
    let at = window.resetsAt.flatMap(epochMilliseconds).map { milliseconds in
      let date = Date(timeIntervalSince1970: Double(milliseconds) / 1000)
      return "at \(date.formatted(date: .abbreviated, time: .shortened))"
    }
    let reset = reading.reset.isEmpty ? [] : [reading.reset] + (at.map { [$0] } ?? [])
    return ([reading.name, reading.label] + reset).filter { !$0.isEmpty }.joined(separator: ", ")
  }
}
