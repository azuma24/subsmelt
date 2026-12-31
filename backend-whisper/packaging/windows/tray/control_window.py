"""The overview, connection guide and log monitor for the desktop controller."""

from __future__ import annotations

import re
import tkinter as tk
from tkinter import messagebox, ttk

import control_style as ui


class ControlWindow:
    def __init__(self, app, version: str, mask: str):
        self.app = app
        root = app.root
        self.style = style = ui.WindowStyle(root)
        self.px = px = style.px
        self.pages = {}
        self.buttons = {}
        self.actions = []
        self.current = ""
        self.log_timer = None
        self.last_log = None
        root.columnconfigure(2, weight=1)
        root.rowconfigure(0, weight=1)
        self.rail = rail = ttk.Frame(root, padding=(px(12), style.margin))
        rail.grid(row=0, column=0, sticky="ns")
        rail.columnconfigure(1, weight=1)
        style.mark(rail).grid(row=0, column=0, rowspan=2, padx=(px(4), px(10)))
        ttk.Label(rail, text="SubSmelt", style="Brand.TLabel").grid(row=0, column=1, sticky="sw", padx=(0, px(14)))
        ttk.Label(rail, text="Whisper", style="Muted.TLabel").grid(row=1, column=1, sticky="nw")
        ttk.Separator(rail).grid(row=2, column=0, columnspan=2, sticky="ew", pady=style.margin)
        self.divider = ttk.Separator(root, orient="vertical")
        self.divider.grid(row=0, column=1, sticky="ns")
        self.content = ttk.Frame(root, style="Page.TFrame", padding=style.margin)
        self.content.grid(row=0, column=2, sticky="nsew")
        self.content.columnconfigure(0, weight=1)
        self.content.rowconfigure(0, weight=1)
        for i, name in enumerate(("Overview", "Setup", "Monitor"), 1):
            button = ttk.Button(rail, text=name, style="Nav.TButton", command=lambda name=name: self.show(name))
            button.grid(row=i + 2, column=0, columnspan=2, sticky="ew", pady=px(2))
            root.bind(f"<Control-Key-{i}>", lambda _, name=name: self.show(name))
            self.buttons[name] = button
            page = ttk.Frame(self.content, style="Page.TFrame")
            page.columnconfigure(0, weight=1)
            self.pages[name] = page
            page.grid(row=0, column=0, sticky="nsew")
        rail.rowconfigure(6, weight=1)
        ttk.Button(rail, text="Compact view", command=lambda: self.show("Compact")).grid(
            row=6, column=0, columnspan=2, sticky="sew", pady=(0, style.margin)
        )
        root.bind("<Control-Key-4>", lambda _: self.show("Compact"))
        self.state = ttk.Label(rail, font=style.strong)
        self.state.grid(row=7, column=0, columnspan=2, sticky="w", padx=px(6))
        self.owner = ttk.Label(rail, style="Muted.TLabel")
        self.owner.grid(row=8, column=0, columnspan=2, sticky="w", padx=px(6), pady=(px(4), 0))
        ttk.Label(rail, text=f"Version {version}", style="Muted.TLabel").grid(
            row=9, column=0, columnspan=2, sticky="w", padx=px(6), pady=(px(4), 0)
        )
        self._overview()
        self._setup(mask)
        self._monitor()
        self._compact()
        for start, stop in self.actions:
            start.state(["disabled"])
            stop.state(["disabled"])
        self.notice = style.panel(self.content, 1)
        self.info = style.reader(self.notice, 2)
        self.info.tag_configure("warning", foreground=ui.WARNING)
        self.info.tag_configure("error", foreground=ui.ERROR)
        root.bind("<F5>", lambda _: self.reload_log() if self.current == "Monitor" else app.on_refresh())

        # Measure all three screens with the actual OS font, before hiding any.
        root.update_idletasks()
        width = max(px(782), root.winfo_reqwidth())
        height = root.winfo_reqheight()
        self.full_min = width, height - self.info.winfo_reqheight() + px(40)
        root.minsize(*self.full_min)
        root.geometry(f"{max(width, px(866))}x{min(max(height, px(630)), root.winfo_screenheight() - px(90))}")
        self.show("Overview")

    def show(self, name: str):
        if self.log_timer is not None:
            self.app.root.after_cancel(self.log_timer)
            self.log_timer = None
        if self.current == "Setup":
            self.app._reveal_token(False)
        if (self.current == "Compact") != (name == "Compact"):
            self._resize(name == "Compact")
        self.current = name
        for key, page in self.pages.items():
            self.buttons[key].state(["selected" if name == key else "!selected"])
            if key == name:
                page.grid()
            else:
                page.grid_remove()  # hidden controls must leave the tab order
        if name == "Monitor":
            self.notice.master.grid_remove()
            self.follow_log()
        elif name != "Compact":
            self.notice.master.grid()

    def _compact(self):
        """A small window for keeping the server controls beside a media player."""
        self.small = box = ttk.Frame(self.app.root, padding=self.style.margin)
        box.columnconfigure(1, weight=1)
        self.style.mark(box).grid(row=0, column=0, rowspan=2, padx=(0, self.style.gap))
        ttk.Label(box, text="SubSmelt Whisper", style="Heading.TLabel").grid(row=0, column=1, sticky="sw")
        self.small_state = ttk.Label(box, style="Muted.TLabel")
        self.small_state.grid(row=1, column=1, sticky="nw")
        ttk.Button(box, text="Full view", command=lambda: self.show("Overview")).grid(
            row=0, column=2, rowspan=2, sticky="e"
        )
        ttk.Separator(box).grid(row=2, column=0, columnspan=3, sticky="ew", pady=self.style.gap)
        ttk.Label(box, textvariable=self.url, font=self.style.mono).grid(row=3, column=0, columnspan=3, sticky="w")
        self.small_note = ttk.Label(box, style="Muted.TLabel", wraplength=self.px(360))
        self.small_note.grid(row=4, column=0, columnspan=3, sticky="ew", pady=(self.px(6), self.style.gap))
        row = ttk.Frame(box)
        row.grid(row=5, column=0, columnspan=3, sticky="ew")
        self.small_copy = ttk.Button(row, text="Copy URL", command=self.app.on_copy_url)
        self.small_copy.pack(side="left", padx=(0, self.style.gap))
        self._controls(row)

    def _resize(self, compact):
        root = self.app.root
        if compact:
            self.full_size = (root.winfo_width(), root.winfo_height())
            self.full_state = root.state()
            root.state("normal")
            self.rail.grid_remove()
            self.divider.grid_remove()
            self.content.grid_remove()
            self.small.grid(row=0, column=0, columnspan=3, sticky="nsew")
            root.update_idletasks()
            width = max(self.px(414), root.winfo_reqwidth())
            height = root.winfo_reqheight() + self.px(20)
            root.minsize(width, height)
            root.geometry(f"{width}x{height}")
        else:
            self.small.grid_remove()
            self.rail.grid()
            self.divider.grid()
            self.content.grid()
            root.minsize(*self.full_min)
            root.geometry(f"{self.full_size[0]}x{self.full_size[1]}")
            root.state(self.full_state)

    def _title(self, page, title):
        bar = ttk.Frame(page, style="Page.TFrame")
        bar.grid(row=0, column=0, sticky="ew")
        ttk.Label(bar, text=title, style="Page.TLabel").pack(side="left")
        return bar

    def _controls(self, parent):
        stop = ttk.Button(parent, text="Stop", command=self.app.on_stop)
        stop.pack(side="right", padx=(self.px(8), 0))
        apply = ttk.Button(parent, text="Apply and restart", style="Primary.TButton", command=self.app.apply)
        apply.pack(side="right")
        self.actions.append((apply, stop))

    def _overview(self):
        page = self.pages["Overview"]
        app, px = self.app, self.px
        page.rowconfigure(2, weight=1)
        bar = self._title(page, "Server overview")
        self.refresh = ttk.Button(bar, text="Refresh", command=app.on_refresh)
        self.refresh.pack(side="right")
        main = self.style.panel(page, 1)
        main.columnconfigure(0, weight=1)
        self.headline = ttk.Label(main, text="Checking server…", style="State.TLabel")
        self.headline.grid(row=0, column=0, sticky="w")
        self.access = ttk.Label(main, style="Muted.TLabel")
        self.access.grid(row=1, column=0, sticky="w", pady=(px(4), 0))
        actions = ttk.Frame(main)
        actions.grid(row=0, column=1, rowspan=2, sticky="e")
        self._controls(actions)
        ttk.Separator(main).grid(row=2, column=0, columnspan=2, sticky="ew", pady=self.style.gap)
        ttk.Label(main, text="Backend URL", style="Muted.TLabel").grid(row=3, column=0, sticky="w")
        self.url = tk.StringVar()
        ttk.Label(main, textvariable=self.url, font=self.style.mono, width=20).grid(row=4, column=0, sticky="ew")
        copies = ttk.Frame(main)
        copies.grid(row=3, column=1, rowspan=2, sticky="e")
        self.copy_url = ttk.Button(copies, text="Copy URL", command=app.on_copy_url)
        self.copy_url.pack(side="left")
        self.copy_live = ttk.Button(copies, text="Copy token", command=app.copy_server_token)
        self.copy_live.pack(side="left", padx=(px(8), 0))

        self.idle = self.style.panel(page, 2)
        self.idle.columnconfigure(0, weight=1)
        ttk.Label(self.idle, text="Before you start", style="Heading.TLabel").grid(row=0, column=0, sticky="w")
        for i, (name, description, button) in enumerate(
            (
                ("Setup", "Choose network access and manage your backend token.", "Review setup"),
                ("Monitor", "Check the last run for errors, even while the server is offline.", "View log"),
            )
        ):
            self.idle.rowconfigure(i + 1, weight=1)
            ttk.Label(self.idle, text=description, wraplength=px(350)).grid(
                row=i + 1, column=0, sticky="w", pady=self.style.gap
            )
            ttk.Button(self.idle, text=button, command=lambda name=name: self.show(name)).grid(
                row=i + 1, column=1, sticky="e"
            )
        health = self.health = self.style.panel(page, 2)
        health.columnconfigure(0, weight=1)
        health.rowconfigure(2, weight=1)
        ttk.Label(health, text="Server health", style="Heading.TLabel").grid(row=0, column=0, sticky="w")
        ttk.Button(health, text="Open health page", style="Link.TButton", command=app.open_health).grid(row=0, column=1)
        self.meters = ttk.Frame(health)
        self.meters.grid(row=1, column=0, columnspan=2, sticky="ew", pady=(px(6), self.style.gap))
        self.meters.columnconfigure(1, weight=1)
        self.resources = []
        for i, name in enumerate(("Memory", "GPU memory")):
            ttk.Label(self.meters, text=name, style="Muted.TLabel").grid(row=i, column=0, sticky="w", pady=px(4))
            meter = ttk.Progressbar(self.meters, orient="horizontal", length=px(90))
            meter.grid(row=i, column=1, sticky="ew", padx=px(18))
            label = ttk.Label(self.meters, style="Muted.TLabel", anchor="e")
            label.grid(row=i, column=2, sticky="e")
            self.resources.append((meter, label))
        body = ttk.Frame(health)
        body.grid(row=2, column=0, columnspan=2, sticky="nsew")
        self.report = self.style.reader(body, 4 if self.style.compact else 6)
        self.report.configure(tabs=(px(144),))
        self.report.tag_configure("key", foreground=ui.MUTED)
        self.report.tag_configure("value", foreground=ui.INK)
        self.report.tag_configure("warning", foreground=ui.WARNING)
        self.report.tag_configure("good", foreground=ui.GOOD)

    def _step(self, page, number, title):
        content = self.style.panel(page, number)
        content.columnconfigure(1, weight=1)
        d = self.px(26)
        mark = tk.Canvas(content, width=d, height=d, background=ui.PAPER, highlightthickness=0)
        mark.grid(row=0, column=0, sticky="w", padx=(0, self.px(12)))
        mark.create_oval(0, 0, d, d, fill=ui.TINT, outline="")
        mark.create_text(d / 2, d / 2, text=str(number), fill=ui.ACCENT, font=self.style.strong)
        ttk.Label(content, text=title, style="Heading.TLabel").grid(row=0, column=1, sticky="w")
        return content

    def _setup(self, mask):
        app, px, gap = self.app, self.px, self.style.gap
        page = self.pages["Setup"]
        bar = self._title(page, "Connection setup")
        ttk.Button(bar, text="Open config", command=app.open_config).pack(side="right")
        access = self._step(page, 1, "Choose who can connect")
        row = ttk.Frame(access)
        row.grid(row=1, column=1, sticky="ew", pady=(gap, 0))
        for label, host in (("This PC only", "127.0.0.1"), ("Local network", "0.0.0.0")):
            ttk.Radiobutton(row, text=label, variable=app.host_var, value=host).pack(side="left", padx=(0, px(14)))
        self.port_entry = ttk.Entry(row, textvariable=app.port_var, width=7, font=self.style.body)
        self.port_entry.pack(side="right")
        ttk.Label(row, text="Port", font=self.style.strong).pack(side="right", padx=(0, px(8)))
        self.hint = ttk.Label(access, style="Muted.TLabel", wraplength=px(480))
        self.hint.grid(row=2, column=1, sticky="ew", pady=(px(7), 0))
        key = self._step(page, 2, "Set a backend token")
        row = ttk.Frame(key)
        row.grid(row=1, column=1, sticky="ew", pady=(gap, 0))
        row.columnconfigure(0, weight=1)
        self.token_entry = ttk.Entry(row, textvariable=app.token_var, show=mask, width=12, font=self.style.body)
        self.token_entry.grid(row=0, column=0, sticky="ew")
        self.reveal = ttk.Button(row, text="Show", command=app.toggle_token_visibility)
        self.copy_key = ttk.Button(row, text="Copy", command=app.on_copy_token)
        self.generate = ttk.Button(row, text="Generate…", command=self.confirm_generate)
        for i, button in enumerate((self.reveal, self.copy_key, self.generate), 1):
            button.grid(row=0, column=i, padx=(px(6), 0))
        self.key_note = ttk.Label(key, style="Muted.TLabel", wraplength=px(480))
        self.key_note.grid(row=2, column=1, sticky="ew", pady=(px(7), 0))
        connect = self._step(page, 3, "Connect SubSmelt")
        ttk.Label(
            connect,
            text="In Settings → Speech to Text, enter the URL and token, then test the connection.",
            style="Muted.TLabel",
            wraplength=px(470),
        ).grid(row=1, column=1, sticky="ew", pady=(px(6), gap))
        row = ttk.Frame(connect)
        row.grid(row=2, column=1, sticky="ew")
        self.setup_copy = ttk.Button(row, text="Copy URL", command=app.on_copy_url)
        self.setup_copy.pack(side="right")
        ttk.Entry(row, textvariable=self.url, state="readonly", font=self.style.mono, width=12).pack(
            side="left", fill="x", expand=True, padx=(0, px(8))
        )
        footer = ttk.Frame(page, style="Page.TFrame")
        footer.grid(row=4, column=0, sticky="sew", pady=(gap, 0))
        self._controls(footer)
        page.rowconfigure(4, weight=1)

    def confirm_generate(self):
        effect = (
            "The server will restart. Active jobs may be interrupted."
            if self.app.running
            else "Use the new token on the next start."
        )
        if messagebox.askokcancel(
            "Generate a new backend token?",
            "This saves your connection settings and copies the new token. The previous token will stop working.\n\n"
            + effect,
            parent=self.app.root,
            default="cancel",
        ):
            self.app.on_generate_token()

    def _monitor(self):
        page = self.pages["Monitor"]
        page.rowconfigure(1, weight=1)
        bar = self._title(page, "Log monitor")
        ttk.Button(bar, text="Open folder", command=self.app.open_logs).pack(side="right")
        log = self.style.panel(page, 1)
        log.columnconfigure(0, weight=1)
        log.rowconfigure(2, weight=1)
        tools = ttk.Frame(log)
        tools.grid(row=0, column=0, sticky="ew")
        self.filter = tk.StringVar(value="All")
        for level in ("All", "Warnings", "Errors"):
            ttk.Radiobutton(tools, text=level, variable=self.filter, value=level, command=self.render_log).pack(
                side="left", padx=(0, self.px(10))
            )
        self.follow = tk.BooleanVar(value=True)
        ttk.Button(tools, text="Refresh", command=self.reload_log).pack(side="right")
        ttk.Checkbutton(tools, text="Follow", variable=self.follow, command=self.follow_log).pack(
            side="right", padx=self.style.gap
        )
        ttk.Separator(log).grid(row=1, column=0, sticky="ew", pady=self.style.gap)
        body = ttk.Frame(log)
        body.grid(row=2, column=0, sticky="nsew")
        self.log = self.style.reader(body, 10, log=True)
        self.log.tag_configure("Warnings", foreground=ui.WARNING)
        self.log.tag_configure("Errors", foreground=ui.ERROR)
        self.log_note = ttk.Label(log, style="Muted.TLabel", wraplength=self.px(540))
        self.log_note.grid(row=3, column=0, sticky="ew", pady=(self.style.gap, 0))

    def follow_log(self):
        if self.log_timer is not None:
            self.app.root.after_cancel(self.log_timer)
            self.log_timer = None
        self.reload_log()
        if self.follow.get() and self.current == "Monitor":
            self.log_timer = self.app.root.after(2500, self.follow_log)

    def reload_log(self):
        if self.app.root.state() in ("withdrawn", "iconic"):
            return
        result = self.app.log_tail()
        if self.last_log != result:
            self.last_log = result
            self.render_log()

    def render_log(self):
        if self.last_log is None:
            return
        lines, note = self.last_log
        text = self.log
        text.configure(state="normal")
        text.delete("1.0", "end")
        for line in lines:
            level = log_level(line)
            if self.filter.get() in ("All", level):
                text.insert("end", line + "\n", level)
        if text.compare("end-1c", "==", "1.0"):
            text.insert("end", "No matching log entries." if lines else note)
        text.configure(state="disabled")
        text.see("end")
        self.log_note.configure(text=note if lines else "Log unavailable")

    def update_form(self, *, url, valid, pending, warning, hint, has_token):
        app = self.app
        self.url.set(url)
        self.port_entry.state(["!invalid" if valid else "invalid"])
        for button in (self.copy_url, self.setup_copy, self.small_copy):
            button.state(["!disabled" if url else "disabled"])
        self.copy_live.state(["!disabled" if has_token else "disabled"])
        self.copy_key.state(["!disabled" if app.token_var.get().strip() else "disabled"])
        action = "Apply and restart" if pending else ("Restart" if app.running else "Start server")
        transition = app.service.state in ("starting", "stopping") or app.service_busy
        self.generate.state(["!disabled" if valid and not transition else "disabled"])
        for apply, stop in self.actions:
            apply.configure(text=action)
            apply.state(["!disabled" if valid and not transition else "disabled"])
            stop.state(["!disabled" if app.running and not transition else "disabled"])
        self.hint.configure(text=hint, foreground=ui.MUTED if valid else ui.ERROR)
        self.key_note.configure(
            text=warning or "Use the same token in SubSmelt. Keep it private.",
            foreground=ui.WARNING if warning else ui.MUTED,
        )

    def update_status(self, status, owner, access, warning, changed, checking):
        running = self.app.running
        if running:
            self.idle.master.grid_remove()
            self.health.master.grid()
        else:
            self.health.master.grid_remove()
            self.idle.master.grid()
        self.state.configure(text="● " + status, foreground=ui.GOOD if running else ui.MUTED)
        self.small_state.configure(text=f"{status}  ·  {access}", foreground=ui.WARNING if warning else ui.MUTED)
        self.owner.configure(text=owner)
        self.access.configure(text=access, foreground=ui.WARNING if warning else ui.MUTED)
        if changed or not running:
            self.headline.configure(text="Server " + status.lower())
        self.refresh.state(["!disabled" if running and not checking else "disabled"])

    def render_health(self, health):
        text = self.report
        text.configure(state="normal")
        text.delete("1.0", "end")

        def row(label, value, tag="value"):
            text.insert("end", label + "\t", "key")
            text.insert("end", str(value) + "\n", tag)

        if not health:
            self.meters.grid_remove()
            text.insert(
                "end",
                "Waiting for the server to answer."
                if self.app.running
                else "Start the server to check available memory, the speech engine and FFmpeg.",
                "key",
            )
        else:
            caps = health.get("capabilities") or {}
            gpus = caps.get("gpus") or []
            gpu = gpus[0] if gpus else {}
            self.meters.grid()
            memory = memory_reading(health.get("availableRamMb"), health.get("totalRamMb"))
            vram = memory_reading(gpu.get("free_vram_mb"), gpu.get("total_vram_mb"))
            for (meter, label), (used, caption) in zip(self.resources, (memory, vram), strict=True):
                meter.configure(value=used)
                label.configure(text=caption)
            if not gpus:
                self.resources[1][1].configure(text="CPU only")
            processor = ", ".join(g.get("name", "GPU") for g in gpus) or "CPU"
            self.small_note.configure(text=f"{processor}  ·  {memory[1]}")
            row("Processor", processor)
            ffmpeg = health.get("ffmpeg")
            row(
                "FFmpeg",
                "Ready" if ffmpeg else "Missing" if ffmpeg is False else "Unknown",
                "good" if ffmpeg else "warning",
            )
            if "cpuThreads" in caps:
                row("CPU threads", caps["cpuThreads"] or "Automatic")
            if "maxBeamSize" in caps:
                row("Beam limit", caps["maxBeamSize"])
            row("Server version", caps.get("version", "Unknown"))
            row("Authentication", {True: "Token required", False: "Open"}.get(caps.get("authRequired"), "Unknown"))
            for field, label in (
                ("devices", "Devices"),
                ("computeTypes", "Compute types"),
                ("transportModes", "Transport"),
                ("models", "Supported models"),
            ):
                row(label, ", ".join(caps.get(field) or []) or "Unknown")
            for device in gpus[1:]:
                row(
                    device.get("name", "GPU"),
                    memory_reading(device.get("free_vram_mb"), device.get("total_vram_mb"))[1],
                )
        text.configure(state="disabled")
        text.yview_moveto(0)


def log_level(line: str) -> str:
    match = re.search(r"\b(WARN(?:ING)?|ERROR|CRITICAL|FATAL)\b", line, re.I)
    if not match:
        return "All"
    return "Warnings" if match[0].lower().startswith("warn") else "Errors"


def memory_reading(free, total):
    if (
        not all(isinstance(n, (float, int)) and not isinstance(n, bool) for n in (free, total))
        or not 0 <= free <= total
        or total == 0
    ):
        return 0, "Unavailable"
    return (total - free) * 100 / total, f"{(total - free) / 1024:.1f} of {total / 1024:.1f} GB used"
