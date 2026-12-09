import BoardKit
import Foundation

/// What Chat shows: a channel by its ref (`general`, `demo/general`), or a thread by its id, where
/// a task's or a proposal's thread has its subject's id.
enum Conversation: Hashable, Codable, Sendable {
  case channel(String)
  case thread(String)

  /// The society's general channel, where every fresh start opens.
  static let general = Conversation.channel("general")

  /// What its draft and scroll position are kept under.
  var key: String {
    switch self {
    case .channel(let ref): "channel:\(ref)"
    case .thread(let id): "thread:\(id)"
    }
  }
}

/// The message a link named in a conversation: marked, and scrolled to once.
struct MessageMark: Equatable, Sendable {
  let id: String
  /// Whether the conversation has scrolled to it, after which a view built again shows where the
  /// user scrolled.
  var reached = false
}

/// A thread being written in a channel's New thread sheet. Its title holds at most the 200 UTF-16
/// code units `open_thread` takes, as the web's field does, cut at a whole character.
struct NewThreadDraft: Equatable, Sendable {
  static let titleLimit = 200

  var title: String {
    didSet { title = NewThreadDraft.capped(title) }
  }
  var body: String

  init(title: String = "", body: String = "") {
    self.title = NewThreadDraft.capped(title)
    self.body = body
  }

  /// The title as it goes to the board, without the blanks around it that the web's form trims
  /// (`trimmedAsJavaScript`); Open waits while it is empty, as the web's does.
  var sentTitle: String { trimmedAsJavaScript(title) }

  /// The first message as it goes to the board, trimmed as the title is; an empty one goes as
  /// none.
  var sentFirst: String { trimmedAsJavaScript(body) }

  /// `text` cut to the title's limit, never inside a character.
  static func capped(_ text: String) -> String {
    var kept = Substring(text)
    while kept.utf16.count > titleLimit {
      kept = kept.dropLast()
    }
    return String(kept)
  }
}

/// The keys a new thread's open and its first message went with, and the text each went with: sent
/// again, as after an answer that never arrived, the open keeps its key while its title is the same
/// and the first message its key while it is the same, so the board opens the thread and stores
/// the message once, as the web's New thread does. Changed text goes with a new key.
struct NewThreadKeys: Equatable, Sendable {
  let title: String
  let open: String
  let first: String
  let post: String

  /// The keys for `title` and `first`: those `earlier` went with for the same text, else new ones.
  init(title: String, first: String, after earlier: NewThreadKeys?) {
    self.title = title
    self.first = first
    open = earlier.flatMap { $0.title == title ? $0.open : nil } ?? UUID().uuidString
    post = earlier.flatMap { $0.first == first ? $0.post : nil } ?? UUID().uuidString
  }
}

/// What a thread is about: the task or the proposal whose id it takes.
enum Subject: Equatable, Sendable {
  case task(BoardTask)
  case proposal(Proposal)

  /// The task's or the proposal's id, which its thread has too.
  var id: String {
    switch self {
    case .task(let task): task.id
    case .proposal(let proposal): proposal.id
    }
  }
}

/// A decision on a proposal being written: which proposal, and which way.
struct Verdict: Hashable, Sendable {
  enum Choice: CaseIterable, Sendable {
    case approve, reject
  }

  let proposal: String
  let choice: Choice
}

/// Why the app didn't send a task's advance or a proposal's decision.
enum SubjectRefusal: Error, Equatable {
  /// The stage, or the proposal, doesn't wait on the user.
  case notYours
  /// A rejection needs its reason, as the verb does.
  case noReason
  /// The task's advance, or the proposal's decision, is on its way already.
  case underWay
}

/// The app's three tabs.
enum AppTab: Hashable, Sendable {
  case chat, board, needsYou
}

/// Where Chat is and the conversations it came from, oldest first. Back returns to the one before,
/// as the web's back arrow does: it follows where the user came from, not a fixed parent.
struct ChatHistory: Equatable, Sendable {
  /// How many steps back Chat keeps.
  static let limit = 50

  private(set) var current: Conversation
  private(set) var earlier: [Conversation] = []

  init(current: Conversation = .general) {
    self.current = current
  }

  /// Shows `conversation`, keeping the one it leaves; the one already shown changes nothing.
  mutating func open(_ conversation: Conversation) {
    guard conversation != current else {
      return
    }
    earlier.append(current)
    if earlier.count > ChatHistory.limit {
      earlier.removeFirst(earlier.count - ChatHistory.limit)
    }
    current = conversation
  }

  /// Where Back goes: the conversation before, or for a thread with none before it, the channel
  /// it is in, once that is known.
  func back(threadChannel: String?) -> Conversation? {
    if let last = earlier.last {
      return last
    }
    if case .thread = current, let threadChannel {
      return .channel(threadChannel)
    }
    return nil
  }

  mutating func goBack(threadChannel: String?) {
    guard let target = back(threadChannel: threadChannel) else {
      return
    }
    if earlier.isEmpty {
      current = target
    } else {
      current = earlier.removeLast()
    }
  }
}
