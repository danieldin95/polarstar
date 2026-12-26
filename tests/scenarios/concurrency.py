"""Exercise the real manager middleware and JSON store on a disposable loopback listener."""

import base64
import concurrent.futures
import json
import os
from pathlib import Path
import secrets
import socket
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request


def require(condition, message):
    if not condition:
        raise AssertionError(message)


def scenario(binary, work):
    password = secrets.token_hex(24)
    accounts = {name: {"type": role, "password": password}
                for name, role in (("admin", "admin"), ("bob", "guest"))}
    (work / "auth.json").write_text(json.dumps(accounts))
    (work / "permission.json").write_bytes(Path("dist/resource/permission.json.example").read_bytes())
    auth = base64.b64encode(f"admin:{password}".encode()).decode()
    with socket.socket() as sock:
        sock.bind(("127.0.0.1", 0))
        host = f"127.0.0.1:{sock.getsockname()[1]}"
    url = f"http://{host}/api/v1/cluster/envs"
    opener = urllib.request.build_opener(urllib.request.ProxyHandler({}))

    def call(method, path="", body=None, version=None):
        headers = {"Content-Type": "application/json", "Authorization": f"Basic {auth}"}
        if version:
            headers["If-Match"] = f'"{version}"'
        data = None if body is None else json.dumps(body).encode()
        req = urllib.request.Request(url + path, data, headers, method=method)
        try:
            reply = opener.open(req, timeout=20)
        except urllib.error.HTTPError as exc:
            reply = exc
        with reply:
            return reply.status, json.loads(reply.read() or b"{}")

    def expect(status, *args):
        code, data = call(*args)
        require(code == status, f"{args[:2]} expected {status}, got {code}: {data}")
        return data

    def race(requests, success):
        barrier = threading.Barrier(len(requests), timeout=15)

        def submit(args):
            barrier.wait()
            return call(*args)

        with concurrent.futures.ThreadPoolExecutor(max_workers=len(requests)) as pool:
            responses = list(pool.map(submit, requests))
        codes = sorted(status for status, _ in responses)
        require(codes == [success] + [409] * (len(requests) - 1), responses)
        return next(i for i, (code, _) in enumerate(responses) if code == success)

    args = [binary, f"-listen={host}", f"-conf={work}", "-crt:dir=", "-janitor=0",
            f"-static:dir={Path('pkg/http/static').resolve()}"]
    env = {k: v for k, v in os.environ.items() if not k.startswith("LIGHTSTAR_")}
    proc = subprocess.Popen(args, cwd=work, env=env, stdout=subprocess.DEVNULL)
    try:
        for _ in range(150):
            require(proc.poll() is None, "manager exited during startup")
            try:
                with opener.open(f"http://{host}/api/health", timeout=2) as response:
                    if response.status == 200:
                        break
            except OSError:
                time.sleep(0.1)
        else:
            raise TimeoutError("manager did not become healthy")
        create = ("POST", "", {"name": "lab", "parameters": {"ttl": "1h"}})
        race([create] * 4, 201)
        first = expect(200, "GET", "/lab")
        print("PASS parallel create admits one writer")
        edits = [("PUT", "/lab", {"parameters": {"ttl": f"{n}h"}}, first["version"])
                 for n in range(2, 6)]
        winner = race(edits, 200)
        updated = expect(200, "GET", "/lab")
        require(updated["parameters"] == edits[winner][2]["parameters"], updated)
        require(updated["revision"] == 2 and updated["version"] != first["version"], updated)
        print("PASS concurrent edits with the same version preserve the winning parameters")
        policies = [{"public": True}, {"public": False, "sharedTo": "bob"}]
        winner = race([("PUT", "/lab/visibility", dict(policy, version=updated["version"]))
                       for policy in policies], 200)
        current = expect(200, "GET", "/lab")
        require(current["revision"] == 2 and current["version"] != updated["version"], current)
        require(current["public"] == policies[winner]["public"] and
                current.get("sharedTo") == policies[winner].get("sharedTo"), current)
        print("PASS visibility policy is atomic and independent of the parameter revision")
        expect(200, "DELETE", "/lab", None, current["version"])
        expect(201, *create)
        expect(409, "DELETE", "/lab", None, current["version"])
        expect(409, "PUT", "/lab", {"parameters": {}}, current["version"])
        final = expect(200, "GET", "/lab")
        require(final["id"] != first["id"] and final["revision"] == 1, final)
        persisted = json.loads((work / "cluster" / "environment-definitions.json").read_text())
        require(len(persisted) == 1 and persisted[0]["version"] == final["version"], persisted)
        print("PASS stale update and delete cannot affect a replacement with the same name")
    finally:
        proc.terminate()
        try:
            proc.wait(timeout=5)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()


if __name__ == "__main__":
    if "--describe" in sys.argv[1:]:
        print("""【concurrency.py】管理面并发写入
预置条件  Python 3，从仓库根目录运行，提供可执行的 PolarStar，允许绑定回环端口。
输入参数  第一个参数为 PolarStar 路径，第二个为轮数（正整数）。
测试步骤与状态检查
  1. 在临时目录启动服务，等待 /api/health 返回 200。四路同时创建 lab，只有一次 201，其余 409。
  2. 四路用同一版本修改 TTL，再用新版本并发设置公开或共享给 bob。每轮仅一次 200，其余 409，修改可见性后 revision 仍为 2。
  3. 删除并同名重建，旧版本更新和删除应为 409，比较 API 和落盘版本，再停止服务。
预期结果  重建对象有新 ID，revision 为 1，只有当前版本留在磁盘。每轮打印四项 PASS。""")
        sys.exit(0)
    for _ in range(int(sys.argv[2])):
        with tempfile.TemporaryDirectory(prefix="polar-http-") as directory:
            scenario(Path(sys.argv[1]).resolve(), Path(directory))
