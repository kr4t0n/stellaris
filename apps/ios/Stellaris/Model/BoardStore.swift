import BoardKit
import Foundation
import Observation

/// Whether something the app shows has loaded.
enum Loading: Equatable, Sendable {
  case idle, loading, loaded
  /// The board couldn't be reached, or refused with this message.
  case failed(String)

  init(_ error: any Error) {
    if let error = error as? BoardError, error.status != 0 {
      self = .failed(error.message)
    } else {
      self = .failed(Loading.unreachable)
    }
  }

  static let unreachable = "Can't reach the board"
}

/// How a read of a path on a branch stands, apart from its answer: the board's 404 and 503 are
/// told apart, since a view says each in its own words, as the web's do.
enum BranchRead: Equatable, Sendable {
  case loading, loaded
  /// The branch, or the path on it, isn't there.
  case missing
  /// The runner the project lives on isn't connected.
  case away
  /// The board couldn't be reached, or refused with this message.
  case failed(String)

  init(_ error: any Error) {
    if let error = error as? BoardError, error.status == 404 {
      self = .missing
    } else if let error = error as? BoardError, error.status == 503 {
      self = .away
    } else if case .failed(let reason) = Loading(error) {
      self = .failed(reason)
    } else {
      self = .failed(Loading.unreachable)
    }
  }
}

/// How a read of a file's change on a task's branch stands, apart from its answer: the board's 503
/// is told apart, and any other refusal keeps the board's words, as the web shows them.
enum ChangeRead: Equatable, Sendable {
  case loading, loaded
  /// The runner the project lives on isn't connected.
  case away
  /// The board couldn't be reached, or refused with this message.
  case failed(String)

  init(_ error: any Error) {
    if let error = error as? BoardError, error.status == 503 {
      self = .away
    } else if case .failed(let reason) = Loading(error) {
      self = .failed(reason)
    } else {
      self = .failed(Loading.unreachable)
    }
  }
}

/// The board as Board and Needs you show it, loaded when the app signs in, comes back to the
/// foreground, or is pulled to refresh.
@MainActor @Observable final class BoardStore {
  private(set) var state: Loading = .idle
  private(set) var channels: [ChannelSummary] = []
  private(set) var projects: [Project] = []
  /// Every project's tasks.
  private(set) var tasks: [BoardTask] = [] {
    didSet { index() }
  }
  private(set) var proposals: [Proposal] = [] {
    didSet { index() }
  }
  private(set) var requests: [UserRequest] = []
  /// The roster, for each author's CLI mark.
  private(set) var members: [Member] = []
  /// Every thread, for the titles its id reads as.
  private(set) var threads: [ThreadSummary] = [] {
    didSet { index() }
  }
  /// The messages the board's text has named by id so far, as the board looked them up.
  private(set) var messageRefs: [MessageRef] = [] {
    didSet { index() }
  }
  /// Tasks read alone, as a thread whose subject the lists leave out, an archived project's.
  private(set) var lookedUpTasks: [String: BoardTask] = [:]
  /// Each project's dashboard as last read, and how its read went.
  private(set) var dashboards: [String: Dashboard] = [:]
  private(set) var dashboardStates: [String: Loading] = [:]
  /// The registered runners, read when the runners screen first shows and again as events touch
  /// them, kept through a read that fails; `runnersState` stays idle until that first read.
  private(set) var runners: [Runner] = []
  private(set) var runnersState: Loading = .idle
  /// The release the server runs, read with the runners; nil until that read answered.
  private(set) var serverVersion: String?
  @ObservationIgnored private var runnersReads = 0
  /// How many times each lone task and each dashboard has been read, from the first read on, so an
  /// event reads again what is on its first read or failed it too, and an answer a later read
  /// overtook changes nothing.
  @ObservationIgnored private(set) var taskReads: [String: Int] = [:]
  @ObservationIgnored private(set) var dashboardReads: [String: Int] = [:]
  /// Each path on a branch as last read, how its read went, and what its view shows, by
  /// `fileKey`.
  private(set) var branchFiles: [BranchFileKey: BranchFile] = [:]
  private(set) var branchFileStates: [BranchFileKey: BranchRead] = [:]
  private(set) var shownFiles: [BranchFileKey: ShownFile] = [:]
  @ObservationIgnored private var branchFileReads: [BranchFileKey: Int] = [:]
  /// How many views show each path, which an event that touches it reads again; one no view shows
  /// is read again when a view next shows it.
  @ObservationIgnored private(set) var branchFilesShown: [FilePlace: Int] = [:]
  /// What each task's branch changed as last read, with the tree its plan shows, and how its read
  /// went, by task.
  private(set) var taskChanges: [String: ShownChanges] = [:]
  private(set) var taskChangeStates: [String: BranchRead] = [:]
  @ObservationIgnored private var taskChangeReads: [String: Int] = [:]
  /// How many views show each task's changes, which an event that touches them reads again.
  @ObservationIgnored private(set) var taskChangesShown: [String: Int] = [:]
  /// What each task's branch did to a file as last read, with its patch's rows, and how its read
  /// went, by task and path.
  private(set) var taskDiffs: [ChangeKey: ShownDiff] = [:]
  private(set) var taskDiffStates: [ChangeKey: ChangeRead] = [:]
  @ObservationIgnored private var taskDiffReads: [ChangeKey: Int] = [:]
  /// How many views show each file's change, which an event that touches it reads again.
  @ObservationIgnored private(set) var taskDiffsShown: [ChangeKey: Int] = [:]
  /// How the user's own posts are named: the GitHub account signed in, or else "you".
  var userName = "you" {
    didSet { index() }
  }
  /// What each id in the board's text names, as the web's `entityIndex` reads them: a message as
  /// whose post it is and where, a thread by its title, as its subject for a task's or a
  /// proposal's, then each task and each proposal, each later one winning.
  private(set) var entities: [String: EntityTitle] = [:]
  /// The ids asked about, each once, since a message never moves once posted.
  @ObservationIgnored private var asked: Set<String> = []

