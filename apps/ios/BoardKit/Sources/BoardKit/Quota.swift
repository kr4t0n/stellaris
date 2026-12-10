// A CLI's plan quota as the runners screen reads it: ports of `packages/shared/src/quota.ts`
// (`windowName`, `windowCurrent`, `quotaLevel`, `limitHold`, `poolHolds`, `sameQuotaNumbers`) and
// of the web's `apps/web/src/board/quota.ts` (`quotaStale`, `quotaRows`, `windowReading`,
// `quotaWords`, `meterTone`, `quotaBalance`, `quotaRowState`), each for a CLI as a whole: the app
// has no citizen's view, so nothing reads a quota for one pool of a CLI's models. Both run
// `apps/ios/fixtures/cases/quota.json`, so a change to either changes the table and the other.

import Foundation

/// A window used this much or more reads as a warning, short of the CLI saying so itself.
public let quotaWarningPercent: Double = 80

/// Numbers older than this read as old; the web reads them again when its runners view opens.
public let quotaStaleMilliseconds: Int64 = 15 * 60_000

/// How long a limit whose reset the CLI did not give holds its turns, from when it was reported.
public let unknownLimitHoldMilliseconds: Int64 = 30 * 60_000

/// The tone a readout is drawn in, as the web's text colours name it.
public enum ReadoutTone: String, Sendable, Hashable, Decodable {
  case muted, secondary, amber, red
}

private let windowNames: [String: String] = [
  "five_hour": "5h",
  "seven_day": "7d",
  "seven_day_opus": "7d opus",
  "seven_day_sonnet": "7d sonnet",
  "seven_day_oauth_apps": "7d apps",
  "seven_day_overage_included": "7d extra",
  "overage": "extra usage",
]

/// A window's length as a name reads it, as `5h` or `7d`.
private func lengthName(_ minutes: Int) -> String {
  minutes % 1_440 == 0
    ? "\(minutes / 1_440)d" : minutes % 60 == 0 ? "\(minutes / 60)h" : "\(minutes)m"
}

/// A window's short name in lowercase: Claude's by its key, a labelled one by its length and
/// label, as a model's `7d fable` or agy's `5h gemini models`, or its label alone when its length
/// is unknown, and Codex's by its length, as `5h` or `7d`.
public func windowName(_ window: QuotaWindow) -> String {
  if let label = window.label {
    let lower = label.lowercased()
    return window.minutes.map { "\(lengthName($0)) \(lower)" } ?? lower
  }
  if let named = windowNames[window.key] {
    return named
  }
  return window.minutes.map(lengthName) ?? window.key
}

/// Whether a window still counts: one whose reset has passed has started afresh since it was read.
public func windowCurrent(_ window: QuotaWindow, now: Int64) -> Bool {
  guard let resetsAt = window.resetsAt else { return true }
  return (epochMilliseconds(resetsAt) ?? Int64.min) > now
}

/// How a CLI's quota reads now, as a whole.
public enum QuotaLevel: String, Sendable, Hashable, Decodable {
  case ok, warning, limited, none
}

/// How a CLI's quota reads now: `limited` while its limit holds, `warning` when the CLI warns or a
/// current window is at `quotaWarningPercent` or more, `none` for a login without plan limits.
public func quotaLevel(_ quota: CliQuota, now: Int64) -> QuotaLevel {
  if quota.status == .known(.none) {
    return .none
  }
  if quota.status == .known(.limited),
    quota.limitedUntil.map({ (epochMilliseconds($0) ?? Int64.min) > now }) ?? true
  {
    return .limited
  }
  let high = quota.windows.contains { window in
    windowCurrent(window, now: now)
      && (window.usedPercent.map { $0 >= quotaWarningPercent } ?? false)
  }
  return quota.status == .known(.warning) || high ? .warning : .ok
}

/// Until when a limit holds a CLI's turns, and whether the CLI gave that time.
public struct LimitHold: Sendable, Hashable {
  public let until: String
  public let known: Bool
}

