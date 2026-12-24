# dmgbuild's settings for the disk image (macos.sh image): the app, and Applications to drag it onto. As today's app's
# (.github/release/dmg-settings.py), packed tighter.
app = defines["app"]  # noqa: F821 (dmgbuild's)

files = [app]
symlinks = {"Applications": "/Applications"}
icon = app + "/Contents/Resources/icon.icns"

# LZMA, read by macOS 10.15 on; the app needs 12.
format = "ULMO"
filesystem = "HFS+"

window_rect = ((200, 360), (560, 320))
default_view = "icon-view"
show_toolbar = False
show_pathbar = False
show_status_bar = False
show_sidebar = False
show_tab_view = False
show_icon_preview = False
include_icon_view_settings = True
icon_size = 128
text_size = 13
icon_locations = {
    "fleetd native.app": (150, 140),
    "Applications": (410, 140),
}
