// A runner as the runners screen reads it: ports of `packages/shared/src/board.ts`
// (`runnerPause`, `runnerLimitHold`, `runnerSyncing`, `syncedFiles`) and of the web's
// `apps/web/src/board/runners.ts` (`offVersion`, `identityGap`, `cliGapMarks`, `heldClis`,
// `syncLine`, `runnerState`). Both run `apps/ios/fixtures/cases/runners.json`, so a change to
// either changes the table and the other. The web's enrollment helpers have no port: the app
// approves no runner.

import Foundation

/// The user's pause that holds `cli`'s turns on a runner, the whole runner's first, or nil when
/// they may start there.
public func runnerPause(_ runner: Runner, _ cli: OrUnknown<CliKind>) -> RunnerPause? {
  runner.paused ?? runner.pausedClis?[cli.rawValue]
}

/// The limit of `cli`'s login that holds its turns on a runner, as its quota there reads now.
public func runnerLimitHold(_ runner: Runner, _ cli: OrUnknown<CliKind>, now: Int64) -> LimitHold? {
  runner.quotas?[cli.rawValue].flatMap { limitHold($0, now: now) }
}

/// The sync that holds a connected runner's turns until its board copy is up to date, or nil when
/// none does: none started, it is done, or the runner is away, which holds nothing.
public func runnerSyncing(_ runner: Runner) -> RunnerSync? {
  guard runner.status == .known(.connected), let sync = runner.sync, sync.phase != .known(.done)
  else { return nil }
  return sync
}

/// A count with its thousands grouped, the same in every locale.
private func grouped(_ count: Int) -> String {
  var digits = String(count)
  var text = ""
  while digits.count > 3 {
    text = "," + digits.suffix(3) + text
    digits = String(digits.dropLast(3))
  }
  return digits + text
}

/// How many files a runner's sync has written, of how many once it knows, as "6,200 / 15,152
/// files"; nil while it has not started writing or counting.
public func syncedFiles(_ sync: RunnerSync) -> String? {
  if sync.phase == .known(.starting) || (sync.phase == .known(.listing) && sync.files == 0) {
    return nil
  }
  return sync.totalFiles.map { "\(grouped(sync.files)) / \(grouped($0)) files" }
    ?? "\(grouped(sync.files)) files"
}

/// Whether a runner last registered with another release than the server runs. Unknown on either
/// side is not a difference.
public func offVersion(_ runner: Runner, server: String?) -> Bool {
  guard let server, let version = runner.version else { return false }
  return version != server
}

/// A mark under a runner's name, and what it means.
public struct RunnerMark: Sendable, Hashable, Decodable {
  public let label: String
  public let detail: String
}

/// What a runner's account lacked of the git identity citizens' own commits carry when it last
/// registered, or nil for nothing. A runner that has not said is not marked.
public func identityGap(_ runner: Runner) -> RunnerMark? {
  let missing = runner.gitIdentityMissing ?? []
  guard !missing.isEmpty else { return nil }
  let keys = missing.map { "user.\($0.rawValue)" }
  let effect =
    missing.contains(.known(.name))
    ? "git refuses the commits citizens make themselves on it"
    : "the commits citizens make themselves on it carry an empty address or one git made up"
  return RunnerMark(
    label: missing.count == 1 ? "no git \(keys.joined())" : "no git identity",
    detail: "Its account has no git \(keys.joined(separator: " or ")), so \(effect).")
}

/// Each CLI's program, as a runner's PATH names it and its sign-in is spoken of.
private func program(_ cli: OrUnknown<CliKind>) -> String {
  cli == .known(.antigravity) ? "agy" : cli.rawValue
}

/// A CLI a runner offers that lacked its program or its sign-in there.
public struct CliGapMark: Sendable, Hashable {
  public let cli: OrUnknown<CliKind>
  public let label: String
  public let detail: String
}

/// What each CLI a runner offers lacked there when it last registered, one mark per CLI in the
/// order the runner lists them. A runner that has not said is not marked.
public func cliGapMarks(_ runner: Runner) -> [CliGapMark] {
  runner.clis.compactMap { cli in
    guard let gap = runner.cliGaps?[cli.rawValue] else { return nil }
    let name = cli.rawValue
    let program = program(cli)
    return gap == .known(.missing)
      ? CliGapMark(
        cli: cli, label: "no \(program)",
        detail:
          "It offers \(name) but has no \(program) on its PATH, so every \(name) turn on it fails.")
      : CliGapMark(
        cli: cli, label: "\(program) signed out",
        detail:
          "It offers \(name) but its \(program) has no sign-in, so every \(name) turn on it fails.")
  }
}

/// A CLI on a runner whose limit holds its turns now, the whole CLI's or one pool's of its models.
public struct HeldCli: Sendable, Hashable {
  public let cli: OrUnknown<CliKind>
  /// The pool, with the CLI's name for it, or nil for the CLI's own limit.
  public let pool: String?
  public let label: String?
  public let until: String
  /// Whether the user's pause holds it too, which leaves the limit's hold changing nothing.
  public let paused: Bool
}

