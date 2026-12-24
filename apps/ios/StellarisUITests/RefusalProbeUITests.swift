import XCTest

/// Where each sheet's refusal stands against the keyboard, for each way of showing it.
final class RefusalProbeUITests: ShellTestCase {
  private let exportView = "00000000000000000000000010"
  private let reallocation = "00000000000000000000000008"
  private let log = "/tmp/reveal-\(UUID().uuidString).log"
  private let long =
    "The reason runs on for as long as the field shows before it scrolls inside itself, which is "
    + "six lines at most: one reviewer keeps up for now, the queue is short, and a second one "
    + "would wait for work on most days, so ask again once the queue has grown past a week."

  @MainActor func testDecideNone() { decide("none", tree: true) }
  @MainActor func testDecideNow() { decide("now") }
  @MainActor func testDecideYield() { decide("yield") }
  @MainActor func testDecideInset() { decide("inset") }
  @MainActor func testDecideAnchor() { decide("anchor") }
  @MainActor func testDecideLongNow() { decide("now", reason: long) }
  @MainActor func testOthersNone() { others("none") }
  @MainActor func testOthersNow() { others("now") }
  @MainActor func testOthersInset() { others("inset") }
  @MainActor func testLargestNone() { largest("none") }
  @MainActor func testLargestNow() { largest("now") }
  @MainActor func testLargestInset() { largest("inset") }

  @MainActor private func start(_ mode: String, largest: Bool = false) -> XCUIApplication {
    var app = open(mode, reset: true)
    signIn(app, token: "refused-sheets")
    expectGeneral(app)
    if largest {
      app.terminate()
      app = open(
        mode, reset: false,
        arguments: [
          "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
        ])
      expectGeneral(app)
    }
    continueAfterFailure = true
    return app
  }

