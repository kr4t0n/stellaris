import BoardKit
import Foundation
import Observation

/// What following a link did: opened what it names in Chat, found a file or a folder on a branch
/// for the view it was followed in to open, asks for Safari, or went nowhere.
enum LinkOutcome: Equatable {
  case opened
  case file(FilePlace)
  case safari(URL)
  case nowhere
}

/// A place Board's stack, a file sheet's, or a plan's shows: the runners, a project's dashboard and
/// tasks, a file or a folder on a branch, or what a task's branch did to a file.
enum BoardPlace: Hashable {
  case runners
  case project(String)
  case files(FilePlace)
  case change(task: String, path: String)
}

/// The file or the folder a link in Chat opened, and what was opened from it since, which Chat
/// presents in a sheet with a stack of its own.
struct FileBrowse: Hashable {
  var root: FilePlace
  var path: [BoardPlace] = []
}

/// Why a sign-in didn't take.
enum SignInFailure: Error, Equatable {
  /// The board answered that it doesn't take the token.
  case refused
  case unreachable
  /// The Keychain wouldn't keep the token.
  case keychain
}

/// The app's state: whether it is signed in and to which board, the board as last loaded, the sky,
/// which tab is open, and Chat's history. A fresh start opens the society's general channel; coming back from
/// the background keeps what was open, since the model lives as long as the app does.
@MainActor @Observable final class AppModel {
  enum Phase: Equatable {
    case starting, signedOut, signedIn
  }

  private(set) var phase: Phase = .starting
  /// The board signed in to, or the last one, which sign-in offers again.
  private(set) var board: URL?
  /// Who the token signs in as, once the board has said.
  private(set) var actor: BoardActor? {
    didSet { store.userName = actor?.signIn?.login ?? "you" }
  }
  /// Why the app is back at sign-in, when the board ended the sign-in.
  private(set) var notice: String?
  var tab: AppTab = .chat
  /// The projects and the files Board has opened, the last one shown, kept here so a fold keeps
  /// Board's place.
  var boardPath: [BoardPlace] = []
  /// The file a link in Chat opened, which Chat presents in a sheet, with where it went from there.
  var browsing: FileBrowse?
  var showsSettings = false
  private(set) var history = ChatHistory()
  private(set) var memory: ConversationMemory?
  let store = BoardStore()
  let sky = SkyStore()
  /// The images messages show, uploaded ones kept by id for as long as the sign-in lasts.
  private(set) var images = BoardImages()
  /// The image open in the viewer, which the tabs present.
  var viewing: ViewedImage?
  /// The channel whose New thread sheet is open, which the tabs present.
  var startingThread: String?
  /// What each channel's new thread says so far, kept until it opens, so a sheet dismissed or built
  /// again comes back with its text.
  var newThreads: [String: NewThreadDraft] = [:]
  /// The keys each channel's new thread last went with, kept until it opens, so one sent again
  /// after a lost answer, or cancelled and sent again with the same text, is opened once. Signing
  /// in or out drops them with the drafts.
  private(set) var newThreadKeys: [String: NewThreadKeys] = [:]
  /// The channels whose new thread is on its way to the board, so a sheet built again while it
  /// goes, as after a fold, still waits for it rather than taking text the answer would drop.
  private(set) var openingThreads: Set<String> = []
  /// The message a link named in each conversation, marked and scrolled to once, as the web marks
  /// the message its address names.
  private(set) var marks: [Conversation: MessageMark] = [:]
  /// The task whose Advance sheet is open, which Chat presents.
  var advancing: String?
  /// What each task's Advance note says so far, kept until the stage is finished or the note is
  /// cancelled, so a sheet dismissed or built again comes back with its text.
  var advanceNotes: [String: String] = [:]
  /// The proposal whose decision sheet is open, and which way it decides, which Chat presents.
  var deciding: Verdict?
  /// What each decision's reason says so far, kept as the notes are.
  var reasons: [Verdict: String] = [:]
  /// The task or the proposal whose plan or charter is open beside its thread, or in a sheet where
  /// there is no room beside it. Closing it, or opening another, drops what its plan had pushed.
  var inspecting: String? {
    didSet {
      if let closed = oldValue, closed != inspecting {
        planPaths[closed] = nil
      }
    }
  }
  /// The changes and the files each open plan has pushed on its own stack, the last one shown, by
  /// task, so a fold that moves the plan between its column and its sheet keeps them.
  var planPaths: [String: [BoardPlace]] = [:]
  /// The folders of each task's changes the user opened or closed, by task and folder, over those
  /// the tree opens with, as the web keeps them while its list refreshes.
  var changeFolders: [String: [String: Bool]] = [:]
  /// The tasks and the proposals whose advance or decision is on its way to the board. Neither goes
  /// again until the board answers: an advance names no stage, so a second would finish the next.
  private(set) var underWay: Set<String> = []
  /// Why a task's advance or a proposal's decision didn't go, in words for its sheet, by the task's
  /// or the proposal's id, kept until the next try or its sheet's Cancel, so a sheet dismissed or
  /// built again shows it still.
  private(set) var refusals: [String: String] = [:]
  /// How many images are on their way into each conversation's draft, by the conversation's key.
  /// Its Send waits for them, so a line holding an image's place never goes out.
  private(set) var uploading: [String: Int] = [:]
  /// Why the last image that failed in each conversation didn't go, in the board's words when it
  /// gave them, kept until the next image or post there, so a view built again shows it still.
  private(set) var uploadFailures: [String: String] = [:]
  /// The lines the uploads on their way hold in each conversation's draft, by its key, each its own,
  /// which only its upload fills.
  private var heldLines: [String: [String]] = [:]
  /// A small JPEG of each upload's own picture, by its conversation's key and then its line, which
  /// the draft shows while the upload is on its way.
  private(set) var uploadPreviews: [String: [String: Data]] = [:]
  /// Follows the board's events while the app is in front, and reads again what they touch.
  let live = LiveUpdates()
  #if DEBUG
    /// The rows each conversation shows at least half of, as its scroll view last reported them,
    /// which a test hosted in the app reads to see where the scroll stands: it finds none of
    /// SwiftUI's rows among UIKit's views.
    var shownRows: [Conversation: [String]] = [:]
  #endif

