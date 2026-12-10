// Progressive scroll-edge blur rendered as a leaf backdrop view behind floating chat chrome (the top
// islands and the bottom composer; layered in a plain RN View by ui/EdgeEffect.tsx so Fabric never mounts
// React children onto this view).
//
// On iOS 26+, UIKit's UIScrollEdgeEffect (.soft) renders a continuous GPU variable-radius Gaussian blur
// and adaptive fade (the exact scroll-edge pocket used by Messages and Mail), with zero stepped slices,
// zero horizontal streaks, and zero material wash over pure light/dark backgrounds. Because the chat's
// FlatList is inverted and inset from the iPhone Duo's side strip, this view hosts its own transparent,
// non-interactive, non-inverted UIScrollView spanning the view's full width and anchors a bar-sized
// (<= 44 pt) transparent UIImageView at the inner edge via UIScrollEdgeElementContainerInteraction.
// UIKit sizes its soft pocket from the outer edge through that anchor and feathers it naturally into
// the thread, automatically adapting to light/dark mode and Reduce Transparency.
import ExpoModulesCore
import UIKit

public final class EdgeEffectModule: Module {
  public func definition() -> ModuleDefinition {
    Name("FleetdEdgeEffect")

    Constant("supported") { () -> Bool in
      if #available(iOS 26.0, *) { return true }
      return false
    }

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
  /// Which edge of the screen this backdrop hugs: "top" (islands) or "bottom" (composer).
  var side = "top" {
    didSet {
      if side != oldValue {
        needsInteractionUpdate = true
        needsLayoutRefresh = true
        setNeedsLayout()
      }
    }
  }

  /// Extra points the progressive blur pocket reaches past this view's inner edge into the thread.
  var tail: CGFloat = 0 {
    didSet {
      if tail != oldValue {
        needsLayoutRefresh = true
        setNeedsLayout()
      }
    }
  }

  /// Standard iOS bar-item height so UIScrollEdgeElementContainerInteraction shapes the full pocket
  /// depth from the outer edge to the anchor's inner edge (taller views are treated as backgrounds).
  private static let anchorHeight: CGFloat = 44
  private static let hostExtraHeight: CGFloat = 160
  private static let minHostHeight: CGFloat = 320

  private let pocketHost: UIScrollView = {
    let scroll = UIScrollView()
    scroll.backgroundColor = .clear
    scroll.isOpaque = false
    scroll.isUserInteractionEnabled = false
    scroll.scrollsToTop = false
    scroll.showsVerticalScrollIndicator = false
    scroll.showsHorizontalScrollIndicator = false
    scroll.contentInsetAdjustmentBehavior = .never
    scroll.automaticallyAdjustsScrollIndicatorInsets = false
    scroll.isAccessibilityElement = false
    scroll.accessibilityElementsHidden = true
    return scroll
  }()

  private let anchorContainer: UIView = {
    let view = UIView()
    view.backgroundColor = .clear
    view.isUserInteractionEnabled = false
    view.isAccessibilityElement = false
    view.accessibilityElementsHidden = true
    return view
  }()

  private let anchorElement: UIImageView = {
    let image = UIGraphicsImageRenderer(size: CGSize(width: 1, height: 1)).image { _ in }
    let view = UIImageView(image: image)
    view.isUserInteractionEnabled = false
    view.isAccessibilityElement = false
    return view
  }()

  private var interaction: NSObject?
  private var lastLayoutSize: CGSize = .zero
  private var needsInteractionUpdate = true
  private var needsLayoutRefresh = true
  private var nudgePhase = false

  required init(appContext: AppContext? = nil) {
    super.init(appContext: appContext)
    clipsToBounds = false
    isUserInteractionEnabled = false
    isAccessibilityElement = false
    accessibilityElementsHidden = true
    addSubview(pocketHost)
    anchorContainer.addSubview(anchorElement)
    addSubview(anchorContainer)
    NotificationCenter.default.addObserver(
      self,
      selector: #selector(handleWillEnterForeground),
      name: UIApplication.willEnterForegroundNotification,
      object: nil
    )
  }

  deinit {
    NotificationCenter.default.removeObserver(self)
  }

  override func didMoveToWindow() {
    super.didMoveToWindow()
    if window != nil {
      needsInteractionUpdate = true
      needsLayoutRefresh = true
      setNeedsLayout()
    } else if #available(iOS 26.0, *), let old = interaction as? UIScrollEdgeElementContainerInteraction {
      anchorContainer.removeInteraction(old)
      interaction = nil
    }
  }

  @objc private func handleWillEnterForeground() {
    if window != nil {
      needsLayoutRefresh = true
      setNeedsLayout()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    guard #available(iOS 26.0, *) else { return }

    let w = bounds.width
    let h = bounds.height
    guard w > 0, h > 0 else { return }

    let isBottom = side == "bottom"
    let effectiveHeight = h + tail
    let hostHeight = max(effectiveHeight + Self.hostExtraHeight, Self.minHostHeight)

    pocketHost.frame = isBottom
      ? CGRect(x: 0, y: h - hostHeight, width: w, height: hostHeight)
      : CGRect(x: 0, y: 0, width: w, height: hostHeight)
    pocketHost.contentSize = CGSize(width: w, height: hostHeight * 3)

    anchorContainer.frame = isBottom
      ? CGRect(x: 0, y: -tail, width: w, height: effectiveHeight)
      : CGRect(x: 0, y: 0, width: w, height: effectiveHeight)

    let anchorH = min(Self.anchorHeight, effectiveHeight)
    anchorElement.frame = isBottom
      ? CGRect(x: 0, y: 0, width: w, height: anchorH)
      : CGRect(x: 0, y: max(0, effectiveHeight - anchorH), width: w, height: anchorH)

    if needsInteractionUpdate || interaction == nil {
      needsInteractionUpdate = false
      configureEdgeEffect(isBottom: isBottom)
    }

    if bounds.size != lastLayoutSize || needsLayoutRefresh {
      lastLayoutSize = bounds.size
      needsLayoutRefresh = false
      // Nudge our private transparent scroll view so UIKit immediately recalculates the pocket
      // bounds after rotation, iPhone Duo fold/unfold, or composer height changes.
      nudgePhase.toggle()
      pocketHost.contentOffset = CGPoint(x: 0, y: hostHeight + (nudgePhase ? 1 : 0))
      pocketHost.setNeedsLayout()
      pocketHost.layoutIfNeeded()
    }
  }

  @available(iOS 26.0, *)
  private func configureEdgeEffect(isBottom: Bool) {
    if let old = interaction as? UIScrollEdgeElementContainerInteraction {
      anchorContainer.removeInteraction(old)
      interaction = nil
    }
    pocketHost.topEdgeEffect.style = .soft
    pocketHost.bottomEdgeEffect.style = .soft
    pocketHost.topEdgeEffect.isHidden = isBottom
    pocketHost.bottomEdgeEffect.isHidden = !isBottom
    pocketHost.leftEdgeEffect.isHidden = true
    pocketHost.rightEdgeEffect.isHidden = true

    let added = UIScrollEdgeElementContainerInteraction()
    added.scrollView = pocketHost
    added.edge = isBottom ? .bottom : .top
    anchorContainer.addInteraction(added)
    interaction = added
  }
}
