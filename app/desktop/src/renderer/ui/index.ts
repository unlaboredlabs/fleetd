// The design system's public surface. Screens import from "../ui" (or "@/ui"), never from the files inside.
export { UiProvider } from "./UiProvider";
export { applyTheme, resolveTheme, isThemeMode, storedMode, useTheme, THEME_MODES, type ThemeMode, type ResolvedTheme } from "./theme";
export { applySeeThrough, canSeeThrough, storedSeeThrough, useSeeThrough } from "./seeThrough";
export { cx } from "./lib/cx";
export { underModal } from "./lib/under";
export { followScrolling } from "./lib/scrolling";
export { followTabTitle, tabCount, tabPlace } from "./lib/tabTitle";
export { copyText } from "./lib/clipboard";
export { arrived, forgetList, noteKeys, useArrivals, useArrived } from "./lib/arrival";
export { LEAVE_MS, useLeavers, type Shown } from "./lib/leaving";
export { useReorder, type Reorder } from "./lib/reorder";
export { awake, BEAT_MS, BEATS, typing, useBeat, useBeatRef } from "./lib/beat";
export { addLaterFonts } from "./laterFonts";
export { onPhone, onTouch } from "./lib/touch";
export { usePhone } from "./lib/usePhone";
export { afterFirstPaint, afterShown, Arriving, markShown, preloadable, preloadOnReach, preloadWhenIdle, retryChunk, useShownYet, type Preloadable } from "./lib/idle";

export { Text, textClass, type TextProps, type TextSize, type TextTone, type TextStyleProps } from "./text/Text";
export { Truncate, type TruncateProps } from "./text/Truncate";
export { isCut, observeSize } from "./text/observeSize";
export { IdChip, type IdChipProps } from "./text/IdChip";
export { RefMark, RefsContext, RefText, type RenderRef } from "./text/Refs";
export { humanizeKey } from "./text/humanize";

export { Button, Kbd, type ButtonProps, type ButtonVariant, type ButtonSize } from "./primitives/Button";
export { Field, Input, SecretInput, Textarea, type InputProps, type TextareaProps } from "./primitives/Field";
export { Checkbox, Switch, Toggle, RadioGroup, Radio, type CheckboxProps } from "./primitives/Choice";
export { Select, type SelectProps, type SelectOption } from "./primitives/Select";
export { Segmented, type SegmentOption } from "./primitives/Segmented";
export { Menu, MenuTrigger, MenuContent, MenuItem, MenuRadioGroup, MenuRadioItem, MenuCheckboxItem, MenuLabel, MenuSub, MenuSeparator } from "./primitives/Menu";
export {
  ContextMenu,
  ContextMenuItem,
  ContextMenuCopy,
  ContextMenuRadioGroup,
  ContextMenuRadioItem,
  ContextMenuSub,
  ContextMenuSeparator,
  type ContextMenuProps,
} from "./primitives/ContextMenu";
export { Dialog, Sheet, type DialogProps } from "./primitives/Dialog";
export { Tooltip, type TooltipProps } from "./primitives/Tooltip";
export { Popover, PopoverTrigger, PopoverContent } from "./primitives/Popover";
export { Tabs, TabList, Tab, TabPanel } from "./primitives/Tabs";
export { toast, type ToastInput, type ToastTone } from "./primitives/Toast";
export { StateGlyph, type GlyphState } from "./primitives/StateGlyph";
export { Dot, StatusChip, RoleTag, roleTint, type StatusTone } from "./primitives/Chips";
export { Avatar, type AvatarProps } from "./primitives/Avatar";
export { Bot } from "./primitives/Bot";
export { ROLE_WORD, type AgentRole } from "./primitives/roles";
export { profileWord } from "./primitives/profiles";

export { Code, renderTokens, type CodeProps } from "./markdown/Code";
export { InlineCode } from "./markdown/InlineCode";
export { resolveLang, langForPath, highlight, type CodeLang, type Tokens } from "./markdown/highlighter";
export { Markdown, preloadMarkdown, type MarkdownMention, type MarkdownProps } from "./markdown/Markdown";
export { isListScrolling, onScrollIdle } from "./list/scrollState";
export { holdScroll, VirtualList, type VirtualListProps } from "./list/VirtualList";
export {
  AppFrame,
  TopBar,
  FrameTitle,
  EmptyState,
} from "./layout/Layout";
