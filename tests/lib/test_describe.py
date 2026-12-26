"""Offline contract checks for scenario --describe output."""

import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import unittest


ROOT = Path(__file__).resolve().parents[1]
RUNNERS = {".sh": "bash", ".py": sys.executable, ".mjs": "node"}
SECRET = "do-not-print-this-value"


class DescribeTest(unittest.TestCase):
    def plan(self, script, *args, status=0):
        path = ROOT / script
        with tempfile.TemporaryDirectory() as work:
            env = {
                "PATH": os.environ["PATH"], "HOME": work, "TMPDIR": work + "/missing",
                "POLARSTAR_RESULTS": work + "/results.json",
                "LIGHTSTAR_TEST_CHROME": work + "/missing-chrome",
                "LIGHTSTAR_STARCTL": work + "/missing-starctl",
                "POLARSTAR_TIMEOUT": "invalid", "LIGHTSTAR_TIMEOUT": "invalid",
                "POLARSTAR_URL": "https://127.0.0.1:1",
                "LIGHTSTAR_URL": "https://127.0.0.1:1",
                "POLARSTAR_TOKEN": SECRET, "POLARSTAR_NODE_TOKEN": SECRET,
                "LIGHTSTAR_PASSWORD": SECRET, "LIGHTSTAR_TOKEN": SECRET,
            }
            result = subprocess.run(
                [RUNNERS[path.suffix], str(path), *(args or ("--describe",))],
                cwd=work, env=env, capture_output=True, encoding="utf-8", timeout=10,
            )
            self.assertEqual(list(Path(work).iterdir()), [])
        self.assertNotIn(SECRET, result.stdout + result.stderr)
        self.assertEqual(result.returncode, status, result.stderr)
        if not status:
            self.assertEqual(result.stderr, "")
            for label in ("预置条件", "输入参数", "测试步骤", "状态检查", "1. ", "2. ", "预期结果"):
                self.assertIn(label, result.stdout)
        return result.stdout

    def test_all_scripts(self):
        for path in sorted(ROOT.rglob("*")):
            if path.suffix in RUNNERS and "lib" not in path.relative_to(ROOT).parts:
                with self.subTest(script=path.name):
                    self.plan(path)

    def test_shell_modules(self):
        for suite in ("scenario.sh", "automation.sh"):
            full = self.plan(suite, "--report", "report", "--describe")
            modules = re.findall(r'source "\$ROOT/tests/(scenarios/[^"]+\.sh)"',
                                 (ROOT / suite).read_text())
            self.assertTrue(modules)
            for module in modules:
                with self.subTest(script=module):
                    details = self.plan(module)
                    self.assertIn(details, full)
                    single = self.plan(suite, "--describe", Path(module).stem)
                    self.assertIn(details, single)
                    self.assertEqual(single.count("预期结果"), 2)
            self.plan(suite, "--describe", "../invalid", status=2)

    def test_permission_areas(self):
        script = "polarstar-permission.py"
        full = self.plan(script)
        for area in ("admin", "guest", "groups", "owner"):
            self.assertIn(f"【{area}】", full)
            selected = self.plan(script, "--describe", area)
            self.assertIn(f"【{area}】", selected)
            self.assertEqual(selected.count("预期结果"), 1)
        self.plan(script, "--describe", "unknown", status=2)

    def test_browser_flags(self):
        script = "dashboard-polarstar.mjs"
        flags = set(re.findall(r'process\.argv\.includes\("(--[^"]+)"\)', (ROOT / script).read_text()))
        self.assertTrue(flags)
        self.assertEqual(set(re.findall(r"【(--[^】]+)】", self.plan(script))), flags)
        for flag in sorted(flags):
            with self.subTest(flag=flag):
                selected = self.plan(script, flag, "--describe")
                self.assertIn(f"【{flag}】", selected)
                self.assertEqual(selected.count("预期结果"), 1)
        self.plan(script, "--describe", "--unknown", status=2)


if __name__ == "__main__":
    unittest.main()