  /// What waits on the user, as the web's Needs you lists it.
  var attention: [Attention] {
    needsYou(proposals: proposals, tasks: tasks, requests: requests)
  }

  /// The society's channels that take posts.
  var societyChannels: [ChannelSummary] {
    channels.filter { $0.project == nil && $0.archived == nil }
  }

  /// The projects not archived.
  var openProjects: [Project] {
    projects.filter { $0.archived == nil }
  }

  func channels(of project: String) -> [ChannelSummary] {
    channels.filter { $0.project == project && $0.archived == nil }
  }

  /// A project's tasks still in play, oldest first.
  func tasksInPlay(of project: String) -> [BoardTask] {
    tasks.filter { task in
      guard task.project == project else {
        return false
      }
      switch TaskPhase(of: task) {
      case .done, .abandoned: return false
      case .returned, .waiting, .working, .landing, .unknown: return true
      }
    }
  }

  /// The task by its id, as the lists or a read of it alone last gave it.
  func task(_ id: String) -> BoardTask? {
    tasks.first { $0.id == id } ?? lookedUpTasks[id]
  }

  func proposal(_ id: String) -> Proposal? {
    proposals.first { $0.id == id }
  }

  /// A project's tasks, in play and ended, as the lists last gave them.
  func tasks(of project: String) -> [BoardTask] {
    tasks.filter { $0.project == project }
  }

  /// Shows `task` as the board just answered it, ahead of the next read of the lists.
  func replace(_ task: BoardTask) {
    if let index = tasks.firstIndex(where: { $0.id == task.id }) {
      tasks[index] = task
    } else {
      lookedUpTasks[task.id] = task
    }
  }

  /// Reads the task alone, for a thread whose subject the lists leave out; a read that fails, that
  /// a later read overtook, or that comes back once the app has signed out or in again, changes
  /// nothing.
  func lookUpTask(_ id: String, using model: AppModel) async {
    let signIn = model.generation
    let read = (taskReads[id] ?? 0) + 1
    taskReads[id] = read
    guard let task = try? await model.send(BoardAPI.task(id)), model.generation == signIn,
      taskReads[id] == read
    else {
      return
    }
    if tasks.contains(where: { $0.id == id }) {
      replace(task)
    } else {
      lookedUpTasks[id] = task
    }
  }

