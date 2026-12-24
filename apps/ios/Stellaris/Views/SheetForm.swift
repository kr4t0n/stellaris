import SwiftUI

/// A probe of ways to keep a sheet's refusal above the keyboard, chosen by `REVEAL`.
struct SheetForm<Fields: View>: View {
  let refusal: String?
  let identifier: String
  @ViewBuilder let fields: Fields

  private let mode = ProcessInfo.processInfo.environment["REVEAL"] ?? "none"

  var body: some View {
    ScrollViewReader { proxy in
      Form {
        fields
        if let refusal {
          Section {
            Text(refusal)
              .foregroundStyle(MessageColor.failure)
              .accessibilityIdentifier(identifier)
              .id(identifier)
          }
        }
      }
      .defaultScrollAnchor(mode == "anchor" && refusal != nil ? .bottom : nil, for: .sizeChanges)
      .onScrollGeometryChange(for: String.self) { geometry in
        "offset \(Int(geometry.contentOffset.y)) insets \(Int(geometry.contentInsets.top))"
          + "/\(Int(geometry.contentInsets.bottom)) content \(Int(geometry.contentSize.height))"
          + " container \(Int(geometry.containerSize.height))"
      } action: { _, now in
        RevealLog.write("geometry \(now)")
      }
      .onScrollGeometryChange(for: CGFloat.self) { geometry in
        geometry.contentInsets.bottom.rounded()
      } action: { _, _ in
        if mode == "inset" {
          show(with: proxy, "inset")
        }
      }
      .onChange(of: refusal) {
        RevealLog.write("refusal \(refusal == nil ? "gone" : "set")")
        switch mode {
        case "now", "inset": show(with: proxy, "change")
        case "yield":
          Task {
            await Task.yield()
            show(with: proxy, "change, yielded")
          }
        default: break
        }
      }
      .onReceive(
        NotificationCenter.default.publisher(for: UIResponder.keyboardWillShowNotification)
      ) { _ in
        RevealLog.write("keyboard will show")
      }
      .onReceive(
        NotificationCenter.default.publisher(for: UIResponder.keyboardDidHideNotification)
      ) { _ in
        RevealLog.write("keyboard did hide")
      }
      .onReceive(
        NotificationCenter.default.publisher(for: UIResponder.keyboardDidShowNotification)
      ) { _ in
        RevealLog.write("keyboard did show")
        if mode == "now" || mode == "yield" {
          show(with: proxy, "did show")
        }
      }
    }
  }

  private func show(with proxy: ScrollViewProxy, _ why: String) {
    guard refusal != nil else {
      return
    }
    RevealLog.write("scroll: \(why)")
    withAnimation {
      proxy.scrollTo(identifier, anchor: .top)
    }
  }
}

/// Lines for the probe's tests to print, in a file the simulator's processes share.
enum RevealLog {
  static func write(_ line: String) {
    guard let path = ProcessInfo.processInfo.environment["REVEAL_LOG"] else {
      return
    }
    if !FileManager.default.fileExists(atPath: path) {
      _ = FileManager.default.createFile(atPath: path, contents: nil)
    }
    guard let file = FileHandle(forWritingAtPath: path) else {
      return
    }
    _ = try? file.seekToEnd()
    try? file.write(
      contentsOf: Data(
        "\(String(format: "%.2f", Date.now.timeIntervalSince1970)) \(line)\n".utf8))
    try? file.close()
  }
}
