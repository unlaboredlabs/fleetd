// Progressive scroll-edge blur rendered as a leaf backdrop view behind floating chat chrome (the top
// islands and the bottom composer; layered in a plain RN View by ui/EdgeEffect.tsx so Fabric never mounts
// React children onto this view). UIKit's UIScrollEdgeEffect does not blur an inverted UIScrollView
// (scaleY: -1), and gradient-masked UIVisualEffectViews drop their backdrop blur on iOS 26/27. Instead,
// this view lays out 28 contiguous, non-overlapping, pixel-aligned UIVisualEffectView bands (alpha = 1,
// no mask) whose blur radius ramps smoothly from 0 at the thread edge to deep Gaussian blur at the screen
// edge via UIViewPropertyAnimator.fractionComplete (100% public UIKit API). Because bands never overlap,
// each pixel takes only one material pass (zero stepped tint bands over dark bubbles), while the fine ~4 pt
// slices produce a continuous Apple-style progressive blur. Animators are created only after bands have
// non-zero frames and rebuilt whenever bounds change (rotation, Duo fold/unfold, composer growth),
// on foreground return, and on light/dark trait changes; hidden under Reduce Transparency.
import ExpoModulesCore
import UIKit

public final class EdgeEffectModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FleetdEdgeEffect")

    View(EdgeEffectView.self) {
      Prop("side") { (view: EdgeEffectView, side: String) in
        view.side = side
      }
      Prop("tail") { (view: EdgeEffectView, tail: Double) in
        view.tail = max(0, CGFloat(tail))
      }
    }
  }
}

final class EdgeEffectView: ExpoView {
  /// Which edge of the screen this overlay hugs: "top" (islands) or "bottom" (composer).
  var side = "top" {
    didSet { if side != oldValue { needsRebuild = true; setNeedsLayout() } }
  }
  /// Extra points the progressive blur feathers past this view's inner edge into the thread.
  var tail: CGFloat = 20 {
    didSet { if tail != oldValue { needsRebuild = true; setNeedsLayout() } }
  }

  /// Fine contiguous slices (~4-5 pt each) so blur radius ramps smoothly with no overlap tint steps.
  private static let bandCount = 28

  private let container: UIView = {
    let view = UIView()
    view.isUserInteractionEnabled = false
    view.isAccessibilityElement = false
    view.backgroundColor = .clear
    return view
  }()

  private var bands: [UIVisualEffectView] = []
  private var animators: [UIViewPropertyAnimator] = []
  private var lastSize: CGSize = .zero
  private var needsRebuild = true
  private var rebuildScheduled = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = false
    isUserInteractionEnabled = false
    isAccessibilityElement = false
    addSubview(container)
    for _ in 0..<Self.bandCount {
      let band = UIVisualEffectView(effect: nil)
      band.isUserInteractionEnabled = false
      band.isAccessibilityElement = false
      band.clipsToBounds = true
      container.addSubview(band)
      bands.append(band)
    }
    updateReduceTransparency()
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(updateReduceTransparency),
      name: UIAccessibility.reduceTransparencyStatusDidChangeNotification,
      object: nil
    )
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleWillEnterForeground),
      name: UIApplication.willEnterForegroundNotification,
      object: nil
    )
    if #available(iOS 17.0, *) {
      registerForTraitChanges([UITraitUserInterfaceStyle.self]) { (self: EdgeEffectView, _) in
        self.needsRebuild = true
        self.setNeedsLayout()
      }
    }
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
    clearAnimators()
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      needsRebuild = true
      setNeedsLayout()
    } else {
      clearAnimators()
    }
  }

  @objc private func handleWillEnterForeground() {
    if window != nil {
      needsRebuild = true
      setNeedsLayout()
    }
  }

  @objc private func updateReduceTransparency() {
    let hidden = UIAccessibility.isReduceTransparencyEnabled
    container.isHidden = hidden
    if hidden {
      clearAnimators()
    } else if window != nil {
      needsRebuild = true
      setNeedsLayout()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()

    let w = bounds.width
    let h = bounds.height
    guard w > 0, h > 0 else { return }

    let total = h + tail
    let isBottom = side == "bottom"
    container.frame = isBottom
      ? CGRect(x: 0, y: -tail, width: w, height: total)
      : CGRect(x: 0, y: 0, width: w, height: total)

    // Pixel-align contiguous slices so there are no hairline gaps or overlapping seams.
    let scale = window?.screen.scale ?? traitCollection.displayScale.nonZero ?? 3
    let count = bands.count
    for i in 0..<count {
      let y0 = (CGFloat(i) * total / CGFloat(count) * scale).rounded() / scale
      let y1 = (CGFloat(i + 1) * total / CGFloat(count) * scale).rounded() / scale
      bands[i].frame = CGRect(x: 0, y: y0, width: w, height: max(0, y1 - y0))
    }

    // Build animators only after bands have real non-zero frames, and defer out of any enclosing
    // UIKit fold/rotation transition block so paused animators are never completed by a parent
    // CATransaction.
    if bounds.size != lastSize || needsRebuild {
      lastSize = bounds.size
      needsRebuild = false
      scheduleRebuild()
    }
  }

  private func scheduleRebuild() {
    guard !rebuildScheduled else { return }
    rebuildScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.rebuildScheduled = false
      self.rebuildAnimators()
    }
  }

  private func clearAnimators() {
    for animator in animators {
      animator.stopAnimation(true)
      if animator.state == .stopped {
        animator.finishAnimation(at: .current)
      }
    }
    animators.removeAll()
  }

  private func rebuildAnimators() {
    clearAnimators()
    guard !container.isHidden, window != nil, bounds.width > 0, bounds.height > 0 else { return }

    let isBottom = side == "bottom"
    let count = bands.count
    let style: UIBlurEffect.Style = .systemUltraThinMaterial

    for i in 0..<count {
      let band = bands[i]
      band.effect = nil
      // Normalized distance from the inner (thread) edge (0) to the outer (screen) edge (1).
      let raw = (CGFloat(i) + 0.5) / CGFloat(count)
      let t = isBottom ? raw : (1.0 - raw)
      // Smooth ease-in curve: skip near-zero slices (< 0.02) where CABackdropLayer can show a
      // 1 px dark edge seam, then ramp smoothly to deep blur across the status bar / outer edge.
      let fraction = min(0.72, pow(t, 1.85) * 0.72)
      guard fraction >= 0.02 else { continue }
      let animator = UIViewPropertyAnimator(duration: 1.0, curve: .linear) {
        band.effect = UIBlurEffect(style: style)
      }
      animator.pausesOnCompletion = true
      animator.fractionComplete = fraction
      animators.append(animator)
    }
  }
}

private extension CGFloat {
  var nonZero: CGFloat? { self > 0 ? self : nil }
}
