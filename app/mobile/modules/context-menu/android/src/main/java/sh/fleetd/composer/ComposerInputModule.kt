package sh.fleetd.composer

import android.content.Context
import android.view.KeyEvent
import expo.modules.kotlin.AppContext
import expo.modules.kotlin.modules.Module
import expo.modules.kotlin.modules.ModuleDefinition
import expo.modules.kotlin.viewevent.EventDispatcher
import expo.modules.kotlin.views.ExpoView

class ComposerInputModule : Module() {
  override fun definition() = ModuleDefinition {
    Name("FleetdComposerInput")
    View(ComposerInputView::class) {
      Events("onPickerKey")
      Prop("picking") { view: ComposerInputView, picking: Boolean -> view.picking = picking }
    }
  }
}

class ComposerInputView(context: Context, appContext: AppContext) : ExpoView(context, appContext) {
  private val onPickerKey by EventDispatcher()
  var picking = false

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (event.action == KeyEvent.ACTION_DOWN && !event.isCtrlPressed && !event.isMetaPressed) {
      if (event.unicodeChar == '/'.code) onPickerKey(mapOf("key" to "/"))
      if (picking && event.hasNoModifiers()) {
        val key = when (event.keyCode) {
          KeyEvent.KEYCODE_DPAD_UP -> "ArrowUp"
          KeyEvent.KEYCODE_DPAD_DOWN -> "ArrowDown"
          KeyEvent.KEYCODE_TAB -> "Tab"
          KeyEvent.KEYCODE_ENTER, KeyEvent.KEYCODE_NUMPAD_ENTER -> "Enter"
          KeyEvent.KEYCODE_ESCAPE -> "Escape"
          else -> null
        }
        if (key != null) {
          onPickerKey(mapOf("key" to key))
          return true
        }
      }
    }
    return super.dispatchKeyEvent(event)
  }
}
