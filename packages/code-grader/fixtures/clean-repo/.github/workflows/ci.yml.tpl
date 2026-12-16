name: ci
on: [push, pull_request]
concurrency:
  group: ci-${{ github.event.pull_request.number || github.sha }}
  cancel-in-progress: false
jobs:
  test:
    runs-on: ubuntu-latest
    steps:
      - run: node tools/affected.ts --base origin/main
      - run: node tools/migration-collision.ts
      - run: npm test
