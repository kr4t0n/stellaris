import Foundation
import Testing

@testable import BoardKit

/// The ports of the web's runner and quota readings run the case tables the web's own
/// `runners.test.ts` and `quota.test.ts` run, `runners.json` and `quota.json`.
@Suite struct RunnerTableTests {
  struct RunnersTable: Decodable {
    let now: String
    let server: String
    let cases: [RunnerCase]
  }

  struct RunnerCase: Decodable {
    let name: String
    let runner: Runner
    let offVersion: Bool
    let identityGap: RunnerMark?
    let cliGaps: [Gap]
    let held: [Held]
    let sync: SyncLine?
    let state: RunnerState
  }

  struct Gap: Decodable, Equatable {
    let cli: String
    let label: String
    let detail: String
  }

  struct Held: Decodable, Equatable {
    let cli: String
    let pool: String?
    let label: String?
    let until: String
    let paused: Bool
  }

  @Test func runnersReadAsOnTheWeb() throws {
    let table = try Fixture.table("runners", as: RunnersTable.self)
    let now = try #require(epochMilliseconds(table.now))
    #expect(table.cases.count > 30)
    for each in table.cases {
      let runner = each.runner
      #expect(offVersion(runner, server: table.server) == each.offVersion, "\(each.name)")
      #expect(identityGap(runner) == each.identityGap, "\(each.name)")
      #expect(
        cliGapMarks(runner).map { Gap(cli: $0.cli.rawValue, label: $0.label, detail: $0.detail) }
          == each.cliGaps, "\(each.name)")
      #expect(
        heldClis(runner, now: now).map {
          Held(
            cli: $0.cli.rawValue, pool: $0.pool, label: $0.label, until: $0.until,
            paused: $0.paused)
        } == each.held, "\(each.name)")
      #expect(syncLine(runner, now: now) == each.sync, "\(each.name)")
      #expect(runnerState(runner, now: now) == each.state, "\(each.name)")
    }
  }

  struct QuotaTable: Decodable {
    let now: String
    let quotas: [QuotaCase]
    let rows: [RowsCase]
    let until: [Milliseconds]
    let span: [Milliseconds]
    let ago: [Ago]
  }

  struct QuotaCase: Decodable {
    let name: String
    let quota: CliQuota
    let level: QuotaLevel
    let words: String
    let wordsTone: ReadoutTone
    let stale: Bool
    let balance: String?
    let windows: [Window]
    let state: QuotaRowState
  }

  struct Window: Decodable, Equatable {
    let name: String
    let percent: Double?
    let label: String
    let reset: String
    let high: Bool
    let tone: MeterTone?
  }

  struct RowsCase: Decodable {
    let name: String
    let runners: [Runner]
    let rows: [Row]
  }

  struct Row: Decodable, Equatable {
    let cli: String
    let runners: [String]
    let connected: Bool
    let reported: Bool
    let state: QuotaRowState
  }

  struct Milliseconds: Decodable {
    let ms: Int64
    let text: String
  }

  struct Ago: Decodable {
    let at: String
    let text: String
  }

  @Test func plansReadAsOnTheWeb() throws {
    let table = try Fixture.table("quota", as: QuotaTable.self)
    let now = try #require(epochMilliseconds(table.now))
    #expect(table.quotas.count > 25)
    for each in table.quotas {
      let quota = each.quota
      let words = quotaWords(quota, now: now)
      #expect(words.level == each.level, "\(each.name)")
      #expect(words.words == each.words, "\(each.name)")
      #expect(words.tone == each.wordsTone, "\(each.name)")
      #expect(quotaStale(quota, now: now) == each.stale, "\(each.name)")
      #expect(quotaBalance(quota) == each.balance, "\(each.name)")
      #expect(
        quota.windows.map { window in
          let reading = windowReading(window, now: now)
          return Window(
            name: reading.name, percent: reading.percent, label: reading.label,
            reset: reading.reset, high: reading.high, tone: meterTone(quota, window, now: now))
        } == each.windows, "\(each.name)")
      let row = QuotaRow(cli: .known(.claude), runners: ["pod"], quota: quota, connected: true)
      #expect(quotaRowState(row, now: now) == each.state, "\(each.name)")
    }
  }

  @Test func rowsGroupAsOnTheWeb() throws {
    let table = try Fixture.table("quota", as: QuotaTable.self)
    let now = try #require(epochMilliseconds(table.now))
    for each in table.rows {
      #expect(
        quotaRows(each.runners).map { row in
          Row(
            cli: row.cli.rawValue, runners: row.runners, connected: row.connected,
            reported: row.quota != nil, state: quotaRowState(row, now: now))
        } == each.rows, "\(each.name)")
    }
  }

  @Test func timesReadAsOnTheWeb() throws {
    let table = try Fixture.table("quota", as: QuotaTable.self)
    let now = try #require(epochMilliseconds(table.now))
    #expect(table.until.map { BoardKit.until($0.ms) } == table.until.map(\.text))
    #expect(table.span.map { BoardKit.span($0.ms) } == table.span.map(\.text))
    #expect(table.ago.map { BoardKit.ago($0.at, now: now) } == table.ago.map(\.text))
  }

  @Test func timesParseAsDateParseDoes() {
    #expect(epochMilliseconds("1970-01-01T00:00:00.000Z") == 0)
    #expect(epochMilliseconds("2026-10-13T12:00:00.000Z") == 1_791_892_800_000)
    #expect(epochMilliseconds("2026-10-13T12:00:00Z") == 1_791_892_800_000)
    #expect(epochMilliseconds("2026-10-13T12:00Z") == 1_791_892_800_000)
    #expect(epochMilliseconds("2026-12-12T10:00:00.7329Z") == 1_797_069_600_732)
    #expect(epochMilliseconds("2026-12-12T10:00:00.7Z") == 1_797_069_600_700)
    #expect(epochMilliseconds("1969-12-31T23:59:59.999Z") == -1)
    #expect(epochMilliseconds("2028-02-29T00:00:00.000Z") == 1_835_395_200_000)
    for wrong in [
      "", "soon", "2026-10-13", "2026-10-13T12:00:00.000", "2026-13-01T00:00:00Z",
      "2026-10-13T12:00:00.Z", "2026-10-13T12:00:00+00:00",
    ] {
      #expect(epochMilliseconds(wrong) == nil, "\(wrong)")
    }
    for milliseconds: Int64 in [0, -1, 1_791_892_800_000, 1_797_069_600_732, 1_835_395_200_000] {
      #expect(epochMilliseconds(isoString(epochMilliseconds: milliseconds)) == milliseconds)
    }
    #expect(isoString(epochMilliseconds: -1) == "1969-12-31T23:59:59.999Z")
    #expect(isoString(epochMilliseconds: 1_797_069_600_732) == "2026-12-12T10:00:00.732Z")
  }
}
