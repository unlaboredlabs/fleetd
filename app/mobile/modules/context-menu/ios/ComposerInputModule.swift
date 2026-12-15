import ExpoModulesCore
import UIKit

public final class ComposerInputModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FleetdComposerInput")
    View(ComposerInputView.self) {
      Events("onPickerKey")
      Prop("picking") { (view: ComposerInputView, picking: Bool) in
        view.picking = picking
      }
      Prop("ranges") { (view: ComposerInputView, ranges: [ChipRange]) in
        view.ranges = ranges
      }
      Prop("accent") { (view: ComposerInputView, accent: UIColor) in
        view.accent = accent
      }
    }
  }
}

struct ChipRange: Record {
  @Field var start = 0
  @Field var end = 0
}

final class ComposerInputView: ExpoView {
  let onPickerKey = EventDispatcher()
  var picking = false
  var ranges: [ChipRange] = [] { didSet { setNeedsLayout() } }
  var accent = UIColor.systemBlue { didSet { setNeedsLayout() } }
  private let outlines = CAShapeLayer()

  override var keyCommands: [UIKeyCommand]? {
    guard picking else { return nil }
    return [UIKeyCommand.inputUpArrow, UIKeyCommand.inputDownArrow, UIKeyCommand.inputEscape, "\t", "\r"].map { key in
      let command = UIKeyCommand(input: key, modifierFlags: [], action: #selector(choose(_:)))
      command.wantsPriorityOverSystemBehavior = true
      return command
    }
  }

  @objc private func choose(_ command: UIKeyCommand) {
    guard picking, let input = command.input else { return }
    let keys = [UIKeyCommand.inputUpArrow: "ArrowUp", UIKeyCommand.inputDownArrow: "ArrowDown",
                UIKeyCommand.inputEscape: "Escape", "\t": "Tab", "\r": "Enter"]
    onPickerKey(["key": keys[input] ?? input])
  }

  private func textView(in view: UIView) -> UITextView? {
    if let input = view as? UITextView { return input }
    for child in view.subviews {
      if let input = textView(in: child) { return input }
    }
    return nil
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard !ranges.isEmpty, let input = textView(in: self) else {
      outlines.removeFromSuperlayer()
      return
    }
    let path = UIBezierPath()
    for span in ranges {
      guard let start = input.position(from: input.beginningOfDocument, offset: span.start),
            let end = input.position(from: input.beginningOfDocument, offset: span.end),
            let range = input.textRange(from: start, to: end) else { continue }
      for selection in input.selectionRects(for: range) where selection.rect.width > 0 {
        path.append(UIBezierPath(roundedRect: selection.rect.insetBy(dx: -1.5, dy: 0.5), cornerRadius: 5))
      }
    }
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    outlines.path = path.cgPath
    outlines.fillColor = accent.withAlphaComponent(0.10).cgColor
    outlines.strokeColor = accent.withAlphaComponent(0.42).cgColor
    outlines.lineWidth = 0.75
    if outlines.superlayer !== input.layer { input.layer.addSublayer(outlines) }
    CATransaction.commit()
  }
}
