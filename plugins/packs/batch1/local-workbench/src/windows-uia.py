"""C-only Windows UIA worker. One JSON request on stdin, one JSON result.

The operator supplies grants out of band; this is not an untrusted RPC endpoint.
No host registration, arbitrary commands, elevation, credential extraction or global hooks.
"""
import ctypes
import json
import os
from pathlib import Path
import sys
from ctypes import wintypes


def fail(code, message):
    raise RuntimeError(code + ": " + message)


def available():
    if sys.platform != "win32":
        fail("PLATFORM_UNAVAILABLE", "Windows interactive desktop required")
    try:
        import pywinauto
    except ImportError:
        fail("DEPENDENCY_MISSING", "Install the pinned Windows requirements explicitly")
    ctypes.windll.user32.OpenInputDesktop.restype = ctypes.c_void_p
    ctypes.windll.user32.CloseDesktop.argtypes = [ctypes.c_void_p]
    handle = ctypes.windll.user32.OpenInputDesktop(0, False, 0x0100)
    if not handle:
        fail("DESKTOP_UNAVAILABLE", "No accessible interactive desktop; do not elevate")
    try:
        name = ctypes.create_unicode_buffer(256)
        needed = ctypes.c_ulong()
        ctypes.windll.user32.GetUserObjectInformationW.argtypes = [ctypes.c_void_p, ctypes.c_int, ctypes.c_void_p, ctypes.c_ulong, ctypes.POINTER(ctypes.c_ulong)]
        if not ctypes.windll.user32.GetUserObjectInformationW(handle, 2, name, ctypes.sizeof(name), ctypes.byref(needed)) or name.value.lower() != "default":
            fail("DESKTOP_UNAVAILABLE", "Secure/lock/UAC desktop is unavailable")
    finally:
        ctypes.windll.user32.CloseDesktop(handle)
    if not ctypes.windll.user32.GetForegroundWindow():
        fail("DESKTOP_UNAVAILABLE", "No visible interactive desktop")
    return pywinauto


