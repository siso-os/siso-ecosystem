#!/bin/sh
# Stands in for a type checker, under the name of the folder it lies in. The files it is run beside say what it answers:
#   // tsgo, next: a.ts(1,1): error TS1: x      these say this line, and end with 2
#   // tsgo ends: 101                           this one ends so
#   // tsgo counts                              this one never says the same twice
me=${0%/*}
me=${me##*/}
case " $* " in *' --fast '*) me="$me-fast";; esac

case "$*" in
  *--listFilesOnly*) echo /elsewhere/lib.d.ts; echo "$PWD/node_modules/x/index.d.ts"; for f in *.ts; do echo "$PWD/$f"; done; exit 0;;
  *planted.ts*) echo "planted.ts(2,68): error TS2322: Type 'string' is not assignable to type 'number'."; exit 2;;
  *--foobar*) echo "error TS5023: Unknown compiler option '--fooBar'."; exit 1;;
  *--gone*) echo "error TS5108: Option 'gone=1' has been removed."; exit 1;;
  *--noEmit\ --pretty\ false\ *) ;;
  *) echo "asked in another way: $*"; exit 3;;
esac

# Read by the shell alone: it is run some hundreds of times in one test.
says='' ends='' planted='' overlooked=''
nl='
'
for file in ./*.ts*; do
  [ -f "$file" ] || continue
  while IFS= read -r line || [ -n "$line" ]; do
    case $line in
      "// $me counts") echo again >> counted; says="a.ts(1,1): error TS7: $(wc -l < counted | tr -d ' ')";;
      "// $me ends: "*) ends=${line##*: };;
      '// '*': '*)
        names=${line#// }
        case ", ${names%%: *}, " in *", $me, "*) says="$says${says:+$nl}${names#*: }";; esac;;
    esac
    case $line in *planted*) planted=1;; esac
    case $line in *plantedAndForgotten*|*'(value) =>'*) overlooked=1;; *'].size;'*) overlooked=2;; esac
  done < "$file"
done
# In the repo a mistake is planted. One checker overlooks two kinds of them and words a third its own way, and another words all of them its own way.
if [ -n "$planted" ]; then
  says='a.ts(1,1): error TS9: planted'
  case $me$overlooked in
    tsc-rs1) says='';;
    tsc-rs2|tsrs|tsrs[12]) says="$says, or so";;
  esac
fi
if [ -n "$says" ]; then echo "$says"; exit "${ends:-2}"; fi
exit "${ends:-0}"