  @ObservationIgnored let environment: AppEnvironment
  @ObservationIgnored private var client: BoardClient?
  /// Counts sign-ins and sign-outs, so what comes back for an earlier sign-in changes nothing: a
  /// refusal of its token ends no other, and its answers are dropped.
  @ObservationIgnored private(set) var generation = 0
  /// Each conversation's messages as last loaded, kept while the app is signed in.
  @ObservationIgnored private var feeds: [Conversation: ConversationFeed] = [:]
  /// Each message's markdown as last read, with the text and the ids it was read with.
  @ObservationIgnored private var documents:
    [String: (body: String, entities: [String: EntityTitle], document: MessageDocument)] = [:]

  private static let boardKey = "board"

  init(environment: AppEnvironment) {
    self.environment = environment
    board = environment.defaults.string(forKey: AppModel.boardKey).flatMap(URL.init(string:))
  }

  /// At launch: back into the board the app was signed in to, or to sign-in.
  func start() async {
    guard phase == .starting else {
      return
    }
    guard let board, let token = try? environment.tokens.token(for: board) else {
      phase = .signedOut
      return
    }
    let client = BoardClient(board: board, token: token, session: environment.session)
    do {
      enter(board: board, client: client, actor: try await client.send(BoardAPI.me()))
    } catch let error as BoardError where error.isUnauthorized {
      try? environment.tokens.delete(for: board)
      phase = .signedOut
      notice = AppModel.ended
    } catch {
      // The board can't be reached now; each view says so and tries again.
      enter(board: board, client: client, actor: nil)
    }
  }

  /// Signs in to `board` with a token the user pasted or a GitHub sign-in ended in, once the
  /// board takes it, and keeps the token in the Keychain.
  func signIn(board: URL, token: String) async throws {
    let client = BoardClient(board: board, token: token, session: environment.session)
    let actor: BoardActor
    do {
      actor = try await client.send(BoardAPI.me())
    } catch let error as BoardError where error.isUnauthorized {
      throw SignInFailure.refused
    } catch {
      throw SignInFailure.unreachable
    }
    do {
      try environment.tokens.save(token, for: board)
    } catch {
      throw SignInFailure.keychain
    }
    environment.defaults.set(board.absoluteString, forKey: AppModel.boardKey)
    enter(board: board, client: client, actor: actor)
  }