  @MainActor private func open(_ mode: String, reset: Bool, arguments: [String] = [])
    -> XCUIApplication
  {
    continueAfterFailure = false
    let app = XCUIApplication()
    app.launchEnvironment["STELLARIS_FAKE_BOARD"] = URL(fileURLWithPath: #filePath)
      .deletingLastPathComponent().deletingLastPathComponent()
      .appendingPathComponent("fixtures/api").path
    app.launchEnvironment["REVEAL"] = mode
    app.launchEnvironment["REVEAL_LOG"] = log
    if reset {
      app.launchArguments.append("-StellarisReset")
    }
    app.launchArguments += arguments
    app.launch()
    return app
  }

  @MainActor private func decide(_ mode: String, reason text: String? = nil, tree: Bool = false) {
    let app = start(mode)
    tab(app, "Needs you")
    pick(app, "proposal-\(reallocation)")
    let name = "decide-\(mode)\(text == nil ? "" : "-long")"
    approve(app, text ?? "Worth a try.", "\(name)-approve-at-once")
    if tree {
      print("reveal-tree: \(app.keyboards.firstMatch.debugDescription)")
      for (index, view) in app.scrollViews.allElementsBoundByIndex.prefix(4).enumerated() {
        print("reveal-tree: scroll view \(index) '\(view.identifier)' \(view.frame)")
      }
    }
    pick(app, "decision-cancel")
    reject(app, text ?? "One reviewer keeps up for now.", "\(name)-reject-late")
    // Swiped away with its refusal, and opened again: the keyboard comes up over it.
    dragAway(app, app.navigationBars["Decide"].firstMatch)
    XCTAssertTrue(
      app.textFields["decision-reason"].firstMatch.waitForNonExistence(timeout: 20))
    pick(app, "decide")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    watch(app, "decision-failed", "decision-reason", "\(name)-reopened", for: 4)
  }

  @MainActor private func approve(_ app: XCUIApplication, _ text: String, _ name: String) {
    pick(app, "decide")
    let reason = app.textFields["decision-reason"].firstMatch
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    reason.typeText(text)
    press(app, "decision-confirm")
    watch(app, "decision-failed", "decision-reason", name, for: 4)
  }

  @MainActor private func reject(_ app: XCUIApplication, _ text: String, _ name: String) {
    pick(app, "decide")
    let reason = app.textFields["decision-reason"].firstMatch
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet again")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    app.segmentedControls.firstMatch.buttons["Reject"].tap()
    reason.typeText(text)
    press(app, "decision-confirm")
    watch(app, "decision-failed", "decision-reason", name, for: 14)
  }

  @MainActor private func others(_ mode: String, largest: Bool = false) {
    let app = start(mode, largest: largest)
    let size = largest ? "-largest" : ""
    thread(app, "thread-\(mode)\(size)")
    if !largest {
      advance(app, "advance-\(mode)")
    }
  }

  @MainActor private func thread(_ app: XCUIApplication, _ name: String) {
    pick(app, "new-thread")
    let title = app.textFields["thread-title"].firstMatch
    XCTAssertTrue(title.waitForExistence(timeout: 20), "New thread opens no sheet")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    title.typeText(String(long.prefix(200)))
    press(app, "open-thread")
    watch(app, "thread-failed", "thread-title", name, for: 4)
    app.buttons["Cancel"].firstMatch.tap()
    XCTAssertTrue(title.waitForNonExistence(timeout: 20))
  }

  @MainActor private func advance(_ app: XCUIApplication, _ name: String) {
    tab(app, "Needs you")
    pick(app, "stage-\(exportView)")
    pick(app, "advance")
    let note = app.textFields["advance-note"].firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 20), "Advance opens no sheet")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    // Short first: the board's own words are long.
    note.typeText("Approved.")
    press(app, "advance-confirm")
    watch(app, "advance-failed", "advance-note", "\(name)-short", for: 4)
    note.typeText(" " + long)
    press(app, "advance-confirm")
    watch(app, "advance-failed", "advance-note", "\(name)-long", for: 4)
  }

  @MainActor private func largest(_ mode: String) {
    let app = start(mode, largest: true)
    let name = "\(mode)-largest"
    pick(app, "new-thread")
    let title = app.textFields["thread-title"].firstMatch
    XCTAssertTrue(title.waitForExistence(timeout: 20), "New thread opens no sheet")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    title.typeText("Release checklist")
    press(app, "open-thread")
    watch(app, "thread-failed", "thread-title", "thread-\(name)", for: 4)
    app.buttons["Cancel"].firstMatch.tap()
    XCTAssertTrue(title.waitForNonExistence(timeout: 20))
    tab(app, "Needs you")
    let row = app.buttons["proposal-\(reallocation)"].firstMatch
    dragUpTo(app, row)
    row.tap()
    approve(app, "Worth a try.", "decide-\(name)-approve-at-once")
    pick(app, "decision-cancel")
    reject(app, "One reviewer keeps up for now.", "decide-\(name)-reject-late")
    pick(app, "decision-cancel")
    tab(app, "Needs you")
    let stage = app.buttons["stage-\(exportView)"].firstMatch
    dragUpTo(app, stage)
    stage.tap()
    pick(app, "advance")
    let note = app.textFields["advance-note"].firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 20), "Advance opens no sheet")
    _ = app.keyboards.firstMatch.waitForExistence(timeout: 10)
    note.typeText("Approved.")
    press(app, "advance-confirm")
    watch(app, "advance-failed", "advance-note", "advance-\(name)", for: 4)
    // What typing on does to the view.
    note.typeText(" Go on")
    watch(app, "advance-failed", "advance-note", "advance-\(name)-typed", for: 1)
  }

  /// Presses `button` with the app's log emptied.
  @MainActor private func press(_ app: XCUIApplication, _ button: String) {
    try? FileManager.default.removeItem(atPath: log)
    print("reveal: press \(button) at \(stamp())")
    pick(app, button)
  }

  private func stamp() -> String { String(format: "%.2f", Date.now.timeIntervalSince1970) }

  /// Prints the keyboard's, the refusal's, and the field's frames as each changes for `seconds`,
  /// then the app's own log, with a picture once the refusal is there and one at the end.
  @MainActor private func watch(
    _ app: XCUIApplication, _ refusal: String, _ field: String, _ name: String, for seconds: Double
  ) {
    let keyboard = app.keyboards.firstMatch
    let words = app.staticTexts[refusal].firstMatch
    let box = app.textFields[field].firstMatch
    let start = Date.now
    var last = ""
    var kept = false
    func frame(_ element: XCUIElement) -> String {
      guard element.exists else {
        return "none"
      }
      let frame = element.frame
      return "\(Int(frame.minY))-\(Int(frame.maxY))"
    }
    while Date.now.timeIntervalSince(start) < seconds {
      let there = words.exists
      let line =
        "keyboard \(frame(keyboard)) refusal \(frame(words)) hittable \(there && words.isHittable)"
        + " field \(frame(box)) enabled \(box.exists && box.isEnabled)"
      if line != last {
        print("reveal: \(name) \(stamp()) \(line)")
        last = line
      }
      if there, !kept {
        kept = true
        keepScreen("\(name)-first")
      }
      RunLoop.current.run(until: .now.addingTimeInterval(0.1))
    }
    keepScreen("\(name)-end")
    let window = app.windows.firstMatch.frame
    let top = keyboard.exists ? keyboard.frame.minY - 44 : window.maxY
    let shown = words.exists && words.frame.maxY <= top + 1 && words.frame.minY >= 0
    print("reveal-result: \(name) \(shown ? "ABOVE" : "HIDDEN") top \(Int(top)) \(last)")
    let lines = (try? String(contentsOfFile: log, encoding: .utf8)) ?? "no log\n"
    for line in lines.split(separator: "\n") {
      print("reveal-app: \(name) \(line)")
    }
  }
}
