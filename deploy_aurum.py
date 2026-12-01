#!/usr/bin/env python3
"""Deploy AURUM: D1 aurum-db, Worker aurum-api (+ 1-min cron), Pages aurum-bot.

Uses the registered `custom.cloudflare-wrangler` credential (account
f429a97520a9a603e6b8210c48f83a73), same pattern as cf_worker_deploy.py.
No secrets anywhere — v1 is paper-only, public APIs only.

Usage: python3 deploy_aurum.py [--only-worker|--only-pages]
Prints D1 id, Worker URL, Pages URL. Safe to re-run (idempotent creates).
"""
import hashlib, json, os, subprocess, sys, urllib.request, uuid

sys.path.insert(0, "/opt/muse/skills/custom-connector-setup/bin")
from dynamic_credentials import add_surrogate_to_request, read_json_response

CREDENTIAL = "custom.cloudflare-wrangler"
ALLOWED = ["api.cloudflare.com"]
API = "https://api.cloudflare.com/client/v4"
ACCT = "f429a97520a9a603e6b8210c48f83a73"
ROOT = os.path.expanduser("~/workspace/aurum-bot")
WORKER_NAME = "aurum-api"
PAGES_NAME = "aurum-bot"
D1_NAME = "aurum-db"
WORKER_URL = "https://aurum-api.ozoemenapaschal09.workers.dev"
PAGES_URL = "https://aurum-bot.pages.dev"


class NoRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *a):
        raise RuntimeError("redirect refused")


def call(path, method="GET", data=None, raw=None, ctype="application/json"):
    body = raw if raw is not None else (json.dumps(data).encode() if data is not None else None)
    req = urllib.request.Request(API + path, data=body, method=method)
    req.add_header("Content-Type", ctype)
    add_surrogate_to_request(req, CREDENTIAL, allowed_hosts=ALLOWED)
    opener = urllib.request.build_opener(urllib.request.ProxyHandler(), NoRedirect())
    try:
        with opener.open(req, timeout=180) as resp:
            return resp.status, read_json_response(resp)
    except urllib.error.HTTPError as e:
        try:
            d = read_json_response(e)
        except Exception:
            d = {"error": e.read().decode(errors="replace")[:800]}
        return e.code, d


# ---------------------------------------------------------------- D1
def find_d1():
    s, d = call(f"/accounts/{ACCT}/d1/database")
    if s == 200:
        for db in d.get("result", []):
            if db.get("name") == D1_NAME:
                return db["uuid"]
    return None


def create_d1():
    did = find_d1()
    if did:
        print("D1 exists:", did)
        return did
    s, d = call(f"/accounts/{ACCT}/d1/database", "POST", {"name": D1_NAME})
    if s in (200, 201) and d.get("result", {}).get("uuid"):
        print("D1 created:", d["result"]["uuid"])
        return d["result"]["uuid"]
    raise SystemExit(f"D1 create failed {s}: {json.dumps(d)[:600]}")


def patch_wrangler(d1_id):
    p = os.path.join(ROOT, "wrangler.toml")
    s = open(p).read()
    if "REPLACE_WITH_D1_ID" in s:
        s = s.replace("REPLACE_WITH_D1_ID", d1_id)
        open(p, "w").write(s)
        print("wrangler.toml: D1 id pasted")
    with open(os.path.join(ROOT, "worker/d1-id.txt"), "w") as f:
        f.write(d1_id)


# ---------------------------------------------------------------- Worker
def bundle_worker():
    out = os.path.join(ROOT, "worker/dist/index.mjs")
    os.makedirs(os.path.dirname(out), exist_ok=True)
    esbuild = os.path.join(ROOT, "node_modules/.bin/esbuild")
    r = subprocess.run([esbuild, "worker/src/index.ts", "--bundle", "--format=esm",
                        "--outfile=" + out], cwd=ROOT, capture_output=True, text=True)
    if r.returncode != 0:
        raise SystemExit("esbuild failed:\n" + r.stderr[-2000:])
    print("worker bundled:", out, os.path.getsize(out), "bytes")
    return out


