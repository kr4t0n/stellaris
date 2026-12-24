import SwiftUI

/// The form of a sheet that sends something to the board: its fields, then, in a section under
/// them, why the last try didn't go. The form scrolls to those words when they come, and again as
/// the keyboard rises, so they show above it with nothing to scroll by hand: a field that waited
/// while the try went takes the keyboard back only after the refusal shows.
struct SheetForm<Fields: View>: View {
  /// Why the last try didn't go, in the board's words, if it didn't.
  let refusal: String?
  /// The refusal's accessibility identifier.
  let identifier: String
  @ViewBuilder let fields: Fields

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
      .onChange(of: refusal) {
        show(with: proxy)
      }
      // As the inset passes the home indicator's 34 points, not once the keyboard is up: that late,
      // the scroll hides the sheet's title even over a short text, and a drag down then scrolls the
      // form rather than closing the sheet. Only as it passes, since the inset grows on while the
      // sheet is dragged away.
      .onScrollGeometryChange(for: Bool.self) { geometry in
        geometry.contentInsets.bottom > 44
      } action: { _, covered in
        if covered {
          show(with: proxy)
        }
      }
    }
  }

  /// Scrolls to the refusal, to its first line when it is taller than the room above the keyboard.
  private func show(with proxy: ScrollViewProxy) {
    guard refusal != nil else {
      return
    }
    withAnimation {
      proxy.scrollTo(identifier, anchor: .top)
    }
  }
}