  /// Reads a project's dashboard, keeping the last one read through a read that fails; an answer a
  /// later read overtook changes nothing.
  func loadDashboard(_ project: String, using model: AppModel) async {
    let signIn = model.generation
    let read = (dashboardReads[project] ?? 0) + 1
    dashboardReads[project] = read
    if dashboards[project] == nil {
      dashboardStates[project] = .loading
    }
    do {
      let dashboard = try await model.send(BoardAPI.dashboard(project: project))
      guard model.generation == signIn, dashboardReads[project] == read else {
        return
      }
      dashboards[project] = dashboard
      dashboardStates[project] = .loaded
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn, dashboardReads[project] == read, dashboards[project] == nil {
        dashboardStates[project] = Loading(error)
      }
    }
  }

  /// Reads the runners and the server's release, keeping the last answer through a read that
  /// fails; an answer a later read overtook changes nothing. The release dresses the list alone,
  /// so the runners show without it.
  func loadRunners(using model: AppModel) async {
    let signIn = model.generation
    runnersReads += 1
    let read = runnersReads
    if runnersState != .loaded {
      runnersState = .loading
    }
    async let version = try? model.send(BoardAPI.version())
    do {
      let runners = try await model.send(BoardAPI.runners())
      let release = await version
      guard model.generation == signIn, runnersReads == read else {
        return
      }
      self.runners = runners
      if let release {
        serverVersion = release.version
      }
      runnersState = .loaded
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn, runnersReads == read, runnersState != .loaded {
        runnersState = Loading(error)
      }
    }
  }

  /// What a path's read is kept by: the place with no line, and for a project's default branch
  /// the branch the board names as it now, as the web keys its query, so a project whose default
  /// branch changed is read afresh rather than shown under the old branch's answer.
  func fileKey(_ place: FilePlace) -> BranchFileKey {
    switch place.source {
    case .task:
      BranchFileKey(place: place.unlined, branch: nil)
    case .project(let slug):
      BranchFileKey(
        place: place.unlined, branch: projects.first { $0.slug == slug }?.defaultBranch)
    }
  }

  /// The path's last answer on the branch it is kept by now.
  func branchFile(_ place: FilePlace) -> BranchFile? { branchFiles[fileKey(place)] }

  /// How the path's read on the branch it is kept by now went; nil before its first.
  func branchFileState(_ place: FilePlace) -> BranchRead? { branchFileStates[fileKey(place)] }

  /// What the path's view shows, worked out when its answer landed.
  func shownFile(_ place: FilePlace) -> ShownFile? { shownFiles[fileKey(place)] }

  /// Reads a path on a branch, keeping the last answer through a read that fails, as the web keeps
  /// a query's data; an answer a later read overtook changes nothing. A file's content is decoded
  /// once, off the main actor, as the web's view keeps `viewOf`'s answer, never as a view redraws.
  func loadBranchFile(_ place: FilePlace, using model: AppModel) async {
    let key = fileKey(place)
    let signIn = model.generation
    let read = (branchFileReads[key] ?? 0) + 1
    branchFileReads[key] = read
    if branchFiles[key] == nil {
      branchFileStates[key] = .loading
    }
    do {
      let file = try await model.send(BoardAPI.branchFile(key.place.source, path: key.place.path))
      let shown = await ShownFile.decoding(file)
      guard model.generation == signIn, branchFileReads[key] == read else {
        return
      }
      branchFiles[key] = file
      shownFiles[key] = shown
      branchFileStates[key] = .loaded
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn, branchFileReads[key] == read, branchFiles[key] == nil {
        branchFileStates[key] = BranchRead(error)
      }
    }
  }

  /// Notes that a view shows `place`, or no longer does.
  func showing(_ place: FilePlace, _ shown: Bool) {
    let key = place.unlined
    let count = (branchFilesShown[key] ?? 0) + (shown ? 1 : -1)
    branchFilesShown[key] = count > 0 ? count : nil
  }