  /// Signs out: ends a GitHub sign-in on the board too, and forgets the token and every draft.
  func signOut() async {
    if let client, actor?.signIn != nil {
      _ = try? await client.send(BoardAPI.signOut())
    }
    if let board {
      try? environment.tokens.delete(for: board)
    }
    memory?.forget()
    leave(notice: nil)
  }

  /// A request as the signed-in user. A token the board no longer takes ends the sign-in, and the
  /// app goes back to sign-in.
  func send<Response>(_ request: BoardRequest<Response>) async throws -> Response {
    guard let client else {
      throw CancellationError()
    }
    let sent = generation
    do {
      return try await client.send(request)
    } catch let error as BoardError where error.isUnauthorized {
      if sent == generation {
        endSignIn()
      }
      throw error
    }
  }

  /// An uploaded image's bytes, as the signed-in user; a token the board no longer takes ends the
  /// sign-in, as for any other request.
  func imageData(_ id: String) async throws -> Data {
    guard let client else {
      throw CancellationError()
    }
    let sent = generation
    do {
      return try await client.image(id)
    } catch let error as BoardError where error.isUnauthorized {
      if sent == generation {
        endSignIn()
      }
      throw error
    }
  }

  /// Follows the board's events as the signed-in user, across drops; nil when signed out.
  func eventFollower() -> EventFollower<ContinuousClock>? {
    guard let client else {
      return nil
    }
    return EventFollower(connect: { client.eventConnection(since: $0) })
  }

  /// The live turn stream from the start of the server's buffer; nil when signed out.
  func turns() -> AsyncThrowingStream<LiveTurnEvent, any Error>? {
    client?.turns(since: 0)
  }

  /// Whether a stream's failure ended the sign-in: a token the board no longer takes does, and
  /// the app goes back to sign-in, as for any other request.
  func ended(by error: any Error) -> Bool {
    guard let error = error as? BoardError, error.isUnauthorized else {
      return false
    }
    endSignIn()
    return true
  }

  private func endSignIn() {
    guard phase == .signedIn else {
      return
    }
    if let board {
      try? environment.tokens.delete(for: board)
    }
    leave(notice: AppModel.ended)
  }

  /// Loads the board again: what Board and Needs you show, and who the token signs in as.
  func refresh() async {
    if actor == nil {
      let sent = generation
      let found = try? await send(BoardAPI.me())
      if sent == generation, let found {
        actor = found
      }
    }
    await store.refresh(using: self)
    // The runners, once their screen has read them, since no list of Board's holds them.
    if store.runnersState != .idle {
      await store.loadRunners(using: self)
    }
  }

  // MARK: Chat

  /// Shows `conversation` in Chat, which Back then leaves for the one shown before, marked and
  /// scrolled to the message `at` names, if any.
  func open(_ conversation: Conversation, at message: String? = nil) {
    marks[conversation] = message.map { MessageMark(id: $0) }
    history.open(conversation)
    tab = .chat
  }

  /// Notes that the conversation has scrolled to its marked message, which a view built again then
  /// leaves where the user scrolled.
  func reachedMark(in conversation: Conversation) {
    marks[conversation]?.reached = true
  }

  /// Posts `body` to `conversation` as the user with `key`, which a post sent again keeps, so the
  /// board stores it once. The answer carries the message, so the conversation shows it at once;
  /// the board's event for it reads the conversation again, as the web's composer leaves it to.
  /// Then, without waiting, reads what waits on the user, which a post answers where it was asked.
  func post(_ body: String, to conversation: Conversation, key: String = UUID().uuidString)
    async throws -> Message
  {
    let request =
      switch conversation {
      case .channel(let ref): BoardAPI.postMessage(channel: ref, body: body, key: key)
      case .thread(let id): BoardAPI.postMessage(thread: id, body: body, key: key)
      }
    let message = try await send(request)
    uploadFailures[conversation.key] = nil
    feed(for: conversation).received(message)
    Task {
      await store.reload(["requests"], using: self)
    }
    return message
  }

