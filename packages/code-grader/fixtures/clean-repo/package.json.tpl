{
  "name": "acme",
  "private": true,
  "type": "module",
  "workspaces": ["packages/*"],
  "scripts": {
    "start": "node packages/app/bin/server.ts",
    "test": "node --test --test-concurrency=4 \"packages/**/*.test.ts\" \"specs/**/*.test.ts\""
  }
}