/// The CLIs on a runner whose limits hold their turns now, each with when the hold lifts.
public func heldClis(_ runner: Runner, now: Int64) -> [HeldCli] {
  runner.clis.flatMap { cli -> [HeldCli] in
    let paused = runnerPause(runner, cli) != nil
    let own = runnerLimitHold(runner, cli, now: now).map {
      HeldCli(cli: cli, pool: nil, label: nil, until: $0.until, paused: paused)
    }
    let pools = (runner.quotas?[cli.rawValue]).map { poolHolds($0, now: now) } ?? []
    return (own.map { [$0] } ?? [])
      + pools.map {
        HeldCli(cli: cli, pool: $0.pool, label: $0.label, until: $0.until, paused: paused)
      }
  }
}

/// The line under a syncing runner's row.
public struct SyncLine: Sendable, Hashable, Decodable {
  public let label: String
  /// The share done for its bar, while the total is known.
  public let fraction: Double?
  /// Why the last try failed.
  public let error: String?
}

/// How far a runner's board sync has come, as "Syncing board 6,200 / 15,152 files", and after a
/// failed try, which try it was, when the next is, and why it failed. Nil while no sync holds it.
public func syncLine(_ runner: Runner, now: Int64) -> SyncLine? {
  guard let sync = runnerSyncing(runner) else { return nil }
  let count = syncedFiles(sync)
  let label = count.map { "Syncing board \($0)" } ?? "Syncing board"
  let fraction: Double? =
    count == nil || sync.totalFiles == nil || sync.totalFiles == 0
    ? nil : min(1, Double(sync.files) / Double(sync.totalFiles ?? 1))
  guard let error = sync.error else {
    return SyncLine(label: label, fraction: fraction, error: nil)
  }
  let nextTry = sync.nextTryAt.flatMap(epochMilliseconds)
  let next =
    nextTry.map { $0 <= now } ?? true ? "trying again" : "next in \(span((nextTry ?? now) - now))"
  return SyncLine(
    label: "\(label) · try \(sync.attempt) failed, \(next)", fraction: fraction, error: error)
}

/// What a runner's row says of it.
public struct RunnerState: Sendable, Hashable, Decodable {
  public let label: String
  public let detail: String
  public let tone: ReadoutTone
}

/// What a runner's row says of it: away or connected, what of it the user paused, which of its
/// CLIs their limits hold until they lift, and whether it syncs its board copy. A hold under the
/// user's pause is named in the detail alone, since the pause holds those turns already.
public func runnerState(_ runner: Runner, now: Int64) -> RunnerState {
  let pausedClis = runner.clis.filter { runner.pausedClis?[$0.rawValue] != nil }
  let paused: [String] =
    runner.paused.map { ["paused \(ago($0.at, now: now))"] }
    ?? runner.clis.compactMap { cli in
      runner.pausedClis?[cli.rawValue].map { "\(cli.rawValue) paused \(ago($0.at, now: now))" }
    }
  let holds = heldClis(runner, now: now)
  let held = holds.map { hold in
    let what = hold.pool.map { "\(hold.cli.rawValue)'s \(hold.label ?? $0)" } ?? hold.cli.rawValue
    let whose = hold.pool == nil ? "its" : "their"
    let left = until((epochMilliseconds(hold.until) ?? now) - now)
    return "\(what) held by \(whose) limit for \(left)"
  }
  // A CLI held whole or for one pool is named once in the label; the detail names the pool.
  var unpaused: [String] = []
  for hold in holds where !hold.paused && !unpaused.contains(hold.cli.rawValue) {
    unpaused.append(hold.cli.rawValue)
  }
  let heldLabel = unpaused.isEmpty ? [] : ["\(unpaused.joined(separator: ", ")) held"]
  if runner.status != .known(.connected) {
    let away = "away" + (runner.lastSeen.map { ", last seen \(ago($0, now: now))" } ?? "")
    return RunnerState(
      label: runner.paused == nil ? "away" : "away · paused",
      detail: ([away] + paused + held).joined(separator: "; "),
      tone: .amber)
  }
  let sync = runnerSyncing(runner)
  if runner.paused == nil, pausedClis.isEmpty, holds.isEmpty, sync == nil {
    return RunnerState(label: "connected", detail: "connected", tone: .muted)
  }
  let pausedLabel =
    runner.paused != nil
    ? ["paused"]
    : pausedClis.isEmpty ? [] : ["\(pausedClis.map(\.rawValue).joined(separator: ", ")) paused"]
  let syncing = sync.map { ["syncing its board copy since \(ago($0.startedAt, now: now))"] } ?? []
  // A sync alone is the runner's own work on its way, not a hold to look into until a try fails.
  let quiet = runner.paused == nil && pausedClis.isEmpty && unpaused.isEmpty && sync?.error == nil
  return RunnerState(
    label: (pausedLabel + heldLabel + (sync == nil ? [] : ["syncing"])).joined(separator: " · "),
    detail: (["connected"] + paused + held + syncing).joined(separator: "; "),
    tone: quiet ? .secondary : .amber)
}
