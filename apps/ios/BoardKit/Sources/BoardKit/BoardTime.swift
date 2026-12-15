// Times as the web counts them: milliseconds since 1970, as JavaScript's `Date.parse` gives and
// `toISOString` writes, and the words the web's `ago`, `span` (`apps/web/src/lib/format.ts`) and
// `until` (`apps/web/src/board/quota.ts`) say of them. Whole milliseconds, so a comparison at an
// edge, as a quarter of an hour exactly, comes out as the web's does; and English, as the web's.
// `quota.json` in `apps/ios/fixtures/cases` holds the words to the web's.

import Foundation

extension Date {
  /// This time in whole milliseconds since 1970, as JavaScript's `Date.now()` counts it.
  public var epochMilliseconds: Int64 {
    Int64((timeIntervalSince1970 * 1000).rounded())
  }
}

/// `a` over `b`, rounded down, as JavaScript's `Math.floor(a / b)` for whole numbers.
func floorDivision(_ a: Int64, _ b: Int64) -> Int64 {
  let quotient = a / b
  return (a % b != 0 && (a < 0) != (b < 0)) ? quotient - 1 : quotient
}

/// `a` over `b` to the nearest whole number, a half rounded up, as `Math.round(a / b)`.
func roundedDivision(_ a: Int64, _ b: Int64) -> Int64 {
  floorDivision(2 * a + b, 2 * b)
}

/// A number to the nearest whole one, a half rounded up, as `Math.round`. What it is past the whole
/// one below is exact, where `value + 0.5` would round: 0.49999999999999994 stays 0, and 2^52 + 1
/// stays itself.
func jsRound(_ value: Double) -> Double {
  let down = value.rounded(.down)
  return value - down >= 0.5 ? down + 1 : down
}

/// Milliseconds since 1970 of a time as the board writes one, `2026-10-13T12:00:00.000Z`, read as
/// `Date.parse` reads it: the seconds and their fraction may be left out, and a fraction past
/// milliseconds is cut off. Nil for anything else, where `Date.parse` gives `NaN`.
public func epochMilliseconds(_ iso: String) -> Int64? {
  let units = Array(iso.utf8)
  func digits(_ from: Int, _ count: Int) -> Int64? {
    guard from + count <= units.count else { return nil }
    var value: Int64 = 0
    for unit in units[from..<(from + count)] {
      guard unit >= 48, unit <= 57 else { return nil }
      value = value * 10 + Int64(unit - 48)
    }
    return value
  }
  guard units.count >= 17, units.last == UInt8(ascii: "Z"),
    let year = digits(0, 4), units[4] == UInt8(ascii: "-"),
    let month = digits(5, 2), units[7] == UInt8(ascii: "-"),
    let day = digits(8, 2), units[10] == UInt8(ascii: "T"),
    let hour = digits(11, 2), units[13] == UInt8(ascii: ":"),
    let minute = digits(14, 2)
  else { return nil }
  var index = 16
  var second: Int64 = 0
  var milliseconds: Int64 = 0
  if units[index] == UInt8(ascii: ":") {
    guard let read = digits(17, 2) else { return nil }
    second = read
    index = 19
    if units[index] == UInt8(ascii: ".") {
      index += 1
      var count = 0
      while index < units.count - 1 {
        let unit = units[index]
        guard unit >= 48, unit <= 57 else { return nil }
        if count < 3 {
          milliseconds = milliseconds * 10 + Int64(unit - 48)
        }
        count += 1
        index += 1
      }
      guard count > 0 else { return nil }
      for _ in min(count, 3)..<3 {
        milliseconds *= 10
      }
    }
  }
  guard index == units.count - 1, (1...12).contains(month), (1...31).contains(day),
    hour <= 23, minute <= 59, second <= 59
  else { return nil }
  let days = daysFromCivil(year: year, month: month, day: day)
  return ((days * 24 + hour) * 60 + minute) * 60_000 + second * 1000 + milliseconds
}

