#!/bin/sh
# slot.sh: run a command while holding one of SLOT_MAX machine-wide slots.
#
# The loop runs many agents at once, but an agent only needs real memory while it runs the
# project's install and check commands. Those go through this wrapper, so every session on the
# machine (any project, any wave) shares the same small number of heavy processes while the
# agents themselves, which mostly wait on the model API, are not limited.
#
#   SLOT_MAX=2 slot.sh npm run check
#
# SLOT_MAX   slots (default 2, right for an 8 GB machine)
# SLOT_DIR   lock directory (default $TMPDIR/agent-loop-slots)
# SLOT_POLL  seconds between attempts (default 5)
#
# A slot is a directory made with mkdir, which is atomic. A slot whose holder is gone (the pid
# inside it no longer exists) is reclaimed. The command's exit code is passed through.
#
# Between reading a pid and finding it dead, its holder can end and another waiter can take the slot.
# So a waiter reclaims a slot only while it holds a guard (the directory <slot>.reclaim), and reads
# the pid again first: a dead holder cannot release its slot, so if its pid is still there, the slot
# is stale. A waiter that is stopped removes its guard. One that was killed outright leaves it; the
# next waiter that needs that slot removes a guard older than 10 minutes. That step is not atomic:
# two waiters that do it in the same moment can still end with one command too many, and so can a
# waiter that stalls for longer than that while it holds a guard. A guard that is never removed would
# be worse, because the slot would be lost.
set -u
max=${SLOT_MAX:-2}
dir=${SLOT_DIR:-${TMPDIR:-/tmp}/agent-loop-slots}
poll=${SLOT_POLL:-5}
mkdir -p "$dir"
held=""
guard=""
unguard() { if [ -n "$guard" ]; then rmdir "$guard" 2>/dev/null; guard=""; fi; }
release() { unguard; if [ -n "$held" ]; then rm -rf "$held"; held=""; fi; }
reclaim() {
  find "$1.reclaim" -prune -mmin +10 -exec rmdir {} \; 2>/dev/null
  mkdir "$1.reclaim" 2>/dev/null || return 0
  guard="$1.reclaim"
  if [ "$(cat "$1/pid" 2>/dev/null)" = "$2" ]; then rm -rf "$1"; fi
  unguard
}
trap 'release; exit 143' TERM
trap 'release; exit 130' INT
trap release EXIT
while [ -z "$held" ]; do
  i=0
  while [ "$i" -lt "$max" ]; do
    s="$dir/$i"
    if mkdir "$s" 2>/dev/null; then
      echo $$ > "$s/pid"
      held=$s
      break
    fi
    pid=$(cat "$s/pid" 2>/dev/null || true)
    if [ -n "$pid" ] && ! kill -0 "$pid" 2>/dev/null; then reclaim "$s" "$pid"; fi
    i=$((i + 1))
  done
  [ -n "$held" ] || sleep "$poll"
done
"$@"
rc=$?
release
exit $rc