def perform(request):
    action, grants = request.get("action"), request.get("grants", {})
    if action not in grants.get("actions", []):
        fail("AUTHORIZATION_DENIED", "Action not explicitly granted")
    if action not in {"windows", "tree", "focus", "close", "click", "type_text", "screenshot"}:
        fail("UNSUPPORTED_ACTION", "No arbitrary keyboard, scripts or shell actions")
    pids = grants.get("pids", [])
    if not pids or any(type(pid) is not int or pid <= 0 for pid in pids):
        fail("AUTHORIZATION_DENIED", "Explicit authorized process IDs required")
    available()
    process_times = grants.get("processTimes")
    if process_times is not None:
        if not isinstance(process_times, dict):
            fail("AUTHORIZATION_DENIED", "Process identity grant is invalid")
        kernel = ctypes.windll.kernel32
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        kernel.GetProcessTimes.argtypes = [wintypes.HANDLE, *([ctypes.POINTER(wintypes.FILETIME)] * 4)]
        kernel.GetProcessTimes.restype = wintypes.BOOL
        for pid in pids:
            process = kernel.OpenProcess(0x1000, False, pid)
            if not process:
                fail("AUTHORIZATION_DENIED", "Authorized process no longer exists")
            try:
                created, exited, kernel_time, user_time = (wintypes.FILETIME() for _ in range(4))
                if not kernel.GetProcessTimes(process, ctypes.byref(created), ctypes.byref(exited), ctypes.byref(kernel_time), ctypes.byref(user_time)):
                    fail("AUTHORIZATION_DENIED", "Cannot verify process identity")
                ticks = str((created.dwHighDateTime << 32) | created.dwLowDateTime)
                if process_times.get(str(pid)) != ticks:
                    fail("AUTHORIZATION_DENIED", "Process start identity changed; obtain a fresh owner grant")
            finally:
                kernel.CloseHandle(process)
    from pywinauto import Desktop
    desktop = Desktop(backend="uia")
    if action == "windows":
        return {"windows": [{"handle": w.handle, "pid": w.process_id(), "title": w.window_text()[:300]}
                            for w in desktop.windows() if w.process_id() in pids and w.is_visible()][:80]}
    handle = request.get("handle")
    if type(handle) is not int or handle <= 0:
        fail("INVALID_HANDLE", "Explicit window handle required")
    window = desktop.window(handle=handle).wrapper_object()
    if window.process_id() not in pids or not window.is_visible():
        fail("AUTHORIZATION_DENIED", "Target must belong to an authorized visible process")
    def password(control):
        return bool(control.element_info.element.CurrentIsPassword)
    controls = [window] + window.descendants(depth=5)[:199]
    if action == "tree":
        return {"controls": [{"index": i, "type": c.element_info.control_type,
                              "name": "[password control]" if password(c) else c.window_text()[:300]}
                             for i, c in enumerate(controls)]}
    index = request.get("index", 0)
    if type(index) is not int or not 0 <= index < len(controls):
        fail("INVALID_CONTROL", "Control index out of range; refresh tree")
    control = controls[index]
    if control.process_id() not in pids or not control.is_visible() or not control.is_enabled() or password(control):
        fail("AUTHORIZATION_DENIED", "Hidden, disabled or password controls are unavailable")
    if action == "focus":
        control.set_focus()
    elif action == "close":
        if index != 0:
            fail("INVALID_CONTROL", "Close requires the top-level authorized window")
        window.close()
    elif action == "click":
        control.click_input()
    elif action == "type_text":
        text = request.get("text")
        if not isinstance(text, str) or len(text) > 4096:
            fail("INVALID_TEXT", "Text must be a bounded string")
        if control.element_info.control_type != "Edit":
            fail("UNSUPPORTED_CONTROL", "Only UIA Edit controls support literal text")
        control.set_edit_text(text)
    elif action == "screenshot":
        # Capture only the granted control, never the entire desktop.
        root_value = grants.get("outputRoot")
        if not isinstance(root_value, str) or not Path(root_value).is_absolute():
            fail("AUTHORIZATION_DENIED", "Explicit absolute screenshot output root required")
        root = Path(root_value).resolve(strict=True)
        rel = request.get("output", "")
        if not rel or Path(rel).is_absolute() or ".." in Path(rel).parts or ":" in rel:
            fail("AUTHORIZATION_DENIED", "Relative PNG destination required")
        target = root / rel
        if target.suffix.lower() != ".png" or not target.parent.resolve(strict=True).is_relative_to(root):
            fail("AUTHORIZATION_DENIED", "Screenshot must stay within authorized output root")
        if any((root / Path(*Path(rel).parts[:i])).is_symlink() or (root / Path(*Path(rel).parts[:i])).is_junction() for i in range(1, len(Path(rel).parts) + 1)):
            fail("AUTHORIZATION_DENIED", "Links are unavailable")
        try:
            with target.open("xb") as stream:
                control.capture_as_image().save(stream, format="PNG")
        except ImportError:
            fail("DEPENDENCY_MISSING", "Pinned Pillow required for screenshots")
        return {"path": str(target), "attachmentRegistered": False}
    return {"performed": action, "pid": window.process_id(), "handle": handle}


if __name__ == "__main__":
    try:
        line = sys.stdin.buffer.read(65537)
        if len(line) > 65536:
            fail("REQUEST_LIMIT", "Request exceeds 64 KiB")
        result = perform(json.loads(line))
        print(json.dumps({"ok": True, "data": result}, ensure_ascii=False))
    except Exception as error:
        code, _, detail = str(error).partition(":")
        if not code.replace("_", "").isupper():
            code, detail = "UIA_FAILED", "UIA operation failed; refresh the authorized test window"
        print(json.dumps({"ok": False, "error": {"code": code, "message": detail.strip()}}, ensure_ascii=False))
        sys.exit(1)
