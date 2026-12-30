// An SF Symbol on iOS, and its Material Symbols match on Android and the web (expo-symbols draws both). Out of
// VoiceOver's and TalkBack's reach: a symbol reads as its own name ("Checkmark in a shield, Approvals"), and the row or
// button it sits in says what it does.
import { SymbolView, type AndroidSymbol, type SymbolViewProps } from "expo-symbols";
import type { ColorValue, StyleProp, ViewStyle } from "react-native";

const SYMBOLS = {
  chats: ["bubble.left.and.bubble.right", "forum"],
  chatsOn: ["bubble.left.and.bubble.right.fill", "forum"],
  chatsMenu: ["line.3.horizontal", "menu"],
  approvals: ["checkmark.shield", "verified_user"],
  settings: ["gearshape", "settings"],
  settingsOn: ["gearshape.fill", "settings"],
  send: ["arrow.up", "arrow_upward"],
  envelope: ["envelope", "mail"],
  chevron: ["chevron.right", "chevron_right"],
  chevronDown: ["chevron.down", "expand_more"],
  check: ["checkmark.circle.fill", "check_circle"],
  unchecked: ["circle", "radio_button_unchecked"],
  pr: ["arrow.triangle.pull", "merge"],
  external: ["arrow.up.right", "open_in_new"],
  money: ["creditcard", "payments"],
  irreversible: ["exclamationmark.triangle", "warning"],
  hidden: ["eye.slash", "visibility_off"],
  credential: ["key", "key"],
  error: ["exclamationmark.circle.fill", "error"],
  denied: ["xmark.circle.fill", "cancel"],
  offline: ["wifi.slash", "cloud_off"],
  sparkles: ["sparkles", "auto_awesome"],
  memory: ["brain", "psychology"],
  folder: ["folder", "folder"],
  table: ["tablecells", "table_chart"],
  block: ["rectangle.on.rectangle", "desktop_windows"],
  lock: ["lock.fill", "lock"],
  bell: ["bell.badge.fill", "notifications"],
  phone: ["iphone", "smartphone"],
  server: ["server.rack", "dns"],
  update: ["arrow.triangle.2.circlepath", "sync"],
  doneAll: ["checkmark.circle", "task_alt"],
  qr: ["qrcode", "qr_code"],
  link: ["link", "link"],
  paste: ["doc.on.clipboard", "content_paste"],
  scan: ["qrcode.viewfinder", "qr_code_scanner"],
  keyboard: ["keyboard", "keyboard"],
  close: ["xmark", "close"],
  tray: ["tray", "inbox"],
  perf: ["waveform.path.ecg", "monitor_heart"],
  camera: ["camera.fill", "photo_camera"],
  status: ["antenna.radiowaves.left.and.right", "sensors"],
  info: ["info", "info"],
  infoFill: ["info.circle.fill", "info"],
  reply: ["arrowshape.turn.up.left", "reply"],
  copy: ["doc.on.doc", "content_copy"],
  select: ["selection.pin.in.out", "select_all"],
  pin: ["pin", "push_pin"],
  pinned: ["pin.fill", "push_pin"],
  unpin: ["pin.slash", "keep_off"],
  mute: ["bell.slash", "notifications_off"],
  unmute: ["bell", "notifications"],
  read: ["checkmark.message", "mark_chat_read"],
  unread: ["message.badge", "mark_chat_unread"],
  // Filled, white on a swiped row's circles, as Messages draws them.
  readFill: ["checkmark.message.fill", "mark_chat_read"],
  unreadFill: ["message.badge.filled.fill", "mark_chat_unread"],
  unpinFill: ["pin.slash.fill", "keep_off"],
  muteFill: ["bell.slash.fill", "notifications_off"],
  unmuteFill: ["bell.fill", "notifications"],
  plus: ["plus", "add"],
  photos: ["photo.on.rectangle", "photo_library"],
  calendar: ["calendar", "calendar_month"],
  takePhoto: ["camera", "photo_camera"],
  file: ["doc", "description"],
  share: ["square.and.arrow.up", "ios_share"],
  down: ["chevron.down", "keyboard_arrow_down"],
  search: ["magnifyingglass", "search"],
  filter: ["line.3.horizontal.decrease", "filter_list"],
  filterOn: ["line.3.horizontal.decrease.circle.fill", "filter_list"],
  done: ["checkmark", "check"],
  sealed: ["checkmark.seal.fill", "verified"],
  bubble: ["bubble.left.fill", "chat_bubble"],
  pdf: ["doc.richtext.fill", "picture_as_pdf"],
  fileDoc: ["doc.text.fill", "description"],
  fileText: ["doc.plaintext.fill", "article"],
  fileSheet: ["tablecells.fill", "table_view"],
  fileSlides: ["rectangle.fill.on.rectangle.angled.fill", "slideshow"],
  fileZip: ["doc.zipper", "folder_zip"],
  fileImage: ["photo.fill", "image"],
  import: ["square.and.arrow.down", "download"],
  newBuild: ["arrow.down.circle.fill", "system_update"],
  browser: ["safari", "public"],
  device: ["iphone", "smartphone"],
  desktop: ["display", "desktop_windows"],
  // What a yes to an ask leads to, drawn as outlines on its sheet's edge.
  addPerson: ["person.badge.plus", "person_add"],
  sendOut: ["paperplane", "send"],
  tap: ["hand.tap", "touch_app"],
  prompt: ["apple.terminal", "terminal"],
  refused: ["exclamationmark.shield", "gpp_maybe"],
  hand: ["hand.raised.fill", "back_hand"],
  handBack: ["arrow.uturn.backward", "undo"],
  keyboardHide: ["keyboard.chevron.compact.down", "keyboard_hide"],
  pageBack: ["chevron.backward", "arrow_back"],
  pageForward: ["chevron.forward", "arrow_forward"],
  reload: ["arrow.clockwise", "refresh"],
  paperplane: ["paperplane.fill", "send"],
  archive: ["archivebox", "archive"],
  trash: ["trash", "delete"],
  trashFill: ["trash.fill", "delete"],
  edit: ["pencil", "edit"],
  eye: ["eye", "visibility"],
  moveUp: ["arrow.up", "arrow_upward"],
  moveDown: ["arrow.down", "arrow_downward"],
  noSection: ["folder.badge.minus", "folder_off"],
  // A phone screen's control strip (DeviceStrip).
  rotateLeft: ["rotate.left", "rotate_left"],
  rotateRight: ["rotate.right", "rotate_right"],
  fold: ["arrow.right.and.line.vertical.and.arrow.left", "unfold_less"],
  home: ["house", "home"],
  shake: ["iphone.radiowaves.left.and.right", "vibration"],
  location: ["location", "location_on"],
  screenshot: ["camera.viewfinder", "screenshot"],
  textSize: ["textformat.size", "format_size"],
  more: ["ellipsis", "more_horiz"],
  threeD: ["cube", "deployed_code"],
  flat: ["iphone", "smartphone"],
  darkMode: ["moon", "dark_mode"],
  lightMode: ["sun.max", "light_mode"],
  stop: ["stop.circle", "stop_circle"],
} as const satisfies Record<string, readonly [Extract<SymbolViewProps["name"], string>, AndroidSymbol]>;

export type IconName = keyof typeof SYMBOLS;

/** A picture screen readers pass over: what it stands for is said by what holds it. */
export const UNSPOKEN = { accessible: false, accessibilityElementsHidden: true, importantForAccessibility: "no-hide-descendants" } as const;

/** The SF Symbol's name, for what iOS draws itself (the tab bar). */
export const sfSymbol = (name: IconName): (typeof SYMBOLS)[IconName][0] => SYMBOLS[name][0];

export function Icon({
  name,
  size = 22,
  color,
  weight = "regular",
  style,
}: {
  name: IconName;
  size?: number;
  color: ColorValue;
  weight?: "regular" | "medium" | "semibold" | "bold";
  style?: StyleProp<ViewStyle>;
}) {
  const [ios, material] = SYMBOLS[name];
  return <SymbolView name={{ ios, android: material, web: material }} size={size} tintColor={color} weight={weight} style={style} {...UNSPOKEN} />;
}
