#!/usr/bin/env python3
"""
Run a GStreamer pipeline embedded in an existing Win32 HWND.

gst-launch cannot set GstVideoOverlay window handles on modern GStreamer
(d3d11videosink / d3dvideosink have no hwnd= property). This helper uses the
C API: gst_video_overlay_set_window_handle() before PLAYING.
"""
from __future__ import annotations

import ctypes
import os
import signal
import sys
from typing import Optional

SINK_NAME = b"ardudeckvideosink"
GST_STATE_NULL = 1
GST_STATE_PLAYING = 4
GST_MESSAGE_ERROR = 2
GST_MESSAGE_EOS = 4

BusPoll = ctypes.CFUNCTYPE(ctypes.c_bool, ctypes.c_void_p)


def find_gst_root() -> Optional[str]:
    for key, val in os.environ.items():
        if key.upper().startswith("GSTREAMER_1_0_ROOT_") and val and os.path.isdir(val):
            return val
    for path in (
        r"C:\Program Files\gstreamer\1.0\mingw_x86_64",
        r"C:\Program Files\gstreamer\1.0\msvc_x86_64",
        r"C:\gstreamer\1.0\mingw_x86_64",
        r"C:\gstreamer\1.0\msvc_x86_64",
    ):
        if os.path.isdir(path):
            return path
    return None


def setup_gst_path(root: str) -> None:
    bin_dir = os.path.join(root, "bin")
    os.environ["PATH"] = bin_dir + os.pathsep + os.environ.get("PATH", "")
    if hasattr(os, "add_dll_directory"):
        os.add_dll_directory(bin_dir)


def gerror_message(error_ptr: ctypes.c_void_p, glib) -> str:
    if not error_ptr:
        return "unknown error"
    msg = glib.g_error_get_message(error_ptr)
    return msg.decode("utf-8", errors="replace") if msg else "unknown error"


def main() -> int:
    if len(sys.argv) < 3:
        print("Usage: gst_video_embed.py <hwnd> <pipeline...>", file=sys.stderr)
        return 1

    try:
        hwnd = int(sys.argv[1])
    except ValueError:
        print(f"Invalid HWND: {sys.argv[1]!r}", file=sys.stderr)
        return 1

    pipeline_str = " ".join(sys.argv[2:]).strip()
    if not pipeline_str:
        print("Empty pipeline", file=sys.stderr)
        return 1

    root = find_gst_root()
    if not root:
        print("GStreamer installation not found", file=sys.stderr)
        return 1

    setup_gst_path(root)

    glib = ctypes.CDLL("libglib-2.0-0.dll")
    gst = ctypes.CDLL("libgstreamer-1.0-0.dll")
    gstvideo = ctypes.CDLL("libgstvideo-1.0-0.dll")

    c_ptr = ctypes.c_void_p
    glib.g_main_loop_new.argtypes = [c_ptr, ctypes.c_int]
    glib.g_main_loop_new.restype = c_ptr
    glib.g_main_loop_run.argtypes = [c_ptr]
    glib.g_main_loop_run.restype = None
    glib.g_main_loop_quit.argtypes = [c_ptr]
    glib.g_main_loop_quit.restype = None
    glib.g_timeout_add.argtypes = [ctypes.c_uint, BusPoll, c_ptr]
    glib.g_timeout_add.restype = ctypes.c_uint

    gst.gst_element_get_bus.argtypes = [c_ptr]
    gst.gst_element_get_bus.restype = c_ptr
    gst.gst_element_set_state.argtypes = [c_ptr, ctypes.c_int]
    gst.gst_element_set_state.restype = ctypes.c_int
    gst.gst_bin_get_by_name.argtypes = [c_ptr, ctypes.c_char_p]
    gst.gst_bin_get_by_name.restype = c_ptr
    gst.gst_bus_timed_pop_filtered.argtypes = [c_ptr, ctypes.c_int64, ctypes.c_int]
    gst.gst_bus_timed_pop_filtered.restype = c_ptr
    gst.gst_message_get_type.argtypes = [c_ptr]
    gst.gst_message_get_type.restype = ctypes.c_int

    argc = ctypes.c_int(0)
    argv = ctypes.POINTER(ctypes.c_char_p)()
    gst.gst_init(ctypes.byref(argc), ctypes.byref(argv))

    error = ctypes.c_void_p()
    gst.gst_parse_launch.argtypes = [ctypes.c_char_p, ctypes.POINTER(ctypes.c_void_p)]
    gst.gst_parse_launch.restype = ctypes.c_void_p

    pipeline = gst.gst_parse_launch(pipeline_str.encode("utf-8"), ctypes.byref(error))
    if not pipeline:
        print(f"Pipeline parse error: {gerror_message(error, glib)}", file=sys.stderr)
        if error:
            glib.g_error_free(error)
        return 1

    sink = gst.gst_bin_get_by_name(pipeline, SINK_NAME)
    if not sink:
        print(
            f'Sink "{SINK_NAME.decode()}" not found — pipeline must end with '
            f"name={SINK_NAME.decode()}",
            file=sys.stderr,
        )
        return 1

    gstvideo.gst_video_overlay_set_window_handle.argtypes = [c_ptr, ctypes.c_uint64]
    gstvideo.gst_video_overlay_set_window_handle.restype = None
    gstvideo.gst_video_overlay_set_window_handle(sink, ctypes.c_uint64(hwnd))

    ret = gst.gst_element_set_state(pipeline, GST_STATE_PLAYING)
    if ret == 0:
        print("Failed to set pipeline to PLAYING", file=sys.stderr)
        return 1

    loop_holder: dict[str, ctypes.c_void_p] = {}

    def shutdown(*_args):
        gst.gst_element_set_state(pipeline, GST_STATE_NULL)
        loop_ptr = loop_holder.get("loop")
        if loop_ptr:
            glib.g_main_loop_quit(loop_ptr)

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    loop = glib.g_main_loop_new(None, False)
    loop_holder["loop"] = loop
    bus = gst.gst_element_get_bus(pipeline)

    @BusPoll
    def bus_poll(_user_data):
        msg = gst.gst_bus_timed_pop_filtered(bus, 0, GST_MESSAGE_ERROR | GST_MESSAGE_EOS)
        if msg:
            msg_type = gst.gst_message_get_type(msg)
            if msg_type == GST_MESSAGE_ERROR:
                print("GStreamer pipeline error", file=sys.stderr)
            shutdown()
            return False
        return True

    glib.g_timeout_add(200, bus_poll, None)
    glib.g_main_loop_run(loop)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