  /// Posts `draft`, the conversation's draft as Send found it, trimmed of the blanks `afterSent`
  /// reads, as the web's box sends it (`trimmedAsJavaScript`), as `post` does, with the key it went
  /// with before if that post had no answer (`ConversationMemory.postKey(for:in:)`), so the board
  /// stores a post sent again once. Once the board answers, the key is spent and what
  /// went leaves the draft, as on the web (`afterSent`): if the draft still begins with it, blanks
  /// aside, only what follows it stays, from its first character that isn't blank, so what was
  /// typed, picked, or pasted while it went stays and the post doesn't. `caret` says where the
  /// draft's caret is as the answer comes, in UTF-16 code units; the draft that gives back says
  /// where it goes then, among the same characters, for the field to move it there. Nil when the
  /// draft no longer begins with what went, as when a word of it was changed on its way: the draft
  /// stays as it was left.
  @discardableResult func postDraft(
    _ draft: String, in conversation: Conversation, caret: () -> Int? = { nil }
  ) async throws -> DraftEdit? {
    let body = trimmedAsJavaScript(draft)
    let key = memory?.postKey(for: body, in: conversation) ?? UUID().uuidString
    _ = try await post(body, to: conversation, key: key)
    memory?.posted(in: conversation)
    let now = memory?.draft(conversation) ?? ""
    guard
      let left = afterSent(now, caret: caret() ?? now.utf16.count, sent: body, initial: "")
    else {
      return nil
    }
    memory?.setDraft(left.text, for: conversation)
    return left
  }

  /// Holds the place of `count` images in the conversation's draft, one a line, in place of what is
  /// selected from `start` to `end` in UTF-16 code units, as the web's composer does: gives the
  /// caret after them, and the lines they hold, each its own and numbered past those the draft and
  /// the uploads on their way hold, one for each `upload` to fill.
  func holdImages(_ count: Int, in conversation: Conversation, start: Int, end: Int)
    -> (caret: Int, placeholders: [String])
  {
    let key = conversation.key
    let draft = memory?.draft(conversation) ?? ""
    var placeholders: [String] = []
    for _ in 0..<count {
      placeholders.append(
        uploadPlaceholder(
          for: "image", in: draft, held: (heldLines[key] ?? []) + placeholders))
    }
    let held = insertAt(
      draft, start: start, end: end, inserted: placeholders.joined(separator: "\n"))
    memory?.setDraft(held.text, for: conversation)
    heldLines[key, default: []] += placeholders
    uploading[key, default: 0] += count
    uploadFailures[key] = nil
    return (held.caret, placeholders)
  }

  /// The images the conversation's draft holds, in the order they stand in it: those the board kept,
  /// and those whose uploads are on their way.
  func draftImages(in conversation: Conversation) -> [DraftImage] {
    BoardKit.draftImages(memory?.draft(conversation) ?? "", held: heldLines[conversation.key] ?? [])
  }

  /// Takes an image's markdown, or its upload's line, out of the conversation's draft; gives where
  /// the caret, at `caret`, goes then.
  func removeImage(_ image: DraftImage, from conversation: Conversation, caret: Int) -> DraftEdit {
    let removed = removeDraftImage(memory?.draft(conversation) ?? "", caret: caret, image: image)
    memory?.setDraft(removed.text, for: conversation)
    return removed
  }

  /// Uploads an image's bytes, made into a kind and a size the board keeps, then puts the board's
  /// markdown for it where `placeholder` held its place in the conversation's draft, or takes the
  /// place away and keeps why it failed. Nil bytes, which Photos or the pasteboard couldn't give,
  /// fail too. The markdown is lost when the user deleted the line, as on the web. `caret` says
  /// where the draft's caret is as the line is replaced, in UTF-16 code units; the draft that
  /// gives back says where it goes then, among the same words, for the field to move it there.
  @discardableResult func upload(
    _ data: Data?, holding placeholder: String, in conversation: Conversation,
    caret: () -> Int? = { nil }
  ) async -> DraftEdit? {
    let sent = generation
    var markdown = ""
    var failure: String?
    if let data, let preview = await ComposerImage.preview(data), sent == generation {
      uploadPreviews[conversation.key, default: [:]][placeholder] = preview
    }
    do {
      guard let data, let image = await ComposerImage.prepare(data) else {
        throw ComposerImage.Unreadable()
      }
      markdown = try await send(BoardAPI.uploadImage(image.data, name: image.name)).markdown
    } catch let refusal as BoardError where refusal.status != 0 {
      failure = refusal.message
    } catch is ComposerImage.Unreadable {
      failure = "The image could not be read."
    } catch {
      failure = "The image was not uploaded."
    }
    guard sent == generation else {
      return nil
    }
    let key = conversation.key
    let left = (uploading[key] ?? 1) - 1
    uploading[key] = left > 0 ? left : nil
    heldLines[key]?.removeAll { $0 == placeholder }
    uploadPreviews[key]?[placeholder] = nil
    if let failure {
      uploadFailures[key] = failure
    }
    let draft = memory?.draft(conversation) ?? ""
    guard
      let settled = settleUpload(
        draft, caret: caret() ?? draft.utf16.count, placeholder: placeholder, markdown: markdown)
    else {
      return nil
    }
    memory?.setDraft(settled.text, for: conversation)
    return settled
  }

