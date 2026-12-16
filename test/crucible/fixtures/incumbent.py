# Incumbent ("legacy") ACME cafe API. A different binary (python3) from the rewrite (node), reading the SAME real
# Postgres 16 as the restricted app_user through the real psql client. Stdlib only. Prints "LISTENING <port>".
import json
import os
import subprocess
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer

PSQL = os.environ["CRUCIBLE_PSQL"]
TENANT = os.environ["CRUCIBLE_TENANT"]

QUERIES = {
    "/v1/customers": (
        "SELECT coalesce(json_agg(json_build_object('id', id, 'display_name', display_name, 'loyalty_minor', loyalty_minor)"
        " ORDER BY display_name), '[]'::json) FROM cafe.customers__owner"
    ),
    "/v1/orders": (
        "SELECT coalesce(json_agg(json_build_object('id', id, 'customer_id', customer_id, 'status', status,"
        " 'total_minor', total_minor, 'currency', currency) ORDER BY items_summary), '[]'::json) FROM cafe.orders__owner"
    ),
    "/v1/orders/summary": (
        "SELECT json_build_object('orders', count(*), 'revenue_minor', coalesce(sum(total_minor), 0)) FROM cafe.orders__owner"
    ),
    "/jobs/daily-close": (
        "SELECT json_build_object('job', 'daily-close', 'closed', count(*), 'revenue_minor', coalesce(sum(total_minor), 0))"
        " FROM cafe.orders__owner WHERE status <> 'cancelled'"
    ),
    "/screens/orders-board": (
        "SELECT json_build_object('screen', 'orders-board', 'columns', json_build_array('status', 'total_minor', 'currency'),"
        " 'rows', count(*)) FROM cafe.orders__owner"
    ),
}


def run_sql(sql: str) -> str:
    script = f"SET ROLE edg_cafe_ops_owner;\nSET edg.tenant_id = '{TENANT}';\n{sql};\n"
    out = subprocess.run([PSQL, "-X", "-q", "-t", "-A", "-v", "ON_ERROR_STOP=1"], input=script, capture_output=True, text=True, check=True)
    return out.stdout.strip()


class Handler(BaseHTTPRequestHandler):
    def log_message(self, format, *args):  # noqa: A002 - stdlib signature
        return

    def _send(self, status: int, body: str) -> None:
        data = body.encode("utf-8")
        self.send_response(status)
        self.send_header("content-type", "application/json")
        self.send_header("content-length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)

    def do_GET(self):  # noqa: N802 - stdlib name
        sql = QUERIES.get(self.path)
        if sql is None:
            self._send(404, json.dumps({"error": "not found"}))
            return
        self._send(200, run_sql(sql))


server = ThreadingHTTPServer(("127.0.0.1", 0), Handler)
print(f"LISTENING {server.server_address[1]}", flush=True)
server.serve_forever()