def upload_worker(d1_id):
    script = open(os.path.join(ROOT, "worker/dist/index.mjs"), "rb").read()
    metadata = {
        "main_module": "index.mjs",
        "compatibility_date": "2026-11-01",
        "bindings": [
            {"type": "d1", "name": "AURUM_DB", "id": d1_id},
            {"type": "plain_text", "name": "MODE", "text": "paper"},
        ],
    }
    boundary = "----aurum" + uuid.uuid4().hex
    parts = []
    parts.append(b"--" + boundary.encode() + b'\r\nContent-Disposition: form-data; name="metadata"\r\nContent-Type: application/json\r\n\r\n' + json.dumps(metadata).encode() + b"\r\n")
    parts.append(b"--" + boundary.encode() + b'\r\nContent-Disposition: form-data; name="script"; filename="index.mjs"\r\nContent-Type: application/javascript+module\r\n\r\n' + script + b"\r\n")
    parts.append(b"--" + boundary.encode() + b"--\r\n")
    s, d = call(f"/accounts/{ACCT}/workers/scripts/{WORKER_NAME}", "PUT",
                raw=b"".join(parts), ctype=f"multipart/form-data; boundary={boundary}")
    print("Worker upload:", s, json.dumps(d)[:600])
    if s not in (200, 201):
        raise SystemExit("Worker upload failed")
    # Enable the *.workers.dev route (off by default for API uploads;
    # PATCH is rejected for this token — POST is the working verb).
    s3, d3 = call(f"/accounts/{ACCT}/workers/scripts/{WORKER_NAME}/subdomain", "POST", data={"enabled": True})
    print("workers.dev route:", s3, json.dumps(d3)[:300])
    # The schedules endpoint takes a bare JSON array, not {"schedules": [...]}.
    s2, d2 = call(f"/accounts/{ACCT}/workers/scripts/{WORKER_NAME}/schedules", "PUT",
                  data=[{"cron": "* * * * *"}])
    print("Cron schedule:", s2, json.dumps(d2)[:400])
    if s2 not in (200, 201):
        print("NOTE: cron schedule PUT failed — the Worker still exposes POST /api/tick and the frontend has a manual 'Check SL/TP now' button. Set the cron in the Cloudflare dashboard: Workers > aurum-api > Triggers > Cron: * * * * *")


# ---------------------------------------------------------------- Pages
def create_pages_project():
    s, d = call(f"/accounts/{ACCT}/pages/projects/{PAGES_NAME}")
    if s == 200:
        print("Pages project exists:", PAGES_NAME)
        return
    s, d = call("/accounts/" + ACCT + "/pages/projects", "POST",
                data={"name": PAGES_NAME, "production_branch": "main"})
    print("Pages project create:", s, json.dumps(d)[:500])
    if s not in (200, 201):
        raise SystemExit("Pages project create failed")


def deploy_pages():
    dist = os.path.join(ROOT, "dist")
    files = []
    for dirpath, _dirs, names in os.walk(dist):
        for name in names:
            full = os.path.join(dirpath, name)
            rel = "/" + os.path.relpath(full, dist).replace(os.sep, "/")
            data = open(full, "rb").read()
            files.append((rel, hashlib.sha256(data).hexdigest(), len(data), data))
    manifest = {rel: {"hash": h, "size": n} for rel, h, n, _ in files}
    print(f"Pages deploy: {len(files)} files, manifest ready")
    boundary = "----aurum" + uuid.uuid4().hex
    parts = []
    parts.append(b"--" + boundary.encode() + b'\r\nContent-Disposition: form-data; name="manifest"\r\nContent-Type: application/json\r\n\r\n' + json.dumps(manifest).encode() + b"\r\n")
    for rel, h, _n, data in files:
        parts.append(b"--" + boundary.encode() +
                     f'\r\nContent-Disposition: form-data; name="{h}"; filename="{rel}"\r\nContent-Type: application/octet-stream\r\n\r\n'.encode() + data + b"\r\n")
    parts.append(b"--" + boundary.encode() + b"--\r\n")
    s, d = call(f"/accounts/{ACCT}/pages/projects/{PAGES_NAME}/deployments", "POST",
                raw=b"".join(parts), ctype=f"multipart/form-data; boundary={boundary}")
    print("Pages deploy:", s, json.dumps(d)[:800])
    if s not in (200, 201):
        raise SystemExit("Pages deploy failed: " + json.dumps(d)[:800])
    res = d.get("result", {})
    print("Deployment id:", res.get("id"), "| url:", res.get("url") or PAGES_URL)


if __name__ == "__main__":
    only = sys.argv[1] if len(sys.argv) > 1 else ""
    if only != "--only-pages":
        d1_id = create_d1()
        patch_wrangler(d1_id)
        bundle_worker()
        upload_worker(d1_id)
        print("D1_ID=" + d1_id)
        print("WORKER_URL=" + WORKER_URL)
    if only != "--only-worker":
        create_pages_project()
        deploy_pages()
        print("PAGES_URL=" + PAGES_URL)
    print("DONE")
