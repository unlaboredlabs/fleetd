#!/bin/sh
# A stand-in for any of the coding tools, up to its first answer (src/node/runner/tool_start.ts): it notes how it was
# started in `$0.log`, stops with the tool's words on a flag or a variable listed in `$0.refuses` (a newer version of it
# refuses others), and answers the first line it reads as Claude Code, Codex or an ACP agent would. With `$0.then` it
# hands a session's own start to that program.
echo "$*" >> "$0.log"
if [ -f "$0.refuses" ]; then
  while read -r word; do
    for arg in "$@"; do [ "${arg%%=*}" = "$word" ] && { echo "error: unknown option '$arg'" >&2; exit 1; }; done
    eval "[ -n \"\${$word+x}\" ]" 2>/dev/null && { eval "echo \"fatal: $word is invalid: \$$word\"" >&2; exit 1; }
  done < "$0.refuses"
fi
if [ -f "$0.then" ] && [ -f "$HOME/.config/opencode/opencode.json" ]; then exec sh "$0.then" "$@"; fi
read -r line
case "$line" in
  *control_request*) echo '{"type":"control_response","response":{"subtype":"success","request_id":"1","response":{}}}' ;;
  *) echo "starting"; echo '{"jsonrpc":"2.0","id":1,"result":{}}' ;;
esac
sleep 5
