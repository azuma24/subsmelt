"""Refresh and "Open health page" talk to the server that is running.

The form fields stay editable while the child runs, so a health call built from
them would hit a port nothing is bound to. The window records the settings the
child was launched with and uses those.

WhisperGuiApp needs a display to construct, so its methods are exercised on a
bare instance with the few attributes they read.
"""

import importlib.util
import queue
import threading
import unittest
from pathlib import Path
from unittest import mock

_MODULE_PATH = Path(__file__).resolve().parents[1] / "packaging" / "windows" / "tray" / "whisper_gui.py"
_spec = importlib.util.spec_from_file_location("whisper_gui", _MODULE_PATH)
whisper_gui = importlib.util.module_from_spec(_spec)
_spec.loader.exec_module(whisper_gui)

RUNNING = ("0.0.0.0", "9000", "launched-token")
EDITED = ("127.0.0.1", "9999", "typed-token")


class _Var:
    def __init__(self, value: str) -> None:
        self._value = value

    def get(self) -> str:
        return self._value


class _Controller:
    def __init__(self, running: bool) -> None:
        self._running = running

    def running(self) -> bool:
        return self._running


def _window(running: bool, active: tuple[str, str, str] | None) -> "whisper_gui.WhisperGuiApp":
    app = whisper_gui.WhisperGuiApp.__new__(whisper_gui.WhisperGuiApp)
    app.ctl = _Controller(running)
    app.running = running
    app._checking = False
    app.service_busy = False
    app._auth_required = None
    app._generation = 1
    app._health_results = queue.SimpleQueue()
    app._tray_icon = None
    app._endpoint = active or EDITED
    app.view = mock.Mock()
    app.active = active
    app.host_var, app.port_var, app.token_var = (_Var(value) for value in EDITED)
    app.info_text: list[str] = []
    app._set_info = app.info_text.append
    # sc.exe/netstat are Windows-only; the service line has its own tests.
    app._refresh_service = lambda port=None: False
    app.service = whisper_gui.windows_admin.ServiceStatus("not installed")
    return app


class HealthUrlTests(unittest.TestCase):
    def test_lan_urls_copy_the_computer_name_and_local_urls_stay_local(self):
        with mock.patch.object(whisper_gui.socket, "gethostname", return_value="studio"):
            self.assertEqual(whisper_gui.client_url("0.0.0.0", "9000"), "http://studio:9000")
        self.assertEqual(whisper_gui.client_url("127.0.0.1", "8001"), "http://127.0.0.1:8001")
        for invalid in ("", "0", "65536", "1.0", "12/path", "٠١"):
            self.assertEqual(whisper_gui.client_url("127.0.0.1", invalid), "")

    def test_a_wide_bind_is_reached_over_loopback(self):
        self.assertEqual(whisper_gui.health_url("0.0.0.0", "9000"), "http://127.0.0.1:9000/health")

    def test_a_specific_host_is_used_as_is(self):
        self.assertEqual(whisper_gui.health_url("192.168.1.20", "8001"), "http://192.168.1.20:8001/health")


class RefreshTests(unittest.TestCase):
    def test_detached_backend_uses_saved_settings_without_leaking_token_on_discovery(self):
        app = _window(running=False, active=None)
        app.ctl = mock.create_autospec(whisper_gui.UserBackendController, instance=True)
        app.config_error = None
        saved = {"host": RUNNING[0], "port": RUNNING[1], "token": RUNNING[2]}
        with (
            mock.patch.object(whisper_gui, "effective_config", return_value=saved),
            mock.patch.object(
                whisper_gui, "fetch_health", return_value={"capabilities": {"authRequired": False}}
            ) as fetch,
        ):
            app._refresh_status(True)
            result = app._health_results.get(timeout=2)
            fetch.assert_called_once_with(RUNNING[0], RUNNING[1], "")
        app._health_results.put(result)
        app._drain_health()
        self.assertFalse(app._protected())
        self.assertIn("open to the network", app.view.update_form.call_args.kwargs["warning"])
        self.assertEqual(app._server_settings(), RUNNING)
        app._copy_to_clipboard = mock.Mock(return_value=True)
        app.copy_server_token()
        app._copy_to_clipboard.assert_called_once_with(RUNNING[2])
        self.assertNotIn(RUNNING[2], str(app.info_text))

    def test_bad_port_or_failed_save_cannot_interrupt_a_running_server(self):
        app = _window(running=True, active=RUNNING)
        app.ctl = mock.Mock()
        app.port_var = _Var("0")
        app._save_settings = mock.Mock(return_value=(False, "Settings are read-only"))
        app.on_start(restart=True)
        app._save_settings.assert_not_called()
        app.port_var = _Var("8100")
        app.on_start(restart=True)
        app.ctl.stop.assert_not_called()
        app.ctl.start.assert_not_called()
        self.assertEqual(app.info_text[-1], "Settings are read-only")

    def refresh(self, app, response):
        with mock.patch.object(whisper_gui, "fetch_health", return_value=response) as fetch:
            app.on_refresh()
            result = app._health_results.get(timeout=2)
        app.view.render_health.assert_not_called()
        app._health_results.put(result)
        app._drain_health()
        app.view.render_health.assert_called_once_with(response)
        return fetch.call_args.args

    def test_refresh_reads_the_running_servers_health(self):
        app = _window(running=True, active=RUNNING)
        self.assertEqual(self.refresh(app, {"capabilities": {"version": "1.1.0"}}), RUNNING)
        app.view.headline.configure.assert_called_with(text="Server reachable")

    def test_refresh_falls_back_to_the_form_when_the_launch_is_unknown(self):
        app = _window(running=True, active=None)
        self.assertEqual(self.refresh(app, None), EDITED)
        self.assertIn("Monitor", app.info_text[-1])

    def test_slow_health_check_does_not_block_tk_or_overwrite_a_new_launch(self):
        app = _window(running=True, active=RUNNING)
        release = threading.Event()
        with mock.patch.object(whisper_gui, "fetch_health", side_effect=lambda *_: release.wait(2)) as fetch:
            app.on_refresh()
            app.on_refresh()
            self.assertTrue(app._health_results.empty())
            app._generation += 1
            release.set()
            item = app._health_results.get(timeout=2)
            fetch.assert_called_once()
        app._health_results.put(item)
        app._drain_health()
        app.view.render_health.assert_not_called()

    def test_refresh_says_so_when_nothing_is_running(self):
        app = _window(running=False, active=None)
        with mock.patch.object(whisper_gui, "fetch_health") as fetch:
            app.on_refresh()
        fetch.assert_not_called()
        self.assertEqual(app.info_text, ["Server is not running."])


class OpenHealthTests(unittest.TestCase):
    def test_opens_the_running_servers_port(self):
        app = _window(running=True, active=RUNNING)
        with mock.patch.object(whisper_gui.webbrowser, "open") as browser:
            app.open_health()
        browser.assert_called_once_with("http://127.0.0.1:9000/health")

    def test_opens_the_form_port_when_nothing_was_launched(self):
        app = _window(running=False, active=None)
        with mock.patch.object(whisper_gui.webbrowser, "open") as browser:
            app.open_health()
        browser.assert_called_once_with("http://127.0.0.1:9999/health")


if __name__ == "__main__":
    unittest.main()