/// Whether a quota's limit stops its CLI's turns. A Claude login's usage read with extra usage
/// turned on does not: the read calls a spent window a limit whether extra usage covers it or not.
private func stopsTurns(_ quota: CliQuota) -> Bool {
  quota.status == .known(.limited)
    && !(quota.source == .known(.read) && quota.extraUsage?.enabled == true)
}

/// Until when a limit reported at `observedAt` holds: its reset, or half an hour on.
private func holdOf(_ limitedUntil: String?, observedAt: String, now: Int64) -> LimitHold? {
  let until: String
  if let limitedUntil {
    until = limitedUntil
  } else {
    guard let observed = epochMilliseconds(observedAt) else { return nil }
    until = isoString(epochMilliseconds: observed + unknownLimitHoldMilliseconds)
  }
  return (epochMilliseconds(until) ?? Int64.min) > now
    ? LimitHold(until: until, known: limitedUntil != nil) : nil
}

/// Until when a CLI's own limit holds its turns on the runner that reported it, or nil while
/// they may go: until the reset the CLI gave, or half an hour after a limit it gave none for.
public func limitHold(_ quota: CliQuota, now: Int64) -> LimitHold? {
  stopsTurns(quota) ? holdOf(quota.limitedUntil, observedAt: quota.observedAt, now: now) : nil
}

/// A pool's limit holding its models' turns now.
public struct PoolHold: Sendable, Hashable {
  public let until: String
  public let known: Bool
  public let pool: String
  public let label: String?
}

/// Each pool whose own limit holds its models' turns now, in the order the CLI reported them.
public func poolHolds(_ quota: CliQuota, now: Int64) -> [PoolHold] {
  (quota.pools ?? []).compactMap { pool in
    guard pool.limited,
      let hold = holdOf(pool.limitedUntil, observedAt: pool.observedAt, now: now)
    else { return nil }
    return PoolHold(until: hold.until, known: hold.known, pool: pool.key, label: pool.label)
  }
}

/// Text sorted as JavaScript's `toSorted()` sorts it, by UTF-16 code units.
private func sortedAsJavaScript(_ texts: [String]) -> [String] {
  texts.sorted { Array($0.utf16).lexicographicallyPrecedes(Array($1.utf16)) }
}

/// What two reports are compared by: each window's whole percent and reset to the minute, and
/// each pool's limit and its end.
private func readings(_ quota: CliQuota) -> String {
  let windows = quota.windows.map { window in
    let used = window.usedPercent.map { String(Int(jsRound($0))) } ?? "?"
    let reset =
      window.resetsAt.map { at in
        epochMilliseconds(at).map { String(roundedDivision($0, 60_000)) } ?? "NaN"
      } ?? "?"
    return "\(window.key)=\(used)@\(reset)"
  }
  let pools = (quota.pools ?? []).map { pool in
    "\(pool.key):\(pool.limited ? "limited" : "open")@\(pool.limitedUntil ?? "?")"
  }
  return (sortedAsJavaScript(windows) + sortedAsJavaScript(pools)).joined(separator: ",")
}

/// Whether two runners' reports of one CLI show the same numbers, most likely one login's: the
/// same plan, status, and limit, the same windows at the same whole percent resetting the same
/// minute, and the same pools' limits. Reports whose windows name no reset never match.
public func sameQuotaNumbers(_ a: CliQuota, _ b: CliQuota) -> Bool {
  a.windows.contains { $0.resetsAt != nil } && a.plan == b.plan && a.status == b.status
    && a.limitedUntil == b.limitedUntil && readings(a) == readings(b)
}

/// Whether a CLI's numbers are old: never reported, or reported a quarter of an hour ago or more.
public func quotaStale(_ quota: CliQuota?, now: Int64) -> Bool {
  guard let quota else { return true }
  guard let observed = epochMilliseconds(quota.observedAt) else { return false }
  return now - observed >= quotaStaleMilliseconds
}

