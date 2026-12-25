"""Offline tests for hotspot-full-er6.sh: exclusive lock, double-start, abnormal exit.
Run on Linux (dash). All side effects mocked; no real car access."""
import os
from pathlib import Path
import signal
import subprocess
import tempfile
import time
import unittest

ROOT = Path(__file__).resolve().parent


class HotspotFull(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory(dir=str(ROOT))
        self.addCleanup(temp.cleanup)
        self.base = Path(temp.name)
        self.env = dict(os.environ, PATH=f"{self.base}:/usr/bin:/bin")
        self.env.pop("NODE_OPTIONS", None)
        self.shell = ["busybox", "ash"] if os.environ.get("ER6_TEST_BUSYBOX") == "1" else ["dash"]

    def ex(self, name, body):
        p = self.base / name
        p.write_text("#!/bin/sh\n" + body + "\n")
        p.chmod(0o700)

    def build(self):
        b = self.base
        self.ex("systemctl", 'echo "$@" >> calls; exit 0')   # is-active --quiet 也须 rc=0
        self.ex("netstat", "exit 0")
        self.ex("sleep", "/bin/sleep 0.05")
        self.ex("killall", "exit 0")
        self.ex("ifconfig", 'echo "$@" >> calls\nif [ "$1" = "-a" ]; then echo "p2p-wlan0-1 Link encap:Ethernet"; echo "wlan0 Link encap:Ethernet"; fi\nexit 0')
        self.ex("iw", 'if [ "$3" = info ]; then echo "type P2P-GO"; echo "ssid MOCKAP"; echo "channel 149 (5745 MHz)"; fi; exit 0')
        self.ex("hciattach", "touch attached; exec /bin/sleep 30")
        self.ex("hciconfig", '[ -f attached ] || exit 1\nif [ "$2" = up ]; then exit 0; fi\nif [ "$2" = class ] || [ "$2" = name ] || [ "$2" = piscan ]; then exit 0; fi\necho "BD Address: C4:BB:4C:1A:06:BF"')
        self.ex("brcm_patchram_plus", "echo '04 0e 04 01 4e fc 00'; exit 0")
        self.ex("hcitool", 'if [ "$3" = "0x0055" ]; then echo "01 55 0C 00 01"; fi\nexit 0')
        self.ex("dnsmasq", 'echo dnsmasq-start >> calls; exec /bin/sleep 30')
        self.ex("perl", 'echo "perl $@" >> calls; exec /bin/sleep 30')
        self.ex("node.sh", 'echo node-start >> calls; exec /bin/sleep 30')
        # timeout mock: 兼容 "timeout -t N cmd" 与 "timeout N cmd";
        # 探测调用 "timeout -t 1 true" 必须失败, 让脚本选 GNU 形式(否则 dash 展开 $TO 不分词)
        self.ex("timeout", 'if [ "$1" = "-t" ]; then exit 1; fi\nshift\nexec "$@"')
        (b / "target.conf").write_text("MAC=24:2A:EA:65:6D:13\nSSID=mock\nPASSWORD=p\n")
        (b / "linux-platform-er6.pl").write_text("#!/bin/sh\nexit 0\n"); (b / "linux-platform-er6.pl").chmod(0o700)
        (b / "bt_agent-er6.pl").write_text("#!/bin/sh\nexit 0\n"); (b / "bt_agent-er6.pl").chmod(0o700)
        (b / "host_er6.js").write_text("// mock\n")
        (b / "gpio169").write_text("1\n")
        (b / "fw.hcd").write_text("mock")
        (b / "udp").write_text("sl local_address rem_address\n")
        script = (ROOT.parent / "er6/linuxplay/hotspot-full-er6.sh").read_text()
        script = script.replace("/proc/net/udp", str(b / "udp"))
        script = script.replace("/sys/class/bluetooth/hci0", str(b / "hci0"))
        script = script.replace("/sys/class/gpio/gpio169/value", str(b / "gpio169"))
        script = script.replace("/usr/share/bluetooth-files/brcm_patchram_plus", str(b / "brcm_patchram_plus"))
        script = script.replace("/usr/share/bluetooth-files/BCM4349B1_fw.hcd", str(b / "fw.hcd"))
        script = script.replace("/dev/ttyS2", str(b / "ttyS2"))
        for old in ["/data/linuxplay", "/data/carplay", "/usr/sbin", "/usr/bin"]:
            script = script.replace(old + "/", str(b) + "/")
        script = script.replace("/tmp/", str(b) + "/")
        # 脚本内 export PATH 会覆盖 mock PATH, 注入 base
        script = script.replace("export PATH=", "export PATH=" + str(b) + ":")
        if self.shell[0] == "busybox":
            # Some ash builds prefer internal applets to PATH. Always use the
            # fake network devices and clock, not the WSL machine's interfaces.
            names = ("timeout", "ifconfig", "netstat", "sleep")
            script = "".join(f'{name}() {{ "{b}/{name}" "$@"; }}\n' for name in names) + script
        return script

    def run_script(self, script, timeout=8):
        return subprocess.run([*self.shell, "-c", script], cwd=self.base, timeout=timeout,
                              env=self.env, capture_output=True, text=True)

    def test_double_start_rejected(self):
        script = self.build()
        # 第一个实例: 后台跑, 持锁
        p1 = subprocess.Popen([*self.shell, "-c", script], cwd=self.base, env=self.env,
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            lock = self.base / "er6-carplay.lock"
            calls_f = self.base / "calls"
            t0 = time.time()
            # 等第一实例真正持锁并已停原厂(副作用已发生), 再测双启动拒绝
            while time.time() - t0 < 5:
                if (lock / "owner").exists() and calls_f.exists() and "stop bt.service" in calls_f.read_text():
                    break
                time.sleep(0.05)
            self.assertTrue((lock / "owner").exists(), "first instance did not take lock")
            self.assertIn("stop bt.service", calls_f.read_text(), "first instance did not start")
            # 第二个实例: 必须立即被拒, 且不动原厂服务
            calls_before = (self.base / "calls").read_text() if (self.base / "calls").exists() else ""
            r2 = self.run_script(script, timeout=5)
            self.assertEqual(r2.returncode, 1)
            log = (self.base / "hotspot-full.log").read_text()
            self.assertIn("another session owns lock", log)
            calls_after = (self.base / "calls").read_text()
            self.assertEqual(calls_before.count("stop bt.service"), calls_after.count("stop bt.service"),
                             "second instance must not stop factory service")
            # 第一个实例的锁还在
            self.assertTrue(lock.exists())
        finally:
            p1.send_signal(signal.SIGTERM)
            p1.wait(timeout=5)

    def test_abnormal_exit_restores_and_unlocks(self):
        script = self.build()
        # host 立即退出(模拟引擎崩溃) => 会话应恢复原厂并释放锁
        self.ex("node.sh", "echo node-start >> calls; exit 3")
        r = self.run_script(script, timeout=10)
        calls = (self.base / "calls").read_text()
        self.assertIn("stop bt.service", calls)
        self.assertIn("start bt.service", calls)
        self.assertFalse((self.base / "er6-carplay.lock").exists(), "lock must be released")
        log = (self.base / "hotspot-full.log").read_text()
        self.assertIn("hotspot-full ended", log)

    def test_stale_lock_refuses_without_side_effects(self):
        # 无 flock 等串行化原语时, 陈旧锁不自动删除: 安全退出并提示人工核验。
        script = self.build()
        lock = self.base / "er6-carplay.lock"
        lock.mkdir()
        (lock / "owner").write_text("999999\n")   # 不存在的 PID
        (lock / "stop").write_text("")
        self.ex("node.sh", "echo node-start >> calls; exit 0")
        r = self.run_script(script, timeout=10)
        self.assertNotEqual(r.returncode, 0)
        log = (self.base / "hotspot-full.log").read_text()
        self.assertIn("stale lock", log)
        self.assertIn("NOT auto-removing", log)
        # 锁与其中文件原样保留(不误删他人可能复用的资源)
        self.assertTrue(lock.is_dir())
        self.assertTrue((lock / "owner").exists())
        self.assertEqual((lock / "owner").read_text().strip(), "999999")
        # 拒绝发生在任何副作用之前: 未停原厂、未起栈
        calls = (self.base / "calls").read_text() if (self.base / "calls").exists() else ""
        self.assertNotIn("stop bt.service", calls)
        self.assertNotIn("node-start", calls)


if __name__ == "__main__":
    unittest.main(verbosity=2)