  /// Opens the thread `channel`'s draft describes, with its first message if it has one, then shows
  /// it in Chat and forgets the draft, as the web's New thread does. One open of a channel's new
  /// thread is on its way at a time (`openingThreads`); another asked for meanwhile sends nothing.
  func openThread(in channel: String) async throws {
    guard !openingThreads.contains(channel) else {
      return
    }
    openingThreads.insert(channel)
    defer { openingThreads.remove(channel) }
    let draft = newThreads[channel] ?? NewThreadDraft()
    let title = draft.sentTitle
    let first = draft.sentFirst
    let keys = NewThreadKeys(title: title, first: first, after: newThreadKeys[channel])
    newThreadKeys[channel] = keys
    let thread = try await send(BoardAPI.openThread(channel: channel, title: title, key: keys.open))
    if !first.isEmpty {
      _ = try await send(BoardAPI.postMessage(thread: thread.id, body: first, key: keys.post))
    }
    newThreads[channel] = nil
    newThreadKeys[channel] = nil
    if startingThread == channel {
      startingThread = nil
    }
    open(.thread(thread.id))
    await store.reload(["threads"], using: self)
  }

  // MARK: Tasks and proposals

  /// What the thread `conversation` is about: a task or a proposal, as the board last gave it.
  func subject(of conversation: Conversation) -> Subject? {
    guard case .thread(let id) = conversation else {
      return nil
    }
    if let task = store.task(id) {
      return .task(task)
    }
    return store.proposal(id).map(Subject.proposal)
  }

  /// Finishes the task's current stage as the user, with the note its sheet holds for the task's
  /// thread, trimmed as the web's box trims it (`trimmedAsJavaScript`), as the web's form at a
  /// stage that names the user does; then shows the task as the board answered, and reads its
  /// thread and the board's tasks and questions again. Only a stage that waits on the user is
  /// finished here, though the board takes the user's advance of any, and only one advance of a
  /// task is on its way at a time.
  func advance(_ id: String) async throws {
    guard !underWay.contains(id) else {
      throw SubjectRefusal.underWay
    }
    guard let task = store.task(id), stageForYou(task) != nil else {
      refusals[id] = "This stage no longer waits on you."
      throw SubjectRefusal.notYours
    }
    underWay.insert(id)
    defer { underWay.remove(id) }
    refusals[id] = nil
    let note = sentNote(id)
    let advanced: BoardTask
    do {
      advanced = try await send(BoardAPI.advanceTask(id, note: note.isEmpty ? nil : note))
    } catch {
      refusals[id] = AppModel.words(for: error)
      throw error
    }
    store.replace(advanced)
    advanceNotes[id] = nil
    if advancing == id {
      advancing = nil
    }
    let feed = feed(for: .thread(id))
    Task {
      await feed.load(using: self)
      await store.reload(["tasks", "requests"], using: self)
    }
  }

  /// The note the task's Advance sheet holds, as it goes to the board, without the blanks around
  /// it that the web's box trims (`trimmedAsJavaScript`); an empty one goes as none.
  func sentNote(_ id: String) -> String {
    trimmedAsJavaScript(advanceNotes[id] ?? "")
  }

  /// Drops what the task's Advance sheet says and why its last advance didn't go, and closes it,
  /// as its Cancel does. An advance on its way goes on.
  func cancelAdvance(_ id: String) {
    advanceNotes[id] = nil
    refusals[id] = nil
    if advancing == id {
      advancing = nil
    }
  }