  /// Reads what a task's branch changed, keeping the last answer through a read that fails, as the
  /// web keeps a query's data; an answer a later read overtook changes nothing. The tree is built
  /// once, off the main actor, as the answer lands.
  func loadTaskChanges(_ task: String, using model: AppModel) async {
    let signIn = model.generation
    let read = (taskChangeReads[task] ?? 0) + 1
    taskChangeReads[task] = read
    if taskChanges[task] == nil {
      taskChangeStates[task] = .loading
    }
    do {
      let changes = try await model.send(BoardAPI.taskChanges(task))
      let shown = await ShownChanges.building(changes)
      guard model.generation == signIn, taskChangeReads[task] == read else {
        return
      }
      taskChanges[task] = shown
      taskChangeStates[task] = .loaded
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn, taskChangeReads[task] == read, taskChanges[task] == nil {
        taskChangeStates[task] = BranchRead(error)
      }
    }
  }

  /// Reads what a task's branch did to one file, as `loadTaskChanges` reads its changes, its rows
  /// worked out once as the answer lands.
  func loadTaskDiff(_ key: ChangeKey, using model: AppModel) async {
    let signIn = model.generation
    let read = (taskDiffReads[key] ?? 0) + 1
    taskDiffReads[key] = read
    if taskDiffs[key] == nil {
      taskDiffStates[key] = .loading
    }
    do {
      let diff = try await model.send(BoardAPI.taskDiff(key.task, path: key.path))
      let shown = await ShownDiff.reading(diff)
      guard model.generation == signIn, taskDiffReads[key] == read else {
        return
      }
      taskDiffs[key] = shown
      taskDiffStates[key] = .loaded
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn, taskDiffReads[key] == read, taskDiffs[key] == nil {
        taskDiffStates[key] = ChangeRead(error)
      }
    }
  }

  /// Notes that a view shows a task's changes, or no longer does.
  func showingChanges(_ task: String, _ shown: Bool) {
    let count = (taskChangesShown[task] ?? 0) + (shown ? 1 : -1)
    taskChangesShown[task] = count > 0 ? count : nil
  }

  /// Notes that a view shows a file's change, or no longer does.
  func showingDiff(_ key: ChangeKey, _ shown: Bool) {
    let count = (taskDiffsShown[key] ?? 0) + (shown ? 1 : -1)
    taskDiffsShown[key] = count > 0 ? count : nil
  }

  /// A line with each id the board names read as its title, for a place that can't hold a link.
  func titled(_ line: String) -> String {
    splitEntities(line, index: entities).map { piece in
      switch piece {
      case .text(let text): text
      case .entity(_, let entity): entity.title
      }
    }.joined()
  }

  /// The CLI `author` runs on; nil for the user, the board, or a name the roster doesn't have.
  func cli(of author: String) -> OrUnknown<CliKind>? {
    members.first { $0.name == author }?.cli
  }

  /// Looks up, as the web's `MessageLookup` does, the ids `texts` name that nothing names yet,
  /// which may name messages. An id is asked about once; one that names no message, or whose
  /// lookup failed, stays as written.
  func lookUpMessages(in texts: [String], using model: AppModel) async {
    var ids: [String] = []
    for text in texts {
      for id in unknownIds(text, index: entities) where !asked.contains(id) {
        asked.insert(id)
        ids.append(id)
      }
    }
    let signIn = model.generation
    var found: [MessageRef] = []
    for start in stride(from: 0, to: ids.count, by: BoardAPI.messageLookupLimit) {
      let batch = Array(ids[start..<min(start + BoardAPI.messageLookupLimit, ids.count)])
      if let refs = try? await model.send(BoardAPI.messages(batch)) {
        found += refs
      }
    }
    if !found.isEmpty, model.generation == signIn {
      messageRefs += found
    }
  }

