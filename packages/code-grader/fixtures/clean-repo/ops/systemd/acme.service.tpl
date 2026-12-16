[Unit]
Description=acme api

[Service]
ExecStart=/usr/bin/node /opt/acme/packages/app/bin/server.ts
StateDirectory=acme
WorkingDirectory=/var/lib/acme
Restart=on-failure