  /// Opens the decision sheet of a proposal that waits on the user: on Reject while a rejection's
  /// reason is kept, so a sheet swiped away mid-rejection comes back to it, and on Approve
  /// otherwise.
  func openDecision(_ proposal: String) {
    let reject = Verdict(proposal: proposal, choice: .reject)
    let kept = !(reasons[reject] ?? "").isEmpty
    deciding = kept ? reject : Verdict(proposal: proposal, choice: .approve)
  }

  /// Approves or rejects the proposal as the user, with the reason its sheet holds, which a
  /// rejection needs, as the web's decision bar does; then reads the proposals and the thread,
  /// which the decision closes, again. Only a proposal that waits on the user is decided here, and
  /// only one decision of it is on its way at a time.
  func decide(_ verdict: Verdict) async throws {
    let id = verdict.proposal
    guard !underWay.contains(id) else {
      throw SubjectRefusal.underWay
    }
    guard let proposal = store.proposal(id), waitingOnYou(proposal) else {
      refusals[id] = "This proposal no longer waits on you."
      throw SubjectRefusal.notYours
    }
    let reason = sentReason(verdict)
    if lacksReason(verdict) {
      refusals[id] = "A rejection needs its reason."
      throw SubjectRefusal.noReason
    }
    underWay.insert(id)
    defer { underWay.remove(id) }
    refusals[id] = nil
    do {
      switch verdict.choice {
      case .approve:
        _ = try await send(BoardAPI.approve(id, reason: reason.isEmpty ? nil : reason))
      case .reject:
        _ = try await send(BoardAPI.reject(id, reason: reason))
      }
    } catch {
      refusals[id] = AppModel.words(for: error)
      throw error
    }
    for choice in Verdict.Choice.allCases {
      reasons[Verdict(proposal: id, choice: choice)] = nil
    }
    if deciding?.proposal == id {
      deciding = nil
    }
    let feed = feed(for: .thread(id))
    Task {
      await feed.load(using: self)
      await store.reload(["proposals", "threads", "members", "channels"], using: self)
    }
  }

  /// The reason the decision's sheet holds for `verdict`, as it goes to the board, without the
  /// blanks around it that the web's box trims (`trimmedAsJavaScript`).
  func sentReason(_ verdict: Verdict) -> String {
    trimmedAsJavaScript(reasons[verdict] ?? "")
  }

  /// Whether `verdict` waits for its reason, as its sheet's Reject does and the web's: a
  /// rejection's that is blank, which the verb refuses.
  func lacksReason(_ verdict: Verdict) -> Bool {
    verdict.choice == .reject && sentReason(verdict).isEmpty
  }

  /// Drops what the decision's sheet says and why the proposal's last decision didn't go, and
  /// closes it, as its Cancel does. A decision on its way goes on.
  func cancelDecision(_ verdict: Verdict) {
    reasons[verdict] = nil
    refusals[verdict.proposal] = nil
    if deciding == verdict {
      deciding = nil
    }
  }

  /// A failed send in words: the board's refusal in its own, or that it didn't take it.
  private static func words(for error: any Error) -> String {
    if let refusal = error as? BoardError, refusal.status != 0 {
      return refusal.message
    }
    return "The board did not take it."
  }