/// One CLI login's quota as the runners screen lists it. Runners whose reports show the same
/// numbers share a row, the first runner's report shown.
public struct QuotaRow: Sendable, Hashable {
  public let cli: OrUnknown<CliKind>
  public internal(set) var runners: [String]
  public let quota: CliQuota?
  /// Whether the first runner is connected.
  public let connected: Bool
}

/// Each runner's CLIs, in the order the runners and their CLIs come, runners with the same numbers
/// for a CLI in one row.
public func quotaRows(_ runners: [Runner]) -> [QuotaRow] {
  var rows: [QuotaRow] = []
  for runner in runners {
    for cli in runner.clis {
      let quota = runner.quotas?[cli.rawValue]
      let same = quota.flatMap { quota in
        rows.firstIndex { row in
          row.cli == cli && row.quota.map { sameQuotaNumbers($0, quota) } == true
        }
      }
      if let same {
        rows[same].runners.append(runner.name)
      } else {
        rows.append(
          QuotaRow(
            cli: cli, runners: [runner.name], quota: quota,
            connected: runner.status == .known(.connected)))
      }
    }
  }
  return rows
}

/// One window as a meter reads it: its name, how full, and when it starts afresh.
public struct WindowReading: Sendable, Hashable, Decodable {
  public let name: String
  /// Percent used, 0 to 100 for the bar, or nil when unknown or reset since it was read.
  public let percent: Double?
  public let label: String
  public let reset: String
  public let high: Bool
}

/// One window's meter. The percent is shown rounded down, so a label reads 80% exactly when the
/// window is at `quotaWarningPercent`, where it turns amber.
public func windowReading(_ window: QuotaWindow, now: Int64) -> WindowReading {
  let name = windowName(window)
  guard windowCurrent(window, now: now) else {
    return WindowReading(
      name: name, percent: nil, label: "reset", reset: "reset since read", high: false)
  }
  let used = window.usedPercent
  let reset = window.resetsAt.map { at in
    "resets in \(until((epochMilliseconds(at) ?? now) - now))"
  }
  return WindowReading(
    name: name,
    percent: used.map { min(100, $0) },
    label: used.map { "\(Int($0.rounded(.down)))%" } ?? "?",
    reset: reset ?? "",
    high: used.map { $0 >= quotaWarningPercent } ?? false)
}

/// What a quota says as a whole, in words, and the tone it reads in.
public struct QuotaWords: Sendable, Hashable {
  public let level: QuotaLevel
  public let words: String
  public let tone: ReadoutTone
}

/// What a CLI's quota says as a whole: limited for as long as its limit holds, near a limit, or
/// nothing, but for a login with no plan limits.
public func quotaWords(_ quota: CliQuota, now: Int64) -> QuotaWords {
  let level = quotaLevel(quota, now: now)
  switch level {
  case .limited:
    let words =
      quota.limitedUntil.map { "limited for \(until((epochMilliseconds($0) ?? now) - now))" }
      ?? "limited"
    return QuotaWords(level: level, words: words, tone: .red)
  case .warning:
    return QuotaWords(level: level, words: "near a limit", tone: .amber)
  case .none:
    return QuotaWords(level: level, words: "no plan limits reported", tone: .muted)
  case .ok:
    return QuotaWords(level: level, words: "", tone: .muted)
  }
}

/// What colours a window's bar, beside the CLI's own colour.
public enum MeterTone: String, Sendable, Hashable, Decodable {
  /// A window used up, or the one a limit names while it holds: red.
  case limit
  /// A window near full: amber.
  case high
}

/// What colours a window's bar, or nil for the CLI's own colour.
public func meterTone(_ quota: CliQuota, _ window: QuotaWindow, now: Int64) -> MeterTone? {
  let binding = quotaWords(quota, now: now).level == .limited ? quota.limitedBy : nil
  let reading = windowReading(window, now: now)
  if window.key == binding || (reading.percent ?? 0) >= 100 {
    return .limit
  }
  return reading.high ? .high : nil
}

