import UIKit
import XCTest

/// The runners screen under Board: a row per runner, with what its account or a CLI lacks there
/// and its state, then each CLI login's plan quota with how old its numbers are.
final class RunnersUITests: ShellTestCase {
  /// Board's Runners row opens the runners, counted by state in a line that shows whole, connected
  /// ones first; a runner's row says its agy is signed out and its release isn't the server's, and
  /// the quota says how old its numbers are, runners reporting the same numbers in one row, and
  /// reads each reset's own time.
  @MainActor func testOpensTheRunnersFromBoard() {
    let app = launch()
    signIn(app)
    expectGeneral(app)
    tab(app, "Board")
    pick(app, "runners")
    let rig = app.descendants(matching: .any)["runner-rig"].firstMatch
    XCTAssertTrue(rig.waitForExistence(timeout: 20), "the runners screen lists no rig")
    XCTAssertTrue(rig.label.contains("has no sign-in"), "rig's row doesn't say agy is signed out")
    XCTAssertTrue(
      rig.label.contains("not the server's"), "rig's row doesn't say its release is another")
    keepScreen("runners")
    // A line cut short still reads whole here, so the lines its frame has room for must hold what
    // its words take.
    let counts = app.staticTexts.matching(
      NSPredicate(format: "label CONTAINS %@", "with a CLI missing or signed out")
    ).firstMatch
    XCTAssertTrue(counts.waitForExistence(timeout: 20), "the screen doesn't count its runners")
    let font = UIFont.preferredFont(forTextStyle: .footnote)
    let words = (counts.label as NSString).size(withAttributes: [.font: font]).width
    let lines = (counts.frame.height / font.lineHeight).rounded()
    XCTAssertGreaterThanOrEqual(
      lines * counts.frame.width, words,
      "the counts are cut: \(lines) lines of \(counts.frame.width) points for \(words) points")

    let studio = app.descendants(matching: .any)["runner-studio"].firstMatch
    let laptop = app.descendants(matching: .any)["runner-laptop"].firstMatch
    for _ in 0..<4 where !laptop.exists {
      app.swipeUp(velocity: .slow)
    }
    XCTAssertTrue(laptop.waitForExistence(timeout: 20), "the runners screen lists no laptop")
    XCTAssertLessThan(
      studio.frame.minY, laptop.frame.minY, "an away runner comes before a connected one")

    let shared = app.descendants(matching: .any)["quota-claude-runner-1"].firstMatch
    for _ in 0..<6 where !shared.exists {
      app.swipeUp()
    }
    XCTAssertTrue(
      shared.waitForExistence(timeout: 20), "the quota lists no row for runner-1's Claude")
    XCTAssertTrue(
      app.staticTexts.matching(
        NSPredicate(format: "label CONTAINS %@", "Same numbers on runner-1 and laptop")
      )
      .firstMatch.exists,
      "runner-1's and laptop's Claude numbers don't share a row")
    // Reported 22 minutes before the screen read them, and counted again every 30 seconds since.
    let age = NSPredicate(format: "label MATCHES %@", "as of 2[2-5] minutes ago, .*")
    XCTAssertTrue(
      app.staticTexts.matching(age).firstMatch.exists,
      "runner-1's Codex numbers don't say how old they are")
    // A window reads as its name, how full, and when it resets, with the reset's own time.
    let window = app.descendants(matching: .any)
      .matching(NSPredicate(format: "label BEGINSWITH %@", "7d, 46%, resets in")).firstMatch
    for _ in 0..<4 where !window.exists {
      app.swipeUp()
    }
    XCTAssertTrue(window.waitForExistence(timeout: 20), "runner-1's Codex window reads no reset")
    XCTAssertTrue(window.label.contains(", at "), "a window doesn't read the reset's own time")
    keepScreen("runners-quota")
  }
}
