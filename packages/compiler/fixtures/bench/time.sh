#!/bin/sh
# Stands in for GNU time, called as `time -q -f '%U %S %M' -o <file> <command> ..`: runs the command, and says it took more each time.
[ "$1 $2 $3 $4" = '-q -f %U %S %M -o' ] || exit 9
note=$5
shift 5
echo run >> "$note.runs"
n=$(wc -l < "$note.runs" | tr -d ' ')
case "$1" in */tsgo/tsc) echo "1.5 0.$((n + 10)) 204800" > "$note";; *) echo "0.5 0.$((n + 10)) 102400" > "$note";; esac
exec "$@"