/// A string read as a number, as JavaScript's `Number` reads one: blanks around it dropped, none
/// at all zero, a decimal with an exponent or `Infinity`, or a whole number in hexadecimal, octal,
/// or binary after `0x`, `0o`, or `0b` in either case and with no sign, else `NaN`.
private func numberAsJavaScript(_ text: String) -> Double {
  let trimmed = trimmedAsJavaScript(text)
  if trimmed.isEmpty {
    return 0
  }
  let radixes: [(String, Int)] = [("0x", 16), ("0o", 8), ("0b", 2)]
  if let radix = radixes.first(where: { trimmed.lowercased().hasPrefix($0.0) })?.1 {
    return wholeNumber(trimmed.dropFirst(2), radix: radix)
  }
  let unsigned =
    trimmed.hasPrefix("-") || trimmed.hasPrefix("+") ? trimmed.dropFirst() : trimmed[...]
  if unsigned == "Infinity" {
    return trimmed.hasPrefix("-") ? -.infinity : .infinity
  }
  guard unsigned.wholeMatch(of: #/(?:[0-9]+\.?[0-9]*|\.[0-9]+)(?:[eE][+-]?[0-9]+)?/#) != nil,
    let value = Double(trimmed)
  else { return .nan }
  return value
}

/// ASCII digits in `radix` read as a whole number, `NaN` for none or any other character; exact up
/// to `UInt64`'s range, and summed as a double past it.
private func wholeNumber(_ digits: Substring, radix: Int) -> Double {
  guard !digits.isEmpty else { return .nan }
  var exact: UInt64? = 0
  var value = 0.0
  for character in digits {
    guard character.isASCII, let digit = character.hexDigitValue, digit < radix else {
      return .nan
    }
    value = value * Double(radix) + Double(digit)
    exact = exact.flatMap { sum in
      let (shifted, over) = sum.multipliedReportingOverflow(by: UInt64(radix))
      let (next, carried) = shifted.addingReportingOverflow(UInt64(digit))
      return over || carried ? nil : next
    }
  }
  // Spelled out, since `Double.init` alone takes `init(bitPattern:)` for a `UInt64`.
  return exact.map { Double($0) } ?? value
}

/// A number as `toLocaleString("en")` writes it: its shortest digits, at most three of them after
/// the point, a half rounded away from zero, with commas between thousands.
private func englishNumber(_ value: Double) -> String {
  if value.isNaN { return "NaN" }
  if value.isInfinite { return value < 0 ? "-∞" : "∞" }
  // The shortest digits that read back as the value, as Swift and JavaScript both find them.
  let described = String(describing: abs(value))
  let parts = described.split(separator: "e", maxSplits: 1)
  let mantissa = parts[0]
  let exponent = parts.count > 1 ? Int(parts[1]) ?? 0 : 0
  let pieces = mantissa.split(separator: ".", maxSplits: 1, omittingEmptySubsequences: false)
  var digits = Array((pieces[0] + (pieces.count > 1 ? pieces[1] : "")).utf8).map { Int($0) - 48 }
  // Where the point goes among the digits.
  var point = pieces[0].count + exponent
  if point < 0 {
    digits = Array(repeating: 0, count: -point) + digits
    point = 0
  }
  if digits.count < point {
    digits += Array(repeating: 0, count: point - digits.count)
  }
  // Three digits after the point, the rest rounding the last away from zero.
  let kept = point + 3
  if digits.count > kept {
    let up = digits[kept] >= 5
    digits = Array(digits[..<kept])
    if up {
      var index = kept - 1
      while index >= 0 {
        if digits[index] == 9 {
          digits[index] = 0
          index -= 1
        } else {
          digits[index] += 1
          break
        }
      }
      if index < 0 {
        digits.insert(1, at: 0)
        point += 1
      }
    }
  }
  let whole = digits[..<point].drop { $0 == 0 }
  var fraction = Array(digits[point...])
  while fraction.last == 0 {
    fraction.removeLast()
  }
  var integer = whole.isEmpty ? "0" : whole.map(String.init).joined()
  var grouped = ""
  while integer.count > 3 {
    grouped = "," + integer.suffix(3) + grouped
    integer = String(integer.dropLast(3))
  }
  let sign = value < 0 ? "-" : ""
  let decimals = fraction.isEmpty ? "" : "." + fraction.map(String.init).joined()
  return sign + integer + grouped + decimals
}

/// An amount in a currency's minor units as `(minor / 100).toFixed(2)` writes it: the hundredths
/// nearest the double `minor / 100` holds, a tie the larger, read from that double exactly, so
/// 267.5 writes 2.67 as JavaScript does, the double for 2.675 being 2.67499….
private func money(_ minor: Double) -> String {
  let value = minor / 100
  let cents =
    hundredths(abs(value)) ?? UInt64((abs(value) * 100).rounded(.toNearestOrAwayFromZero))
  let rest = String(cents % 100)
  return "\(value < 0 ? "-" : "")\(cents / 100).\(rest.count == 1 ? "0" + rest : rest)"
}

/// The whole hundredths nearest a finite double of 0 or more, a tie the larger, worked out from its
/// significand and exponent without rounding; nil for one too large to work out so.
private func hundredths(_ value: Double) -> UInt64? {
  guard value.isFinite, value > 0 else { return 0 }
  // The value is `significand` times 2 to the power `exponent`.
  let subnormal = value.exponentBitPattern == 0
  let significand = value.significandBitPattern | (subnormal ? 0 : 1 << 52)
  let exponent = (subnormal ? 1 : Int(value.exponentBitPattern)) - 1075
  let scaled = significand * 100
  if exponent >= 0 {
    guard exponent < 4 else { return nil }
    return scaled << UInt64(exponent)
  }
  let shift = -exponent
  // Past 62 places the remainder is below a half of the unit, so it rounds to nothing.
  guard shift < 63 else { return 0 }
  let whole = scaled >> UInt64(shift)
  let remainder = scaled & ((1 << UInt64(shift)) - 1)
  return remainder >= 1 << UInt64(shift - 1) ? whole + 1 : whole
}

/// Codex's credits, or Claude's extra usage in its currency's minor units, when the plan has them.
public func quotaBalance(_ quota: CliQuota) -> String? {
  if let credits = quota.credits {
    if credits.unlimited {
      return "unlimited credits"
    }
    guard let balance = credits.balance else { return nil }
    let amount = numberAsJavaScript(balance)
    return amount.isNaN ? nil : "credits \(englishNumber(amount))"
  }
  guard let extra = quota.extraUsage, extra.enabled, let used = extra.usedCredits else {
    return nil
  }
  let currency = extra.currency.map { " \($0)" } ?? ""
  let limit = extra.monthlyLimit.map { " of \(money($0))\(currency)" } ?? ""
  return "extra usage \(money(used))\(currency)\(limit)"
}

/// What a quota row says beside its CLI: its words and how old its numbers are, the detail a
/// screen reader adds, and the tone.
public struct QuotaRowState: Sendable, Hashable, Decodable {
  public let words: String
  public let detail: String
  public let tone: ReadoutTone
}

/// What a row of the runners screen's quota says: unknown, or its quota's words and how old its
/// numbers are, which read muted once old unless they have words of their own. The app reads
/// nothing of a CLI, so a read under way or failed, which the web's view adds, never shows.
public func quotaRowState(_ row: QuotaRow, now: Int64) -> QuotaRowState {
  guard let quota = row.quota else {
    return QuotaRowState(
      words: "unknown",
      detail: row.connected
        ? "nothing reported yet" : "nothing reported yet, and the runner is away",
      tone: .muted)
  }
  let said = quotaWords(quota, now: now)
  let age = "as of \(ago(quota.observedAt, now: now))"
  let from = quota.source == .known(.read) ? "read on request" : "reported by a turn"
  return QuotaRowState(
    words: said.words.isEmpty ? age : "\(said.words) · \(age)",
    detail: "\(from) at \(quota.observedAt)",
    tone: quotaStale(quota, now: now) && said.words.isEmpty ? .muted : said.tone)
}
