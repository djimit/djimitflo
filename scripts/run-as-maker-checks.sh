#!/usr/bin/env bash
# Runs as root inside the test container started by run-as-maker-test.sh.
set -uo pipefail
H=/usr/local/lib/djimitflo/run-as-maker
groupadd -g 1001 djimitflo && useradd -u 1001 -g djimitflo -m djimitflo
groupadd -g 1002 maker && useradd -u 1002 -g maker -M -d /nonexistent -s /usr/sbin/nologin maker
useradd -u 1003 -M other
mkdir -p "$(dirname $H)" /data && chown djimitflo:djimitflo /data && chmod 775 /data
gcc -static -O2 -Wall -Wextra -Werror -o $H /src/run-as-maker.c || exit 1
chown root:djimitflo $H && chmod 4750 $H
install -o djimitflo -g djimitflo -m 600 /dev/null /data/djimitflo.sqlite

fail=0
ok() { echo "ok   $1"; }
bad() { echo "FAIL $1: $2"; fail=1; }
is() { [ "$2" = "$3" ] && ok "$1" || bad "$1" "got '$2', want '$3'"; }
as() { local u=$1; shift; SECRET=canary setpriv --reuid "$u" --regid "$u" --clear-groups "$@"; }

is "runs as the maker uid/gid, no extra groups" "$(as 1001 $H sh -c 'echo $(id -u):$(id -g):$(id -G)')" "1002:1002:1002"
is "umask 007" "$(as 1001 $H sh -c umask)" "0007"
is "the command cannot gain privileges (NoNewPrivs)" "$(as 1001 $H sh -c 'grep NoNewPrivs /proc/self/status' | tr -d '[:space:]')" "NoNewPrivs:1"
is "works when the caller ignores SIGCHLD" "$(as 1001 sh -c "trap '' CHLD; $H sh -c 'exit 7'; echo \$?")" "7"
is "the DB is not readable or writable" "$(as 1001 $H sh -c '[ -r /data/djimitflo.sqlite ] || [ -w /data/djimitflo.sqlite ] && echo open || echo closed')" "closed"
is "the DB directory is not writable" "$(as 1001 $H sh -c '[ -w /data ] && echo open || echo closed')" "closed"
is "the server's environ is not readable" "$(as 1001 $H sh -c 'head -c 1 /proc/$PPID/environ >/dev/null 2>&1 && echo open || echo closed')" "closed"
is "root is not reachable again" "$(as 1001 $H sh -c 'setpriv --reuid 0 true 2>/dev/null && echo open || echo closed')" "closed"
is "inherited fds above stderr are closed" "$(as 1001 sh -c "exec 9</data/djimitflo.sqlite; $H sh -c '[ -e /proc/self/fd/9 ] && echo open || echo closed'")" "closed"
as 1001 $H sh -c 'exit 7'; is "exit status passes through" "$?" "7"
as 1001 $H sh -c 'kill -SEGV $$'; is "a signalled command exits 128+signal" "$?" "139"
as 1001 $H /no/such/command 2>/dev/null; is "a missing command exits 127" "$?" "127"
as 1001 $H 2>/dev/null; is "no command exits 125" "$?" "125"
# through sh: setpriv itself keeps root's capabilities until its exec, so a direct exec would skip the mode check
as 1003 sh -c "$H id" >/dev/null 2>&1; is "a uid outside the server's group cannot run it" "$?" "126"
as 1002 sh -c "$H id" >/dev/null 2>&1; is "the maker uid cannot re-enter" "$?" "126"
is "no-new-privileges fails closed" "$(as 1001 setpriv --no-new-privs $H id -u 2>/dev/null; echo $?)" "125"

# the parent: the caller's uid, CAP_KILL only
as 1001 $H sleep 30 & sleep 0.5
P=$(pgrep -u 1001 -f "$H sleep 30" | head -1)
is "the parent runs as the server uid" "$(awk '/^Uid:/{print $2 $3 $4}' /proc/$P/status)" "100110011001"
is "the parent keeps CAP_KILL only" "$(awk '/^CapEff:/{print $2}' /proc/$P/status)" "0000000000000020"
# TERM to the parent, sent by the server uid, reaches the command and its descendants
as 1001 kill -TERM "$P"; sleep 0.5
is "TERM is relayed to the command" "$(pgrep -u 1002 -c sleep)" "0"

as 1001 $H sh -c 'sleep 31 & sleep 32 & wait' & sleep 0.5
as 1001 kill -TERM "$(pgrep -u 1001 -f "$H sh -c" | head -1)"; sleep 0.5
is "TERM reaches the command's whole group" "$(pgrep -u 1002 -c sleep)" "0"

as 1001 $H sh -c 'sleep 33 & exit 0'; sleep 0.3
is "what the command leaves in its group is killed at exit" "$(pgrep -u 1002 -c sleep)" "0"

as 1001 $H sleep 34 & sleep 0.5
as 1001 kill -KILL "$(pgrep -u 1001 -f "$H sleep 34" | head -1)"; sleep 0.5
is "KILL of the parent kills the command" "$(pgrep -u 1002 -c sleep)" "0"

as 1001 $H sleep 35 & sleep 0.5
as 1001 kill -TERM "$(pgrep -u 1002 sleep | head -1)" 2>/dev/null && bad "the server uid cannot signal the maker directly (control)" "signalled" || ok "the server uid cannot signal the maker directly (control)"
pkill -u 1002 sleep
wait 2>/dev/null
[ "$fail" = 0 ] && echo "PASS" || echo "FAILED"
exit "$fail"