  private func index() {
    let titles = Dictionary(
      threads.map { ($0.thread.id, $0.thread.title) }, uniquingKeysWith: { $1 })
    let user = userName
    var index = messageTitles(
      messageRefs, threadTitles: titles, name: { $0 == "user" ? user : $0 })
    for summary in threads {
      let thread = summary.thread
      let kind: EntityKind =
        switch thread.subject?.kind {
        case .known(.task)?: .task
        case .known(.proposal)?: .proposal
        default: .thread
        }
      index[thread.id] = EntityTitle(kind: kind, title: thread.title)
    }
    for task in tasks {
      index[task.id] = EntityTitle(kind: .task, title: task.title)
    }
    for proposal in proposals {
      index[proposal.id] = EntityTitle(
        kind: .proposal, title: describeCharter(proposal.kind, proposal.charter))
    }
    entities = index
  }

  func projectName(_ slug: String) -> String {
    projects.first { $0.slug == slug }?.name ?? slug
  }

  /// A line with each id the board names in it read as its title, as the web's sky reads a post's
  /// line with `withTitles` over the whole index: standing alone, not in a path or a file name,
  /// with a title it echoes said once.
  func withEntityTitles(_ line: String) -> String {
    withTitles(line, index: entities)
  }

  /// The lists `reload` reads again, as the web's queries name them (`staleKeys`).
  static let lists: Set<String> = [
    "channels", "projects", "tasks", "proposals", "requests", "members", "threads",
  ]

  /// Loads again the lists `names` names, as events that touched them ask, leaving the rest of
  /// the board as it was. What comes back once the app has signed out, or in again, is dropped,
  /// and so is a list that fails to load, which stays as it was.
  func reload(_ names: Set<String>, using model: AppModel) async {
    let signIn = model.generation
    func load<Value>(_ name: String, _ request: BoardRequest<Value>) async -> Value? {
      guard names.contains(name), let value = try? await model.send(request),
        model.generation == signIn
      else {
        return nil
      }
      return value
    }
    if let channels = await load("channels", BoardAPI.channels()) {
      self.channels = channels
    }
    if let proposals = await load("proposals", BoardAPI.proposals()) {
      self.proposals = proposals
    }
    if let members = await load("members", BoardAPI.members()) {
      self.members = members
    }
    if let threads = await load("threads", BoardAPI.threads()) {
      self.threads = threads
    }
    if let requests = await load("requests", BoardAPI.requests()) {
      self.requests = requests
      await lookUpMessages(in: requests.map(\.message.body), using: model)
    }
    if !names.isDisjoint(with: ["projects", "tasks"]) {
      await reloadProjects(using: model)
    }
  }

  /// The citizens a mention typed as `prefix` offers, as the web's composer offers them: active
  /// ones with a CLI, in the roster's order, six at most.
  func mentionable(_ prefix: String) -> [Member] {
    Array(
      members.filter { member in
        member.status == .known(.active) && member.cli != nil && member.name.hasPrefix(prefix)
      }
      .prefix(6))
  }

  /// Why `channel` takes no posts, if it doesn't: it was archived, or its project was. The board
  /// refuses posts and threads there.
  func readOnly(_ channel: String) -> ReadOnly? {
    if let archived = channels.first(where: { $0.ref == channel })?.archived {
      return .archived(archived)
    }
    let parts = channel.split(separator: "/")
    if parts.count > 1, let project = projects.first(where: { $0.slug == parts[0] }),
      project.archived != nil
    {
      return .projectArchived(project.name)
    }
    return nil
  }

  /// Why a channel takes no posts.
  enum ReadOnly: Equatable {
    case archived(ArchivedChannel)
    case projectArchived(String)
  }

  /// Loads the projects and their tasks again, as an event that touched them asks, leaving the
  /// rest of the board as it was. What comes back once the app has signed out, or in again, is
  /// dropped, and so is a load that fails: the sky keeps what it had.
  func reloadProjects(using model: AppModel) async {
    let signIn = model.generation
    do {
      let projects = try await model.send(BoardAPI.projects())
      var tasks: [BoardTask] = []
      for project in projects where project.archived == nil {
        tasks += try await model.send(BoardAPI.tasks(project: project.slug))
      }
      guard model.generation == signIn else {
        return
      }
      self.projects = projects
      self.tasks = tasks
    } catch {
      return
    }
  }

