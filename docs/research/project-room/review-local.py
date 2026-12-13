"""Review one local PR-ABC-001 execution request using the operator's Djimitflo login."""
import argparse
from getpass import getpass
import http.client
import json
import re
from urllib.parse import urlsplit


def main():
    parser = argparse.ArgumentParser(description=__doc__, allow_abbrev=False)
    parser.add_argument("url")
    parser.add_argument("--apply", action="store_true", help="prompt for an explicit decision")
    args = parser.parse_args()
    url = urlsplit(args.url)
    if (url.scheme != "http" or url.hostname != "127.0.0.1" or not url.port
            or url.username or url.password or url.query or url.fragment
            or not re.fullmatch(r"/api/approvals/[a-zA-Z0-9_-]+", url.path)):
        parser.error("Use the loopback approval URL printed by the experiment")

    def request(method, path, body=None, token=None):
        conn = http.client.HTTPConnection("127.0.0.1", url.port, timeout=30)
        headers = {"Content-Type": "application/json"}
        if token:
            headers["Authorization"] = "Bearer " + token
        try:
            conn.request(method, path, json.dumps(body) if body is not None else None, headers)
            reply = conn.getresponse()
            if reply.status != 200:
                raise SystemExit(f"{method} {path} returned HTTP {reply.status}")
            return json.load(reply)
        finally:
            conn.close()

    login = request("POST", "/api/auth/login", {"email": input("Local email: "), "password": getpass()})
    token = login["token"]
    approval = request("GET", url.path, token=token)
    for field in ("id", "task_id", "risk_level", "request_message", "request_data", "expires_at", "status"):
        print(field, json.dumps(approval.get(field), ensure_ascii=True))
    if args.apply and approval["status"] == "pending":
        action = input("Type approve or deny, or press Enter to leave pending: ").strip()
        if action in ("approve", "deny"):
            result = request("POST", url.path + "/" + action, {"reason": "Local development experiment review"}, token)
            print("Recorded", result["status"])


if __name__ == "__main__":
    main()
