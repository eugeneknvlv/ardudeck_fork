#!/usr/bin/env python3
"""
Run a GStreamer pipeline with appsink and stream BGRA frames to stdout.

Stdout protocol (repeat):
  b"GFRM" + uint32_le(width) + uint32_le(height) + width*height*4 bytes BGRA

Logs go to stderr. Used by the Electron main process for canvas rendering.
"""
from __future__ import annotations

import ctypes
import os
import re
import signal
import struct
import sys
from typing import Optional

DEFAULT_SINK_NAME = b"outsink"
FRAME_MAGIC = b"GFRM"
GST_STATE_NULL = 1
GST_STATE_PLAYING = 4
GST_MAP_READ = 1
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


def configure_stdout_binary() -> None:
    if sys.platform != "win32":
        return
    import msvcrt  # noqa: PLC0415

    msvcrt.setmode(sys.stdout.fileno(), os.O_BINARY)


def gerror_message(error_ptr: ctypes.c_void_p, glib) -> str:
    if not error_ptr:
        return "unknown error"
    msg = glib.g_error_get_message(error_ptr)
    return msg.decode("utf-8", errors="replace") if msg else "unknown error"


def appsink_name_from_pipeline(pipeline_str: str) -> bytes:
    match = re.search(r"\bappsink\b[^!]*\bname\s*=\s*(\w+)", pipeline_str, re.IGNORECASE)
    if match:
        return match.group(1).encode("ascii", errors="ignore")
    return DEFAULT_SINK_NAME


class GstMapInfo(ctypes.Structure):
    _fields_ = [
        ("memory", ctypes.c_void_p),
        ("flags", ctypes.c_int),
        ("data", ctypes.c_void_p),
        ("size", ctypes.c_size_t),
        ("maxsize", ctypes.c_size_t),
    ]