  /// Loads the board `model` is signed in to. What comes back once it has signed out, or in again,
  /// is dropped.
  func refresh(using model: AppModel) async {
    let signIn = model.generation
    if state != .loaded {
      state = .loading
    }
    do {
      async let channels = model.send(BoardAPI.channels())
      async let projects = model.send(BoardAPI.projects())
      async let proposals = model.send(BoardAPI.proposals())
      async let requests = model.send(BoardAPI.requests())
      // The roster and the threads only dress what the rest shows, so the board loads without them.
      async let members = try? model.send(BoardAPI.members())
      async let threads = try? model.send(BoardAPI.threads())
      let loaded = try await (channels, projects, proposals, requests)
      let dressing = await (members, threads)
      var tasks: [BoardTask] = []
      for project in loaded.1 where project.archived == nil {
        tasks += try await model.send(BoardAPI.tasks(project: project.slug))
      }
      guard model.generation == signIn else {
        return
      }
      self.channels = loaded.0
      self.projects = loaded.1
      self.proposals = loaded.2
      self.requests = loaded.3
      self.tasks = tasks
      if let members = dressing.0 {
        self.members = members
      }
      if let threads = dressing.1 {
        self.threads = threads
      }
      state = .loaded
      await lookUpMessages(in: loaded.3.map(\.message.body), using: model)
    } catch is CancellationError {
      return
    } catch {
      if model.generation == signIn {
        state = Loading(error)
      }
    }
  }

  /// Shows projects and tasks as they stand, for the sky's snapshots.
  func show(projects: [Project], tasks: [BoardTask]) {
    self.projects = projects
    self.tasks = tasks
    state = .loaded
  }

  func clear() {
    state = .idle
    channels = []
    projects = []
    tasks = []
    proposals = []
    requests = []
    members = []
    threads = []
    messageRefs = []
    asked = []
    lookedUpTasks = [:]
    dashboards = [:]
    dashboardStates = [:]
    runners = []
    runnersState = .idle
    serverVersion = nil
    taskReads = [:]
    dashboardReads = [:]
    branchFiles = [:]
    branchFileStates = [:]
    shownFiles = [:]
    branchFileReads = [:]
    branchFilesShown = [:]
    taskChanges = [:]
    taskChangeStates = [:]
    taskChangeReads = [:]
    taskChangesShown = [:]
    taskDiffs = [:]
    taskDiffStates = [:]
    taskDiffReads = [:]
    taskDiffsShown = [:]
  }
}

/// A path on a branch as its read is kept: the place with no line, and the branch the board named
/// as the project's default when it was read, or nil for a task's branch.
struct BranchFileKey: Hashable, Sendable {
  let place: FilePlace
  let branch: String?
}

/// What a file's view shows, worked out once when its answer lands: its bytes, the kind `viewOf`
/// reads it as, and a text file's lines, each nil or empty where it has none, as for a folder or a
/// file past the board's limit.
struct ShownFile: Sendable {
  let data: Data?
  let view: FileView?
  let lines: [String]

  @concurrent static func decoding(_ file: BranchFile) async -> ShownFile {
    guard file.kind == .known(.file), let data = file.data else {
      return ShownFile(data: nil, view: nil, lines: [])
    }
    let view = viewOf(file.path, data)
    if case .text(let text) = view {
      return ShownFile(data: data, view: view, lines: fileLines(text))
    }
    return ShownFile(data: data, view: view, lines: [])
  }
}

/// A file a task's branch changed, which its change is read and kept by.
struct ChangeKey: Hashable, Sendable {
  let task: String
  let path: String
}

/// What a task's branch changed, with the tree the plan shows of it and the folders that tree opens
/// with, built once when the answer lands, as the web's view keeps `fileTree`'s answer.
struct ShownChanges: Sendable {
  let changes: BranchChanges
  let tree: TreeFolder
  let opened: Set<String>

  @concurrent static func building(_ changes: BranchChanges) async -> ShownChanges {
    let tree = fileTree(changes.files)
    return ShownChanges(changes: changes, tree: tree, opened: Set(openFolders(tree)))
  }
}