/// A time as `toISOString` writes it, `2026-10-13T12:00:00.000Z`.
public func isoString(epochMilliseconds: Int64) -> String {
  let days = floorDivision(epochMilliseconds, 86_400_000)
  let rest = epochMilliseconds - days * 86_400_000
  let (year, month, day) = civilFromDays(days)
  func pad(_ value: Int64, _ width: Int) -> String {
    let text = String(value)
    return String(repeating: "0", count: max(0, width - text.count)) + text
  }
  return "\(pad(year, 4))-\(pad(month, 2))-\(pad(day, 2))T\(pad(rest / 3_600_000, 2)):"
    + "\(pad(rest / 60_000 % 60, 2)):\(pad(rest / 1000 % 60, 2)).\(pad(rest % 1000, 3))Z"
}

/// Days since 1970-01-01 of a date in the proleptic Gregorian calendar.
private func daysFromCivil(year: Int64, month: Int64, day: Int64) -> Int64 {
  let y = month <= 2 ? year - 1 : year
  let era = floorDivision(y, 400)
  let yearOfEra = y - era * 400
  let dayOfYear = (153 * (month + (month > 2 ? -3 : 9)) + 2) / 5 + day - 1
  let dayOfEra = yearOfEra * 365 + yearOfEra / 4 - yearOfEra / 100 + dayOfYear
  return era * 146_097 + dayOfEra - 719_468
}

/// The date `days` after 1970-01-01.
private func civilFromDays(_ days: Int64) -> (Int64, Int64, Int64) {
  let z = days + 719_468
  let era = floorDivision(z, 146_097)
  let dayOfEra = z - era * 146_097
  let yearOfEra = (dayOfEra - dayOfEra / 1460 + dayOfEra / 36_524 - dayOfEra / 146_096) / 365
  let dayOfYear = dayOfEra - (365 * yearOfEra + yearOfEra / 4 - yearOfEra / 100)
  let shifted = (5 * dayOfYear + 2) / 153
  let day = dayOfYear - (153 * shifted + 2) / 5 + 1
  let month = shifted < 10 ? shifted + 3 : shifted - 9
  return (yearOfEra + era * 400 + (month <= 2 ? 1 : 0), month, day)
}

/// "3 minutes ago", "yesterday", or "just now" for anything under a minute, as the web's `ago`
/// says it with `Intl.RelativeTimeFormat` in English, its `numeric` set to `auto`.
public func ago(_ iso: String, now: Int64) -> String {
  guard let at = epochMilliseconds(iso) else { return "just now" }
  let seconds = roundedDivision(at - now, 1000)
  let units: [(String, Int64)] = [("day", 86_400), ("hour", 3_600), ("minute", 60)]
  for (unit, size) in units where abs(seconds) >= size {
    let count = roundedDivision(seconds, size)
    if unit == "day", count == -1 { return "yesterday" }
    if unit == "day", count == 1 { return "tomorrow" }
    let words = "\(abs(count)) \(unit)\(abs(count) == 1 ? "" : "s")"
    return count < 0 ? "\(words) ago" : "in \(words)"
  }
  return "just now"
}

/// A length of time as "42s", "4m", or "1h 12m", as the web's `span`.
public func span(_ milliseconds: Int64) -> String {
  let seconds = max(0, roundedDivision(milliseconds, 1000))
  if seconds < 60 {
    return "\(seconds)s"
  }
  let minutes = seconds / 60
  if minutes < 60 {
    return "\(minutes)m"
  }
  return "\(minutes / 60)h \(minutes % 60)m"
}

/// A time to come as "42m", "4h 12m", or "3d 6h", as the web's `until`.
public func until(_ milliseconds: Int64) -> String {
  let minutes = max(1, roundedDivision(milliseconds, 60_000))
  if minutes < 60 {
    return "\(minutes)m"
  }
  let hours = minutes / 60
  if hours < 24 {
    return "\(hours)h \(minutes % 60)m"
  }
  return "\(hours / 24)d \(hours % 24)h"
}