  /// Reads again what `keys` name of what the app has loaded, as the web's `refreshFor` makes each
  /// key's queries stale: the conversation Chat shows, the board's lists, and the sky's while it is
  /// shown; with `everything`, all of it, as after a drop. Another conversation already read is
  /// read again when it is next shown, as the web refetches a stale query once it is used.
  func reread(_ keys: Set<ReadKey>, everything: Bool = false) async {
    func touched(_ name: String, _ id: String? = nil) -> Bool {
      everything
        || keys.contains { key in
          key.first == name && (key.count < 2 || key[1] == nil || id == nil || key[1] == id)
        }
    }
    // A conversation never read yet is read when it is shown. One still on its first load counts as
    // read: an answer the board gave before the event would leave it without what the event says.
    for (conversation, feed) in feeds where feed.state != .idle {
      let stale =
        switch conversation {
        case .channel(let ref): touched("channel", ref)
        case .thread(let id): touched("thread", id)
        }
      guard stale else {
        continue
      }
      feed.markStale()
      if conversation == history.current {
        await feed.load(using: self)
      }
    }
    let lists = BoardStore.lists.filter { touched($0) }
    if everything {
      await store.refresh(using: self)
    } else if !lists.isEmpty {
      await store.reload(lists, using: self)
    }
    // Every task read alone and every dashboard read, on its first read or failed too: an answer
    // the board gave before the event would leave out what the event says.
    for id in store.taskReads.keys where touched("task", id) {
      await store.lookUpTask(id, using: self)
    }
    for project in store.dashboardReads.keys where touched("dashboard", project) {
      await store.loadDashboard(project, using: self)
    }
    // The runners, once the runners screen has read them, on its first read or failed too.
    if store.runnersState != .idle, touched("runners") || touched("server-version") {
      await store.loadRunners(using: self)
    }
    // A path on a branch a view shows; one none shows is read again when a view next shows it.
    // A project's path never read on the branch the project names as its default now is read
    // too, as when an event changed that branch, which makes the projects stale and no file.
    for place in store.branchFilesShown.keys {
      let stale =
        switch place.source {
        case .task(let id): touched("task-file", id)
        case .project(let slug):
          touched("project-file", slug) || store.branchFileState(place) == nil
        }
      if stale {
        await store.loadBranchFile(place, using: self)
      }
    }
    // A task's changes and a file's change a view shows; one none shows is read when a view next
    // shows it.
    for task in store.taskChangesShown.keys where touched("task-changes", task) {
      await store.loadTaskChanges(task, using: self)
    }
    for key in store.taskDiffsShown.keys where touched("task-diff", key.task) {
      await store.loadTaskDiff(key, using: self)
    }
    sky.markStale(SkyStore.reads.filter { touched($0) }, using: self)
  }

  /// Where Back in Chat goes, if anywhere.
  var back: Conversation? {
    history.back(threadChannel: feed(for: history.current).thread?.channel)
  }

  func goBack() {
    history.goBack(threadChannel: feed(for: history.current).thread?.channel)
  }

  /// The conversation's messages, as last loaded.
  func feed(for conversation: Conversation) -> ConversationFeed {
    if let feed = feeds[conversation] {
      return feed
    }
    let feed = ConversationFeed(conversation: conversation)
    feeds[conversation] = feed
    return feed
  }

  /// Opens a file or a folder on a branch in Chat's file sheet, in place of any it showed.
  func browse(_ place: FilePlace) {
    browsing = FileBrowse(root: place)
  }

  /// Pushes a file's change, or a file or a folder on a branch, on the stack of `task`'s plan.
  func push(_ place: BoardPlace, onPlanOf task: String) {
    planPaths[task, default: []].append(place)
  }

  /// Whether a folder of `task`'s changes is open: as the user left it, else as the tree opens.
  func isOpen(_ folder: String, of task: String, opened: Set<String>) -> Bool {
    changeFolders[task]?[folder] ?? opened.contains(folder)
  }

  /// Opens a folder of `task`'s changes, or closes it.
  func toggle(_ folder: String, of task: String, opened: Set<String>) {
    changeFolders[task, default: [:]][folder] = !isOpen(folder, of: task, opened: opened)
  }

  /// The project of the conversation Chat shows, which the sky frames and brightens, as the web's
  /// does a project the board has open: a project's channel, or a thread in one, once the thread
  /// or its task is known.
  var skyFocus: String? {
    let channel: String?
    switch history.current {
    case .channel(let ref):
      channel = ref
    case .thread(let id):
      channel =
        feeds[history.current]?.thread?.channel
        ?? store.tasks.first { $0.id == id }.map { "\($0.project)/general" }
    }
    guard let channel, let slash = channel.firstIndex(of: "/") else {
      return nil
    }
    return String(channel[..<slash])
  }

