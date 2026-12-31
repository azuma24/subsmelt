"""Shared light appearance for the SubSmelt control window and its log viewer.

Only imported once Tk is available. The windowed bundle does not need a theme
package, image files, or a working tray to draw the controls.
"""

from __future__ import annotations

import sys
import tkinter as tk
from tkinter import ttk

# Keep the colors aligned with the SubSmelt app's light theme.
PAGE = "#f6f8fa"
PAPER = "#ffffff"
INK = "#1f2328"
MUTED = "#59636e"
LINE = "#d0d7de"
SOFT = "#e4e8ec"
ACCENT = "#0e7490"
HOVER = "#095e75"
TINT = "#e9f5f8"
GOOD = "#1a7f37"
WARNING = "#8a5d00"
ERROR = "#cf222e"


class WindowStyle:
    def __init__(self, root: tk.Tk) -> None:
        # Font sizes are points. Scale pixel spacing by the same screen factor.
        self.scale = float(root.tk.call("tk", "scaling")) * 72 / 96
        self.compact = root.winfo_screenheight() < self.px(760)
        self.gap = self.px(8 if self.compact else 12)
        self.margin = self.px(16 if self.compact else 22)
        face = {"win32": "Segoe UI", "darwin": "Helvetica Neue"}.get(sys.platform, "Arial")
        self.body = (face, 10)
        self.strong = (face, 10, "bold")
        self.small = (face, 9)
        self.mono = ("Consolas" if sys.platform == "win32" else "Courier", 10)
        root.configure(background=PAGE)

        style = ttk.Style(root)
        # The native themes ignore custom field colors on some Windows builds.
        style.theme_use("clam")
        style.configure(".", font=self.body, background=PAPER, foreground=INK, bordercolor=LINE)
        style.configure("TLabel", padding=0)
        style.configure("Title.TLabel", font=(face, 16, "bold"))
        style.configure("Heading.TLabel", font=(face, 12, "bold"))
        style.configure("Page.TFrame", background=PAGE)
        style.configure("Page.TLabel", background=PAGE, font=(face, 17, "bold"))
        style.configure("Brand.TLabel", font=(face, 12, "bold"))
        style.configure("State.TLabel", font=(face, 14, "bold"))
        style.configure("Muted.TLabel", foreground=MUTED, font=self.small)
        style.configure("Nav.TButton", anchor="w", padding=(self.px(14), self.px(10)), font=self.strong)
        style.configure(
            "Horizontal.TProgressbar",
            background=ACCENT,
            lightcolor=ACCENT,
            darkcolor=ACCENT,
            troughcolor=SOFT,
            bordercolor=SOFT,
            thickness=self.px(6),
        )
        style.map(
            "Nav.TButton",
            foreground=[("selected", ACCENT), ("active", ACCENT)],
            background=[("selected", TINT), ("active", PAGE), ("!active", PAPER)],
            lightcolor=[("selected", TINT), ("!selected", PAPER)],
            darkcolor=[("selected", TINT), ("!selected", PAPER)],
            bordercolor=[("focus", ACCENT), ("selected", TINT), ("!selected", PAPER)],
        )
        style.configure("TSeparator", background=SOFT, bordercolor=SOFT)
        style.configure("TScrollbar", background=SOFT, troughcolor=PAGE, arrowsize=self.px(12), gripcount=0)
        style.configure("TRadiobutton", padding=(0, self.px(4)), indicatorbackground=PAPER, indicatorcolor=PAPER)
        style.map(
            "TRadiobutton",
            background=[("active", PAPER)],
            indicatorcolor=[("selected", ACCENT)],
            foreground=[("active", ACCENT)],
            focuscolor=[("focus", ACCENT)],
        )
        style.configure(
            "TEntry",
            fieldbackground=PAPER,
            padding=self.px(6),
            lightcolor=PAPER,
            darkcolor=PAPER,
            insertcolor=INK,
            selectbackground=ACCENT,
            selectforeground=PAPER,
        )
        style.map(
            "TEntry",
            bordercolor=[("invalid", ERROR), ("focus", ACCENT)],
            fieldbackground=[("readonly", PAGE)],
            foreground=[("readonly", INK)],
            lightcolor=[("focus", ACCENT)],
            darkcolor=[("focus", ACCENT)],
        )
        for name, fill, text, edge, over in (
            ("TButton", PAPER, INK, LINE, PAGE),
            ("Primary.TButton", ACCENT, PAPER, ACCENT, HOVER),
            ("Link.TButton", PAPER, ACCENT, PAPER, TINT),
        ):
            style.configure(
                name,
                background=fill,
                foreground=text,
                bordercolor=edge,
                lightcolor=fill,
                darkcolor=fill,
                relief="raised",
                width=0,
                focuscolor=text,
                focusthickness=1,
                font=self.strong if name == "Primary.TButton" else self.body,
                padding=(self.px(10), self.px(5 if self.compact else 6)),
            )
            states = [("disabled", PAGE), ("pressed", over), ("active", over)]
            style.map(
                name,
                background=states,
                lightcolor=states,
                darkcolor=states,
                relief=[("pressed", "flat")],
                foreground=[("disabled", MUTED)],
                bordercolor=[("disabled", SOFT), ("focus", INK), ("active", ACCENT)],
            )

    def px(self, size: int) -> int:
        return round(self.scale * size)

    def mark(self, parent):
        """The clapperboard from public/favicon.svg, drawn at the current DPI."""
        side = self.px(42)
        mark = tk.Canvas(parent, width=side, height=side, background=PAPER, highlightthickness=0)
        unit = side / 32
        for x in (0, 16):
            for y in (0, 16):
                mark.create_oval(x * unit, y * unit, (x + 16) * unit, (y + 16) * unit, fill=ACCENT, outline="")
        mark.create_rectangle(8 * unit, 0, 24 * unit, side, fill=ACCENT, outline="")
        mark.create_rectangle(0, 8 * unit, side, 24 * unit, fill=ACCENT, outline="")
        for points in (
            (7, 15, 25, 15, 25, 23, 24, 25, 8, 25, 7, 23, 7, 15),
            (7, 15, 6, 11, 7, 10, 22, 6, 23, 7, 24, 10, 7, 15),
            (11, 9, 14, 13),
            (17, 8, 20, 11),
        ):
            mark.create_line(
                *(v * unit for v in points), width=2 * unit, fill=PAPER, joinstyle="round", capstyle="round"
            )
        return mark

    def panel(self, parent, row: int) -> ttk.Frame:
        frame = tk.Frame(parent, background=PAPER, highlightbackground=LINE, highlightthickness=1)
        frame.grid(row=row, column=0, sticky="nsew", pady=(self.gap, 0))
        content = ttk.Frame(frame, padding=(self.px(16), self.gap))
        content.pack(fill="both", expand=True)
        return content

    def reader(self, parent, height: int, *, log: bool = False) -> tk.Text:
        """A selectable, scrollable readout with no editable appearance."""
        parent.columnconfigure(0, weight=1)
        parent.rowconfigure(0, weight=1)
        text = tk.Text(
            parent,
            height=height,
            width=1,
            wrap="none" if log else "word",
            state="disabled",
            font=self.mono if log else self.body,
            borderwidth=0,
            foreground=INK,
            background=PAPER,
            selectbackground=ACCENT,
            selectforeground=PAPER,
            spacing3=self.px(3),
            highlightthickness=1,
            highlightbackground=PAPER,
            highlightcolor=ACCENT,
            padx=2,
            pady=2,
        )
        text.grid(row=0, column=0, sticky="nsew")
        scroll = ttk.Scrollbar(parent, orient="vertical", command=text.yview)
        scroll.grid(row=0, column=1, sticky="ns")

        def show_thumb(bar, first, last):
            bar.set(first, last)
            if float(first) <= 0 and float(last) >= 1:
                bar.grid_remove()
            else:
                bar.grid()

        text.configure(yscrollcommand=lambda first, last: show_thumb(scroll, first, last))
        if log:
            horizontal = ttk.Scrollbar(parent, orient="horizontal", command=text.xview)
            horizontal.grid(row=1, column=0, sticky="ew")
            text.configure(xscrollcommand=lambda first, last: show_thumb(horizontal, first, last))
        return text
