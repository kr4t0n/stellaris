import BoardKit
import Foundation
import Testing

@testable import Stellaris

/// The runners over the fake board: nothing reads them until their screen first does, then an
/// event that touches them and a refresh read them again, a failed read keeps what was read, and
/// a sign-out forgets them. Each test holds the runners' reads with a gate of its own, and races
/// what it does against the read it expects, so a read missing or unlooked-for fails the test
/// rather than leaving it waiting on the gate.
@MainActor @Suite(.serialized) struct RunnersTests {
  private func signedIn(holding gate: HeldBoard.Gate) async throws -> AppModel {
    let (model, _) = fakeApp(holding: gate)
    await model.start()
    try await model.signIn(board: FakeBoard.address, token: gate.token)
    try await waitUntilLoaded(model)
    return model
  }

  /// Runs `doing`, and tells whether the gate's `count`th read came before it ended; a read that
  /// came is then settled with `outcome`, and any after it answered, so `doing` ends.
  private func race(
    _ gate: HeldBoard.Gate, read count: Int, settling outcome: (HeldBoard.Gate) -> Void,
    while doing: @escaping @MainActor () async -> Void
  ) async -> Bool {
    let (ends, end) = AsyncStream.makeStream(of: Bool.self)
    let task = Task {
      await doing()
      end.yield(false)
    }
    Task {
      await gate.arrivals(count)
      end.yield(true)
    }
    var first = ends.makeAsyncIterator()
    let read = await first.next() ?? false
    if read {
      outcome(gate)
      // A read the code makes after it, as a fault can, is answered too, rather than held.
      Task {
        for later in (count + 1)... {
          await gate.arrivals(later)
          gate.answer()
        }
      }
    }
    await task.value
    return read
  }

  /// Runs `doing`, expecting it to read the runners for the `count`th time, settled with `outcome`.
  private func expectRead(
    _ gate: HeldBoard.Gate, _ count: Int, _ outcome: (HeldBoard.Gate) -> Void = { $0.answer() },
    while doing: @escaping @MainActor () async -> Void
  ) async {
    let read = await race(gate, read: count, settling: outcome, while: doing)
    #expect(read, "read \(count) of the runners never came")
  }

  /// Runs `doing`, expecting it to read the runners no more than `count` times so far.
  private func expectNoRead(
    _ gate: HeldBoard.Gate, beyond count: Int, while doing: @escaping @MainActor () async -> Void
  ) async {
    let read = await race(gate, read: count + 1, settling: { $0.answer() }, while: doing)
    #expect(!read, "the runners were read again")
  }

  @Test func readsTheRunnersOnlyOnceTheirScreenHas() async throws {
    let gate = HeldBoard.Gate(paths: ["/api/runners"])
    let model = try await signedIn(holding: gate)
    await expectNoRead(gate, beyond: 0) {
      await model.reread([["runners"], ["server-version"]])
      await model.refresh()
    }
    #expect(model.store.runnersState == .idle)

    var shown: Loading?
    await expectRead(
      gate, 1,
      { gate in
        shown = model.store.runnersState
        gate.answer()
      }
    ) {
      await model.store.loadRunners(using: model)
    }
    #expect(shown == .loading)
    #expect(model.store.runnersState == .loaded)
    #expect(model.store.runners.map(\.name) == ["runner-1", "studio", "rig", "laptop"])
    #expect(model.store.serverVersion == "test")

    // An event that touches the runners, and the server's release alone, read them again, and so
    // does a refresh, as when the app comes back to the foreground; one that touches neither
    // leaves them.
    await expectRead(gate, 2) { await model.reread([["runners"]]) }
    await expectRead(gate, 3) { await model.reread([["server-version"]]) }
    await expectRead(gate, 4) { await model.refresh() }
    await expectNoRead(gate, beyond: 4) { await model.reread([["members"]]) }

    await model.signOut()
    #expect(model.store.runnersState == .idle)
    #expect(model.store.runners.isEmpty && model.store.serverVersion == nil)
  }

  @Test func keepsTheRunnersThroughAReadThatFails() async throws {
    let gate = HeldBoard.Gate(paths: ["/api/runners"])
    let model = try await signedIn(holding: gate)
    await expectRead(gate, 1, { $0.fail() }) { await model.store.loadRunners(using: model) }
    guard case .failed = model.store.runnersState else {
      Issue.record("a first read that failed reads as \(model.store.runnersState)")
      return
    }
    await expectRead(gate, 2) { await model.store.loadRunners(using: model) }
    #expect(model.store.runners.count == 4)
    await expectRead(gate, 3, { $0.fail() }) { await model.store.loadRunners(using: model) }
    #expect(model.store.runnersState == .loaded)
    #expect(model.store.runners.count == 4)
  }
}