  /// Where a link in a message goes. A task's, a proposal's, or a thread's link, or a message's,
  /// opens it in Chat; a file's or a folder's on a branch is for the view it was followed in to
  /// open; a cron's opens the board's own page for it in Safari, as does an address on the web;
  /// anything else goes nowhere.
  func follow(_ url: URL) -> LinkOutcome {
    guard url.scheme == nil else {
      let scheme = url.scheme?.lowercased() ?? ""
      return ["http", "https", "mailto"].contains(scheme) ? .safari(url) : .nowhere
    }
    let href = url.relativeString
    if let entity = entityOfHref(href) {
      switch entity.kind {
      case .task, .proposal, .thread:
        open(.thread(entity.id))
        return .opened
      case .message:
        open(
          entity.thread.map(Conversation.thread) ?? .channel(entity.channel ?? "general"),
          at: entity.id)
        return .opened
      case .cron:
        break
      }
    }
    if let place = FilePlace(href: href) {
      return .file(place)
    }
    guard href.hasPrefix("/"), let board else {
      return .nowhere
    }
    let base = board.absoluteString.hasSuffix("/")
      ? String(board.absoluteString.dropLast()) : board.absoluteString
    return URL(string: base + href).map(LinkOutcome.safari) ?? .nowhere
  }

  /// A message's markdown, read once for its text and the ids the board names.
  func document(for message: Message) -> MessageDocument {
    document(id: message.id, markdown: message.body)
  }

  /// Markdown the board keeps under `id`, a message's, a task's brief, a dashboard, or a file on a
  /// branch, read as a message is, once for its text and the ids the board names; a file's
  /// relative links and images go to the files beside it in `base`'s folder.
  func document(id: String, markdown: String, base: FileBase? = nil) -> MessageDocument {
    let entities = store.entities
    if let kept = documents[id], kept.body == markdown, kept.entities == entities {
      return kept.document
    }
    let document = MessageDocument(markdown: markdown, entities: entities, base: base)
    documents[id] = (markdown, entities, document)
    return document
  }

  /// How the board names an author, as the web's `displayName` does: the user by the GitHub
  /// account signed in, or else as "you".
  func displayName(_ author: String) -> String {
    author == "user" ? (actor?.signIn?.login ?? "you") : author
  }

  /// What a conversation is called: `#general`, or a thread's title once it is known.
  func name(of conversation: Conversation) -> String {
    switch conversation {
    case .channel(let ref):
      return "#" + (ref.split(separator: "/").last.map(String.init) ?? ref)
    case .thread(let id):
      // A proposal's thread is titled as the board announced it, which the web titles the proposal.
      if let proposal = store.proposal(id) {
        return proposal.title
      }
      if let thread = feeds[conversation]?.thread {
        return thread.title
      }
      return store.task(id)?.title ?? "the thread"
    }
  }

  // MARK: Entering and leaving

  private static let ended = "The board ended this sign-in."

  private func enter(board: URL, client: BoardClient, actor: BoardActor?) {
    generation += 1
    self.board = board
    self.client = client
    self.actor = actor
    memory = ConversationMemory(board: board, defaults: environment.defaults)
    history = ChatHistory()
    boardPath = []
    browsing = nil
    marks = [:]
    newThreads = [:]
    newThreadKeys = [:]
    openingThreads = []
    forgetSubjects()
    live.clear()
    feeds = [:]
    documents = [:]
    images = BoardImages()
    sky.clear()
    tab = .chat
    notice = nil
    phase = .signedIn
    Task { await store.refresh(using: self) }
  }

  /// Closes the sheets and the inspector of tasks and proposals, and drops what they said, and
  /// what the drafts' images on their way and their failures were.
  private func forgetSubjects() {
    advancing = nil
    advanceNotes = [:]
    deciding = nil
    reasons = [:]
    inspecting = nil
    planPaths = [:]
    changeFolders = [:]
    underWay = []
    refusals = [:]
    uploading = [:]
    uploadFailures = [:]
    heldLines = [:]
    uploadPreviews = [:]
  }

  private func leave(notice: String?) {
    generation += 1
    client = nil
    actor = nil
    memory = nil
    feeds = [:]
    documents = [:]
    images = BoardImages()
    viewing = nil
    startingThread = nil
    newThreads = [:]
    newThreadKeys = [:]
    openingThreads = []
    forgetSubjects()
    marks = [:]
    live.clear()
    store.clear()
    sky.clear()
    history = ChatHistory()
    boardPath = []
    browsing = nil
    showsSettings = false
    self.notice = notice
    phase = .signedOut
  }
}
