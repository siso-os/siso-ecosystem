set -- again
node packages/testloop/bin/siso-tree-tests.ts --write | tail -4; echo "@@write exit ${PIPESTATUS[0]}"; echo "@@map $(gzip -c packages/testloop/tree-tests.json | base64 -w0)"
[ "$1" = again ] && { node packages/testloop/bin/siso-tree-tests.ts --all | grep -vE "^PASS"; echo "@@all exit ${PIPESTATUS[0]}"; }
