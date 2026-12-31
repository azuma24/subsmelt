"""Exercise the real control widgets with synthetic settings and no server.

Run via xvfb-run on headless Linux, or on Windows with Tk available.
"""

import importlib.util
import os
import unittest
from pathlib import Path
from unittest import mock

_PATH = Path(__file__).resolve().parents[1] / "packaging" / "windows" / "tray" / "whisper_gui.py"
_spec = importlib.util.spec_from_file_location("whisper_gui", _PATH)
gui = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(gui)


@unittest.skipUnless(gui._HAS_TK and (os.name == "nt" or os.environ.get("DISPLAY")), "needs a Tk display")
class WindowTests(unittest.TestCase):
    def setUp(self):
        self.ctl = mock.Mock()
        self.ctl.running.return_value = False
        settings = {"host": "0.0.0.0", "port": "8001", "token": "private-key"}
        patches = (
            mock.patch.object(gui, "prepare_windows_user_data"),
            mock.patch.object(gui, "load_config", return_value=settings),
            mock.patch.object(gui, "make_controller", return_value=self.ctl),
            mock.patch.object(
                gui, "query_installed_service", return_value=gui.windows_admin.ServiceStatus("not installed")
            ),
            mock.patch.object(gui.socket, "gethostname", return_value="STUDIO-PC"),
        )
        for patch in patches:
            patch.start()
            self.addCleanup(patch.stop)
        self.app = gui.WhisperGuiApp()
        self.view = self.app.view
        self.root = self.app.root
        self.addCleanup(self.close)
        self.root.update()

    def close(self):
        # An outstanding 'after' command must not run in the next Tk root.
        for timer in self.root.tk.call("after", "info"):
            self.root.after_cancel(timer)
        self.root.destroy()

    def running(self):
        self.ctl.running.return_value = True
        self.app.active = ("0.0.0.0", "8001", "private-key")
        self.app._refresh_status()

    def test_setup_keeps_the_live_address_and_key_until_restart(self):
        self.running()
        self.view.buttons["Setup"].invoke()
        self.app.port_var.set("8100")
        self.app.token_var.set("draft")
        self.assertEqual(self.view.url.get(), "http://STUDIO-PC:8001")
        self.assertIn("Restart", self.view.hint.cget("text"))
        with mock.patch.object(self.app, "_copy_to_clipboard") as copy:
            self.view.copy_key.invoke()
            copy.assert_called_once_with("draft")
            self.view.reveal.invoke()
            self.assertEqual(self.view.token_entry.cget("show"), "")
            self.view.buttons["Overview"].invoke()
            self.assertEqual(self.view.token_entry.cget("show"), gui.TOKEN_MASK_CHAR)
            self.view.copy_live.invoke()
            copy.assert_called_with("private-key")
        self.view.show("Setup")
        with (
            mock.patch("tkinter.messagebox.askokcancel", return_value=False),
            mock.patch.object(self.app, "on_generate_token") as generate,
        ):
            self.view.generate.invoke()
            generate.assert_not_called()
        self.app.port_var.set("65536")
        for start, stop in self.view.actions:
            self.assertTrue(start.instate(["disabled"]))
            self.assertFalse(stop.instate(["disabled"]))
        self.assertTrue(self.view.generate.instate(["disabled"]))
        self.ctl.stop.assert_not_called()

    def test_stopped_health_and_compact_layouts(self):
        self.assertTrue(self.view.idle.winfo_ismapped())
        self.running()
        self.app._health_results.put(
            (
                self.app._generation,
                {
                    "capabilities": {"cpuThreads": 4, "maxBeamSize": 8},
                    "availableRamMb": 3072,
                    "totalRamMb": 4096,
                    "ffmpeg": True,
                },
            )
        )
        self.app._drain_health()
        self.root.update()
        self.assertTrue(self.view.health.winfo_ismapped())
        self.assertIn("CPU threads\t4", self.view.report.get("1.0", "end"))
        self.assertEqual(self.view.resources[0][0].cget("value"), 25)
        size = self.root.winfo_width(), self.root.winfo_height()
        self.view.show("Compact")
        self.root.update()
        self.assertTrue(self.view.small.winfo_ismapped())
        self.assertLess(self.root.winfo_width(), size[0])
        self.assertLess(self.root.winfo_height(), size[1])
        self.view.show("Overview")
        self.root.update()
        self.assertEqual((self.root.winfo_width(), self.root.winfo_height()), size)
        self.ctl.running.return_value = False
        self.app._refresh_status()
        self.root.update()
        self.assertTrue(self.view.idle.winfo_ismapped())
        self.assertNotIn("CPU threads", self.view.report.get("1.0", "end"))

    def test_log_follow_filters_and_leaving_the_page(self):
        with mock.patch.object(
            self.app, "log_tail", return_value=(["INFO ready", "WARNING late", "ERROR missing"], "last 3 lines")
        ):
            self.view.show("Monitor")
            self.assertIsNotNone(self.view.log_timer)
            for level, expected in (("Errors", "ERROR missing"), ("Warnings", "WARNING late")):
                self.view.filter.set(level)
                self.view.render_log()
                self.assertEqual(self.view.log.get("1.0", "end").strip(), expected)
            self.view.follow.set(False)
            self.view.follow_log()
            self.assertIsNone(self.view.log_timer)
            self.view.follow.set(True)
            self.view.follow_log()
            self.view.show("Overview")
            self.assertIsNone(self.view.log_timer)