def main() -> int:
    if len(sys.argv) < 2:
        print("Usage: gst_video_appsink.py <pipeline...>", file=sys.stderr)
        return 1

    pipeline_str = " ".join(sys.argv[1:]).strip()
    if not pipeline_str:
        print("Empty pipeline", file=sys.stderr)
        return 1

    root = find_gst_root()
    if not root:
        print("GStreamer installation not found", file=sys.stderr)
        return 1

    setup_gst_path(root)
    configure_stdout_binary()

    glib = ctypes.CDLL("libglib-2.0-0.dll")
    gst = ctypes.CDLL("libgstreamer-1.0-0.dll")
    gstapp = ctypes.CDLL("libgstapp-1.0-0.dll")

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
    gst.gst_message_parse_error.argtypes = [c_ptr, ctypes.POINTER(c_ptr), ctypes.POINTER(c_ptr)]
    gst.gst_message_parse_error.restype = ctypes.c_bool
    gst.gst_sample_get_caps.argtypes = [c_ptr]
    gst.gst_sample_get_caps.restype = c_ptr
    gst.gst_sample_get_buffer.argtypes = [c_ptr]
    gst.gst_sample_get_buffer.restype = c_ptr
    gst.gst_sample_unref.argtypes = [c_ptr]
    gst.gst_sample_unref.restype = None
    gst.gst_caps_get_structure.argtypes = [c_ptr, ctypes.c_int]
    gst.gst_caps_get_structure.restype = c_ptr
    gst.gst_structure_get_int.argtypes = [c_ptr, ctypes.c_char_p, ctypes.POINTER(ctypes.c_int)]
    gst.gst_structure_get_int.restype = ctypes.c_bool
    gst.gst_buffer_map.argtypes = [c_ptr, ctypes.POINTER(GstMapInfo), ctypes.c_int]
    gst.gst_buffer_map.restype = ctypes.c_bool
    gst.gst_buffer_unmap.argtypes = [c_ptr, ctypes.POINTER(GstMapInfo)]
    gst.gst_buffer_unmap.restype = None

    gstapp.gst_app_sink_try_pull_sample.argtypes = [c_ptr, ctypes.c_uint64]
    gstapp.gst_app_sink_try_pull_sample.restype = c_ptr
    gstapp.gst_app_sink_set_drop.argtypes = [c_ptr, ctypes.c_bool]
    gstapp.gst_app_sink_set_drop.restype = None
    gstapp.gst_app_sink_set_max_buffers.argtypes = [c_ptr, ctypes.c_uint]
    gstapp.gst_app_sink_set_max_buffers.restype = None
    gstapp.gst_app_sink_is_eos.argtypes = [c_ptr]
    gstapp.gst_app_sink_is_eos.restype = ctypes.c_bool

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

    sink_name = appsink_name_from_pipeline(pipeline_str)
    appsink = gst.gst_bin_get_by_name(pipeline, sink_name)
    if not appsink:
        print(
            f'appsink "{sink_name.decode()}" not found — end the pipeline with '
            f"`appsink name={sink_name.decode()}` or any `appsink name=...`",
            file=sys.stderr,
        )
        return 1

    gstapp.gst_app_sink_set_drop(appsink, True)
    gstapp.gst_app_sink_set_max_buffers(appsink, 1)

    ret = gst.gst_element_set_state(pipeline, GST_STATE_PLAYING)
    if ret == 0:
        print("Failed to set pipeline to PLAYING", file=sys.stderr)
        return 1

    loop_holder: dict[str, ctypes.c_void_p] = {}
    running = {"value": True}
    frames_emitted = {"count": 0}
    exit_status = {"code": 0}
    reconnects = {"count": 0}

    def shutdown(*_args):
        running["value"] = False
        gst.gst_element_set_state(pipeline, GST_STATE_NULL)
        loop_ptr = loop_holder.get("loop")
        if loop_ptr:
            glib.g_main_loop_quit(loop_ptr)

    def restart_pipeline(reason: str) -> None:
        """Live pipelines drop (RTSP EOS, 'stream is over', etc.) — restart like Mission Planner."""
        if not running["value"]:
            return
        reconnects["count"] += 1
        attempt = reconnects["count"]
        if attempt == 1:
            print(f"Stream interrupted ({reason}), reconnecting…", file=sys.stderr)
        elif attempt % 20 == 0:
            print(f"Still reconnecting ({reason}), attempt {attempt}…", file=sys.stderr)
        gst.gst_element_set_state(pipeline, GST_STATE_NULL)
        gst.gst_element_set_state(pipeline, GST_STATE_PLAYING)

    signal.signal(signal.SIGINT, shutdown)
    signal.signal(signal.SIGTERM, shutdown)

    loop = glib.g_main_loop_new(None, False)
    loop_holder["loop"] = loop
    bus = gst.gst_element_get_bus(pipeline)

    width = ctypes.c_int()
    height = ctypes.c_int()

    @BusPoll
    def pump_frames(_user_data):
        if not running["value"]:
            return False

        msg = gst.gst_bus_timed_pop_filtered(bus, 0, GST_MESSAGE_ERROR | GST_MESSAGE_EOS)
        if msg:
            msg_type = gst.gst_message_get_type(msg)
            reason = "end of stream"
            if msg_type == GST_MESSAGE_ERROR:
                gerr = c_ptr()
                gdebug = c_ptr()
                reason = "pipeline error"
                if gst.gst_message_parse_error(msg, ctypes.byref(gerr), ctypes.byref(gdebug)):
                    reason = gerror_message(gerr, glib)
                    print(reason, file=sys.stderr)
                    if gdebug:
                        debug_text = ctypes.cast(gdebug, ctypes.c_char_p).value
                        if debug_text:
                            print(debug_text.decode("utf-8", errors="replace"), file=sys.stderr)
                else:
                    reason = "GStreamer pipeline error"
                    print(reason, file=sys.stderr)
            restart_pipeline(reason)
            return True

        if gstapp.gst_app_sink_is_eos(appsink):
            restart_pipeline("appsink eos")
            return True

        sample = gstapp.gst_app_sink_try_pull_sample(appsink, 0)
        if not sample:
            return True

        caps = gst.gst_sample_get_caps(sample)
        structure = gst.gst_caps_get_structure(caps, 0)
        if not gst.gst_structure_get_int(structure, b"width", ctypes.byref(width)) or not gst.gst_structure_get_int(
            structure, b"height", ctypes.byref(height)
        ):
            gst.gst_sample_unref(sample)
            return True

        w = width.value
        h = height.value
        payload = w * h * 4
        buffer = gst.gst_sample_get_buffer(sample)
        info = GstMapInfo()
        if buffer and gst.gst_buffer_map(buffer, ctypes.byref(info), GST_MAP_READ) and info.data and info.size >= payload:
            header = FRAME_MAGIC + struct.pack("<II", w, h)
            sys.stdout.buffer.write(header)
            sys.stdout.buffer.write((ctypes.c_ubyte * payload).from_address(info.data))
            sys.stdout.buffer.flush()
            frames_emitted["count"] += 1
            gst.gst_buffer_unmap(buffer, ctypes.byref(info))

        gst.gst_sample_unref(sample)
        return True

    glib.g_timeout_add(5, pump_frames, None)
    glib.g_main_loop_run(loop)
    return exit_status["code"]


if __name__ == "__main__":
    raise SystemExit(main())
