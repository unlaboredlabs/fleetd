# Third-party notices

Code adapted from other projects into app/desktop, with its license. The npm packages the app bundles are listed with
their licenses in `app-window.md` and `app-main.md` beside this file in the app's `licenses` folder (made at build
time), with Electron's, Chromium's and the Geist font's own.

## T3 Code (pingdotgg/t3code), MIT

Used in `src/renderer/screens/chat/`: the chat list's follow-at-end rule
(`apps/web/src/components/chat/MessagesTimeline.logic.ts` → `ChatList.tsx`) and the large-paste rule
(`attachments.ts`). Used in `src/renderer/screens/sessions/scene.ts`: the approach of its device viewer
(`packages/client-runtime/src/device/`): a Duo's halves turning `(180 - angle) / 2` each about the hinge, the live
picture as the displays' texture, presses mapped through the display's texture coordinates, and drawing only when
something changed. No code or models are copied. T3 Code's `.glb` device models are converted from Apple's AR files,
which carry no license to redistribute (its `models/sources.json`), so fleetd's devices are built in code from the
simulator's own display sizes instead.

```
MIT License

Copyright (c) 2026 T3 Tools Inc.

Permission is hereby granted, free of charge, to any person obtaining a copy
of this software and associated documentation files (the "Software"), to deal
in the Software without restriction, including without limitation the rights
to use, copy, modify, merge, publish, distribute, sublicense, and/or sell
copies of the Software, and to permit persons to whom the Software is
furnished to do so, subject to the following conditions:

The above copyright notice and this permission notice shall be included in all
copies or substantial portions of the Software.

THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR
IMPLIED, INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY,
FITNESS FOR A PARTICULAR PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE
AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM, DAMAGES OR OTHER
LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE
SOFTWARE.
```

## Fonts, SIL Open Font License 1.1

Geist and Geist Mono (Copyright 2023 Vercel, in collaboration with basement.studio) are bundled in `src/renderer/ui/fonts/`, with their
licence text beside them (OFL-Geist.txt).

## Google product marks

The Gmail, Google Calendar and Google Drive marks (`src/shared/googleMarks.ts`) stand unaltered beside what goes through
those products. Gmail, Google Calendar and Google Drive are trademarks of Google LLC. fleetd is not made or endorsed by
Google.
