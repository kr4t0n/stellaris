import XCTest

/// Tasks and proposals: the strip above a task's or a proposal's thread, Advance at a stage that
/// waits on the user and none at one another citizen holds, Decide turned to Approve or to Reject
/// with a reason kept through a swipe away, each sheet's text waiting while its action goes, why
/// the board refused one above the keyboard, as in New thread, the plan and the charter from the
/// strip, and a project's dashboard and tasks.
final class SubjectUITests: ShellTestCase {
  /// A task at a gate that waits on the user, "Approve the design".
  private let exportView = "00000000000000000000000010"
  /// A task whose stage eng-1 holds.
  private let emptyState = "00000000000000000000000012"
  /// A member proposal, a channel proposal, and a reallocation, each waiting on the user.
  private let memberProposal = "00000000000000000000000004"
  private let channelProposal = "00000000000000000000000006"
  private let reallocation = "00000000000000000000000008"

  /// A stage that waits on the user opens from Needs you with Advance in the bar, whose sheet has
  /// the chat's ground behind the keyboard; the note waits while the advance goes, then shows in
  /// the task's thread, and the task moves on to its next stage.
  @MainActor func testAdvancesAStageThatWaitsOnYou() {
    let app = launch()
    signIn(app, token: "slow-sheets")
    expectGeneral(app)
    tab(app, "Needs you")
    pick(app, "stage-\(exportView)")
    let strip = app.buttons["task-strip"].firstMatch
    XCTAssertTrue(strip.waitForExistence(timeout: 20), "the task's thread shows no strip")
    XCTAssertTrue(
      strip.label.contains("Approve the design"), "the strip doesn't name the stage: \(strip.label)")
    keepScreen("task")
    pick(app, "advance")
    let note = app.textFields["advance-note"].firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 20), "Advance opens no sheet")
    note.tap()
    note.typeText("The design is approved.")
    expectTheGroundBehindTheKeyboard(app, beside: note, "advance")
    expectInTheSideColumn(app, app.buttons["advance-confirm"].firstMatch)
    // Advance keeps the confirming place's blue, which shows the check sees blue where it is.
    expectTinted(app, app.buttons["advance-confirm"].firstMatch, true)
    pick(app, "advance-confirm")
    expectWaiting([note], while: app.buttons["advance-confirm"].firstMatch, says: "Advancing…")
    let posted = app.scrollViews["messages"].staticTexts
      .matching(NSPredicate(format: "label == %@", "The design is approved.")).firstMatch
    XCTAssertTrue(posted.waitForExistence(timeout: 20), "the note doesn't show in the thread")
    let moved = expectation(
      for: NSPredicate(format: "label CONTAINS %@", "Review it"), evaluatedWith: strip)
    wait(for: [moved], timeout: 20)
    XCTAssertFalse(app.buttons["advance"].exists, "Advance stays once the stage is done")
    keepScreen("advanced")
  }

  /// A task whose stage another citizen holds shows its strip, and neither Advance nor Plan in the
  /// bar: the strip opens the plan.
  @MainActor func testOffersNoAdvanceAtAStageThatIsNotYours() {
    let app = launch()
    signIn(app)
    expectGeneral(app)
    tab(app, "Board")
    pick(app, "task-\(emptyState)")
    let strip = app.buttons["task-strip"].firstMatch
    XCTAssertTrue(strip.waitForExistence(timeout: 20), "the task's thread shows no strip")
    XCTAssertTrue(strip.label.contains("held by eng-1"), "the strip names no holder: \(strip.label)")
    XCTAssertFalse(app.buttons["plan"].exists, "the bar has Plan")
    XCTAssertFalse(app.buttons["advance"].exists, "Advance at a stage eng-1 holds")
    keepScreen("task-not-yours")
  }

  /// A proposal waiting on the user has Decide alone in the bar. Turned to Reject, its sheet asks
  /// for a reason, with the chat's ground behind the keyboard, and a swipe away keeps the reason,
  /// with which Decide opens on Reject again; the rejection shows in the strip, and closes the
  /// proposal's thread.
  @MainActor func testRejectsAProposalWithItsReason() {
    let app = launch()
    signIn(app)
    expectGeneral(app)
    tab(app, "Needs you")
    pick(app, "proposal-\(reallocation)")
    let strip = app.buttons["proposal-strip"].firstMatch
    XCTAssertTrue(strip.waitForExistence(timeout: 20), "the proposal's thread shows no strip")
    XCTAssertTrue(strip.label.contains("for you to decide"), "the strip: \(strip.label)")
    XCTAssertTrue(app.buttons["decide"].waitForExistence(timeout: 20), "the bar has no Decide")
    for gone in ["approve", "reject", "charter"] {
      XCTAssertFalse(app.buttons[gone].exists, "the bar has \(gone)")
    }
    keepScreen("proposal")
    pick(app, "decide")
    let reason = app.textFields["decision-reason"].firstMatch
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet")
    let confirm = app.buttons["decision-confirm"].firstMatch
    XCTAssertEqual(confirm.label, "Approve", "Decide doesn't open on Approve")
    keepScreen("decide")
    // The switch's frame, against the status bar's at the top-leading corner, which takes touches.
    let choice = app.segmentedControls.firstMatch
    print("decision-choice: \(choice.frame)")
    for way in ["Reject", "Approve", "Reject"] {
      choice.buttons[way].tap()
      let turned = expectation(
        for: NSPredicate(format: "label == %@", way), evaluatedWith: confirm)
      wait(for: [turned], timeout: 20)
    }
    reason.tap()
    reason.typeText("One reviewer keeps up for now.")
    expectTheGroundBehindTheKeyboard(app, beside: reason, "reject")
    dragAway(app, app.navigationBars["Decide"].firstMatch)
    XCTAssertTrue(reason.waitForNonExistence(timeout: 20), "the sheet doesn't go")
    pick(app, "decide")
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet again")
    XCTAssertEqual(confirm.label, "Reject", "Decide doesn't open on the kept rejection")
    XCTAssertEqual(reason.value as? String, "One reviewer keeps up for now.")
    expectInTheSideColumn(app, confirm)
    expectTinted(app, confirm, false)
    pick(app, "decision-confirm")
    let decided = expectation(
      for: NSPredicate(format: "label CONTAINS %@", "Rejected by"), evaluatedWith: strip)
    wait(for: [decided], timeout: 20)
    XCTAssertFalse(app.buttons["decide"].exists, "Decide stays once the proposal is decided")
    XCTAssertFalse(draft(app).exists, "the decided proposal's thread still takes posts")
    keepScreen("rejected")
  }

  /// Decide, pinned in the bar, opens on Approve, which needs no reason, sent with a button drawn
  /// plain as Cancel is; the way and the reason wait while the approval goes.
  @MainActor func testApprovesAProposal() {
    let app = launch()
    signIn(app, token: "slow-sheets")
    expectGeneral(app)
    tab(app, "Needs you")
    pick(app, "proposal-\(channelProposal)")
    let strip = app.buttons["proposal-strip"].firstMatch
    XCTAssertTrue(strip.waitForExistence(timeout: 20), "the proposal's thread shows no strip")
    pick(app, "decide")
    let reason = app.textFields["decision-reason"].firstMatch
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet")
    let confirm = app.buttons["decision-confirm"].firstMatch
    XCTAssertEqual(confirm.label, "Approve", "Decide doesn't open on Approve")
    expectInTheSideColumn(app, confirm)
    expectTinted(app, confirm, false)
    reason.tap()
    reason.typeText("Worth a try.")
    pick(app, "decision-confirm")
    expectWaiting(
      [reason, app.segmentedControls.firstMatch], while: confirm, says: "Deciding…")
    let decided = expectation(
      for: NSPredicate(format: "label CONTAINS %@", "Approved by"), evaluatedWith: strip)
    wait(for: [decided], timeout: 20)
    XCTAssertFalse(app.buttons["decide"].exists, "Decide stays once the proposal is decided")
    keepScreen("approved")
  }

  /// What the board says as it refuses a new thread, a decision, or an advance shows above the
  /// keyboard, with the sheet's text kept: a new thread's under a long title, an approval's at
  /// once, a rejection's six seconds late, before the reason takes the keyboard back, and an
  /// advance's, which runs to several lines.
  @MainActor func testShowsARefusalAboveTheKeyboard() {
    let app = launch()
    signIn(app, token: "refused-sheets")
    expectGeneral(app)
    // Each sheet's own answer, whatever the one before it gave.
    continueAfterFailure = true
    pick(app, "new-thread")
    let title = app.textFields["thread-title"].firstMatch
    XCTAssertTrue(title.waitForExistence(timeout: 20), "New thread opens no sheet")
    title.tap()
    // Long enough that the refusal starts out under the keyboard.
    title.typeText(
      "Release checklist for the next version: read the notes from the last one, run the tests on "
        + "every machine, ask each reviewer for a last look, and tell the others once the pictures "
        + "and the docs are in.")
    let typed = title.value as? String
    pick(app, "open-thread")
    expectAboveTheKeyboard(app, "thread-failed", "refused-thread")
    XCTAssertEqual(title.value as? String, typed, "the refusal took the title")
    pick(app, "Cancel")
    XCTAssertTrue(title.waitForNonExistence(timeout: 20), "Cancel leaves New thread open")

    tab(app, "Needs you")
    pick(app, "proposal-\(reallocation)")
    pick(app, "decide")
    let reason = app.textFields["decision-reason"].firstMatch
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet")
    reason.tap()
    reason.typeText("Worth a try.")
    pick(app, "decision-confirm")
    expectAboveTheKeyboard(app, "decision-failed", "refused-approval")
    XCTAssertEqual(reason.value as? String, "Worth a try.", "the refusal took the reason")
    pick(app, "decision-cancel")
    XCTAssertTrue(reason.waitForNonExistence(timeout: 20), "Cancel leaves the sheet open")

    pick(app, "decide")
    XCTAssertTrue(reason.waitForExistence(timeout: 20), "Decide opens no sheet again")
    app.segmentedControls.firstMatch.buttons["Reject"].tap()
    reason.tap()
    reason.typeText("One reviewer keeps up for now.")
    pick(app, "decision-confirm")
    expectWaiting([reason], while: app.buttons["decision-confirm"].firstMatch, says: "Deciding…")
    expectAboveTheKeyboard(app, "decision-failed", "refused-rejection")
    XCTAssertEqual(
      reason.value as? String, "One reviewer keeps up for now.", "the refusal took the reason")
    pick(app, "decision-cancel")
    XCTAssertTrue(reason.waitForNonExistence(timeout: 20), "Cancel leaves the sheet open again")

    tab(app, "Needs you")
    pick(app, "stage-\(exportView)")
    pick(app, "advance")
    let note = app.textFields["advance-note"].firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 20), "Advance opens no sheet")
    note.tap()
    note.typeText("The design is approved.")
    pick(app, "advance-confirm")
    expectAboveTheKeyboard(app, "advance-failed", "refused-advance")
    XCTAssertEqual(
      note.value as? String, "The design is approved.", "the refusal took the note")
  }

  /// The strip opens a task's stages, and a proposal's charter, in a sheet with no button, each
  /// closed again by a drag down.
  @MainActor func testOpensThePlanAndTheCharter() {
    let app = launch()
    signIn(app)
    expectGeneral(app)
    tab(app, "Needs you")
    pick(app, "stage-\(exportView)")
    openFromTheStrip(app)
    let stage = app.descendants(matching: .any)["stage-s2"].firstMatch
    XCTAssertTrue(stage.waitForExistence(timeout: 20), "the strip shows no stages")
    XCTAssertTrue(stage.label.contains("gate"), "the stage doesn't say it is a gate")
    keepScreen("plan")
    XCTAssertFalse(app.buttons["Done"].exists, "the plan's sheet has a Done")
    dragAway(app, app.navigationBars["Plan"].firstMatch)
    XCTAssertTrue(stage.waitForNonExistence(timeout: 20), "a drag down leaves the plan open")

    tab(app, "Needs you")
    pick(app, "proposal-\(memberProposal)")
    openFromTheStrip(app, "proposal-strip")
    XCTAssertFalse(app.buttons["charter"].exists, "the bar has Charter")
    let charter = app.descendants(matching: .any)["charter-\(memberProposal)"].firstMatch
    XCTAssertTrue(charter.waitForExistence(timeout: 20), "the strip shows no charter")
    let field = charter.descendants(matching: .any)
      .matching(NSPredicate(format: "label CONTAINS %@", "CLI and model")).firstMatch
    XCTAssertTrue(field.waitForExistence(timeout: 20), "the charter shows no member's fields")
    keepScreen("charter")
    XCTAssertFalse(app.buttons["Done"].exists, "the charter's sheet has a Done")
    dragAway(app, app.navigationBars["Charter"].firstMatch)
    XCTAssertTrue(charter.waitForNonExistence(timeout: 20), "a drag down leaves the charter open")
  }

  /// At the largest type size, the plan and Settings close with a drag down, and Advance's Cancel
  /// still stands in the side column. The app is signed in at the default size and launched again
  /// at the largest, which the snapshot harness can't show: its sheets never cover the column.
  @MainActor func testClosesTheSheetsAtTheLargestSize() {
    var app = launch()
    signIn(app)
    expectGeneral(app)
    app.terminate()
    app = launch(
      reset: false,
      arguments: [
        "-UIPreferredContentSizeCategoryName", "UICTContentSizeCategoryAccessibilityXXXL",
      ])
    expectGeneral(app)
    tab(app, "Needs you")
    // At this size the proposals push the stage below the screen, where the list builds no row.
    let list = app.collectionViews.firstMatch
    XCTAssertTrue(list.waitForExistence(timeout: 20), "Needs you shows no list")
    let row = app.buttons["stage-\(exportView)"].firstMatch
    // Until the row's middle is on screen: one scrolled in only as far as a sliver at the window's
    // foot counts as hittable, and a tap there reaches nothing. Each drag is held at its end, so
    // the list moves by the drag alone, a fifth of the window, and can't fling the row past.
    let window = app.windows.firstMatch.frame
    func shown() -> Bool {
      row.exists && row.isHittable
        && window.insetBy(dx: 0, dy: 40).contains(CGPoint(x: row.frame.midX, y: row.frame.midY))
    }
    for _ in 0..<20 where !shown() {
      let start = list.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.6))
      let end = list.coordinate(withNormalizedOffset: CGVector(dx: 0.4, dy: 0.4))
      start.press(forDuration: 0.1, thenDragTo: end, withVelocity: .slow, thenHoldForDuration: 0.3)
    }
    XCTAssertTrue(shown(), "the stage isn't on screen in Needs you")
    row.tap()
    openFromTheStrip(app)
    let stage = app.descendants(matching: .any)["stage-s2"].firstMatch
    XCTAssertTrue(stage.waitForExistence(timeout: 20), "the strip shows no stages")
    keepScreen("plan-largest")
    // At this size a drag from the sheet's bar left it where it was, so it starts in the content.
    dragAway(app, app.navigationBars["Plan"].firstMatch, from: CGVector(dx: 0.5, dy: 1.6))
    XCTAssertTrue(stage.waitForNonExistence(timeout: 20), "a drag down leaves the plan open")
    pick(app, "advance")
    let note = app.textFields["advance-note"].firstMatch
    XCTAssertTrue(note.waitForExistence(timeout: 20), "Advance opens no sheet")
    keepScreen("advance-largest")
    expectInTheSideColumn(app, app.buttons["advance-cancel"].firstMatch)
    pick(app, "advance-cancel")
    XCTAssertTrue(note.waitForNonExistence(timeout: 20), "Cancel leaves the sheet open")
    tab(app, "Board")
    pick(app, "settings")
    XCTAssertTrue(app.staticTexts["settings-board"].waitForExistence(timeout: 20))
    keepScreen("settings-largest")
    dragAway(app, app.navigationBars["Settings"].firstMatch, from: CGVector(dx: 0.5, dy: 1.6))
    let board = app.staticTexts["settings-board"].firstMatch
    XCTAssertTrue(board.waitForNonExistence(timeout: 20), "a drag down leaves Settings open")
  }

  /// A project's dashboard and its tasks by where they stand open under Board; a task opens in
  /// Chat.
  @MainActor func testOpensAProjectsDashboardAndTasks() {
    let app = launch()
    signIn(app)
    expectGeneral(app)
    tab(app, "Board")
    pick(app, "project-demo")
    let dashboard = app.staticTexts
      .matching(NSPredicate(format: "label CONTAINS %@", "Export view: waiting on the design"))
      .firstMatch
    XCTAssertTrue(dashboard.waitForExistence(timeout: 20), "the project shows no dashboard")
    // Section headers may be drawn in capitals, and as text or as headers.
    func header(_ words: String) -> XCUIElement {
      app.descendants(matching: .any).matching(NSPredicate(format: "label ==[c] %@", words))
        .firstMatch
    }
    XCTAssertTrue(
      header("Waiting for a holder · 1").waitForExistence(timeout: 20),
      "the tasks aren't grouped by where they stand")
    XCTAssertTrue(header("Being worked · 1").exists)
    keepScreen("project")
    pick(app, "project-task-\(emptyState)")
    expectConversation(app, "Fix the empty state")
  }
}
