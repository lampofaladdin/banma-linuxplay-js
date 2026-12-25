"""Independent ER6 hotspot regressions using the isolated shell harness."""
import unittest

import test_hotspot_full


class Rollback(unittest.TestCase):
    def setUp(self):
        self.mock = test_hotspot_full.HotspotFull()
        self.mock.setUp()
        self.addCleanup(self.mock.doCleanups)
        self.script = self.mock.build()

    def calls(self):
        path = self.mock.base / "calls"
        return path.read_text().splitlines() if path.exists() else []

    def test_lock_without_published_owner_is_not_stolen(self):
        lock = self.mock.base / "er6-carplay.lock"
        lock.mkdir()
        self.mock.ex("node.sh", "exit 0")
        result = self.mock.run_script(self.script)
        self.assertNotEqual(result.returncode, 0)
        self.assertTrue(lock.is_dir())
        self.assertNotIn("stop bt.service", self.calls())

    def test_failed_stop_that_stopped_service_is_rolled_back(self):
        self.mock.ex("systemctl", '''
echo "$@" >> calls
case "$1" in
  stop) touch stopped; exit 1 ;;
  start) rm -f stopped ;;
  is-active) [ ! -f stopped ] ;;
esac
''')
        result = self.mock.run_script(self.script)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("start bt.service", self.calls())
        self.assertFalse((self.mock.base / "stopped").exists())

    def test_restore_failure_does_not_report_success(self):
        self.mock.ex("node.sh", "exit 0")
        self.mock.ex("systemctl", '''
echo "$@" >> calls
[ "$1" != start ]
''')
        result = self.mock.run_script(self.script)
        self.assertIn("start bt.service", self.calls())
        self.assertNotEqual(result.returncode, 0)

    def test_timeout_with_pending_stop_still_attempts_restore(self):
        self.mock.ex("systemctl", '''
echo "$@" >> calls
case "$1" in
  stop) touch pending-stop; exit 124 ;;
  start) rm -f pending-stop ;;
  is-active) exit 0 ;;
esac
''')
        result = self.mock.run_script(self.script)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("start bt.service", self.calls())
        self.assertFalse((self.mock.base / "pending-stop").exists())

    def test_wide_comparison_profile_reaches_host(self):
        self.mock.env.update(ER6_WIDTH="1920", ER6_HEIGHT="720")
        self.mock.ex(
            "node.sh",
            'test "$5" = 3600 && test "$6" = 1920 && test "$7" = 720 '
            '&& test -z "$4" && test -n "$ER6_WIFI_PASSWORD" || exit 12',
        )
        self.assertEqual(self.mock.run_script(self.script).returncode, 0)

    def test_daily_waits_for_ready_and_uses_daily_limits(self):
        self.mock.ex("iw", 'if [ -f seen ]; then echo "type P2P-GO"; else touch seen; fi')
        self.mock.ex("node.sh", 'test "$5" = 0 && test "$ER6_DAILY" = 1 && test "$ER6_FIRST_FRAME_WAIT" = 600')
        result = self.mock.run_script("set -- --daily\n" + self.script)
        self.assertEqual(result.returncode, 0)
        self.assertIn("start bt.service", self.calls())

    def test_daily_leaves_factory_untouched_if_hotspot_never_appears(self):
        self.mock.ex("iw", "echo 'type managed'")
        result = self.mock.run_script("set -- --daily\n" + self.script, timeout=40)
        self.assertNotEqual(result.returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_legacy_timeout_and_no_netstat_can_reuse_factory_dhcp(self):
        self.mock.ex("timeout", '[ "$1" = -t ] || exit 1; shift 2; exec "$@"')
        self.mock.ex("netstat", "exit 1")
        (self.mock.base / "udp6").write_text("  7: 00000000000000000000000000000000:0043 0:0000\n")
        self.mock.ex("ifconfig", 'if [ "$1" = -a ]; then echo "p2p-wlan0-11 Link"; else echo "inet addr:192.168.127.1"; fi')
        self.mock.ex("node.sh", 'test "$ER6_NET_IF" = p2p-wlan0-11')
        self.assertEqual(self.mock.run_script("set -- --daily\n" + self.script).returncode, 0)
        self.assertNotIn("dnsmasq-start", self.calls())
        self.assertIn("start bt.service", self.calls())

    def test_unobservable_dhcp_or_missing_timeout_never_stops_factory(self):
        self.mock.ex("netstat", "exit 1")
        (self.mock.base / "udp").unlink()
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        (self.mock.base / "udp").touch()
        self.mock.ex("timeout", "exit 127")
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_missing_radio_tool_never_stops_factory(self):
        (self.mock.base / "hciattach").unlink()
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_invalid_display_profile_does_not_stop_factory(self):
        self.mock.env.update(ER6_WIDTH="-1")
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_missing_host_does_not_stop_factory(self):
        (self.mock.base / "host_er6.js").unlink()
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_configured_station_interface_is_rejected_before_factory_stop(self):
        self.mock.env.update(ER6_AP_IF="wlan0")
        self.mock.ex("iw", "echo 'type managed'")
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_measured_channel_precedes_manual_fallback(self):
        self.mock.env.update(ER6_AP_CHANNEL="36")
        self.mock.ex("node.sh", 'test "$ER6_CHANNEL" = 149')
        self.assertEqual(self.mock.run_script(self.script).returncode, 0)

    def test_checked_channel_can_be_used_when_driver_omits_it(self):
        self.mock.env.update(ER6_AP_CHANNEL="36")
        self.mock.ex("iw", "echo 'type P2P-GO'; echo 'ssid MOCKAP'")
        self.mock.ex("node.sh", 'test "$ER6_CHANNEL" = 36')
        self.assertEqual(self.mock.run_script(self.script).returncode, 0)

    def test_malformed_phone_address_does_not_stop_factory(self):
        (self.mock.base / "target.conf").write_text("MAC=not-an-address\n")
        self.assertNotEqual(self.mock.run_script(self.script).returncode, 0)
        self.assertNotIn("stop bt.service", self.calls())

    def test_dhcp_exit_during_session_restores_factory(self):
        self.mock.ex("dnsmasq", '''
while [ ! -f node-ready ]; do /bin/sleep 0.02; done
exit 1
''')
        self.mock.ex("node.sh", "touch node-ready; exec /bin/sleep 25")
        result = self.mock.run_script(self.script, timeout=6)
        self.assertNotEqual(result.returncode, 0)
        self.assertIn("start bt.service", self.calls())


if __name__ == "__main__":
    unittest.main(verbosity=2)