/// What a task's branch did to a file, with its patch as rows, read once when the answer lands.
struct ShownDiff: Sendable {
  let diff: BranchFileDiff
  let rows: [PatchRow]

  @concurrent static func reading(_ diff: BranchFileDiff) async -> ShownDiff {
    ShownDiff(diff: diff, rows: patchRows(diff.patch ?? ""))
  }
}

extension FilePlace {
  /// The place with no cited line, which its read and its answer are kept by.
  var unlined: FilePlace { FilePlace(source: source, path: path) }
}

extension Proposal {
  /// What a proposal is called, as the web's `proposalTitle` says it: "Member eng-2 as engineer on
  /// claude for demo".
  var title: String { proposalTitle(self) }
}

/// A conversation's messages as last loaded, kept by conversation so a view built again shows them
/// at once.
@MainActor @Observable final class ConversationFeed {
  let conversation: Conversation
  private(set) var state: Loading = .idle
  /// The thread itself, for a thread: its title, and the channel Back goes to.
  private(set) var thread: BoardThread?
  private(set) var messages: [Message] = []
  /// The load under way when an event last touched the conversation, which an answer read before
  /// the event leaves standing; nil once a load that started after it has answered.
  @ObservationIgnored private var staleSince: Int?

  init(conversation: Conversation) {
    self.conversation = conversation
  }

  /// Whether an event touched the conversation since a load that started after it, so it is read
  /// again when it is next shown.
  var stale: Bool { staleSince != nil }

  func markStale() {
    staleSince = loads
  }

  /// What the user posted here, each with the number of loads begun when its answer came. A read
  /// begun by then was asked before the board may have had the post, so its answer can lack it: the
  /// post stays after what that read brings until a read begun later answers, as the board has it.
  @ObservationIgnored private var posted: [(message: Message, loadsBefore: Int)] = []

  /// Puts a message the user posted here at the end, where a read puts the newest, unless a read
  /// brought it already: a post's answer carries the message, so it shows before the read the
  /// board's event brings, which then lays the conversation out as the board has it.
  func received(_ message: Message) {
    guard !messages.contains(where: { $0.id == message.id }) else {
      return
    }
    posted.append((message, loads))
    messages.append(message)
  }

  /// What read `load` brought, with what the user posted here that a read begun before the post
  /// may lack after it. A read begun after a post answered settles it, whether it brought it or
  /// not, as a channel's read keeps only its newest messages.
  private func withPosted(_ read: [Message], load: Int) -> [Message] {
    posted.removeAll { $0.loadsBefore < load }
    return read + posted.map(\.message).filter { mine in !read.contains { $0.id == mine.id } }
  }

  /// Counts loads, so an answer that a later load's overtook changes nothing.
  @ObservationIgnored private var loads = 0

  /// Reads the conversation again, and returns once the read has ended. The read is a task of its
  /// own, which cancelling the caller leaves going: SwiftUI cancels the view's task as Chat's tab
  /// comes forward with another conversation, yet goes on showing the view and never starts its
  /// task again, and it can cancel a pull's task too. Cancelled with them, the read would leave the
  /// conversation loading with nothing left to load it.
  func load(using model: AppModel) async {
    loads += 1
    let load = loads
    if state != .loaded {
      state = .loading
    }
    await Task { await read(load, using: model) }.value
  }

  private func read(_ load: Int, using model: AppModel) async {
    do {
      switch conversation {
      case .channel(let ref):
        let messages = try await model.send(BoardAPI.channel(ref))
        guard load == loads else {
          return
        }
        self.messages = withPosted(messages, load: load)
      case .thread(let id):
        let detail = try await model.send(BoardAPI.thread(id))
        guard load == loads else {
          return
        }
        thread = detail.thread
        messages = withPosted(detail.messages, load: load)
      }
      state = .loaded
      if let since = staleSince, load > since {
        staleSince = nil
      }
      await model.store.lookUpMessages(in: messages.map(\.body), using: model)
    } catch is CancellationError {
      return
    } catch {
      if load == loads, state != .loaded {
        state = Loading(error)
      }
    }
  }
}
