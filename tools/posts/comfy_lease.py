"""Use ComfyUI for one scenery draft without hurting DeepSeek.

DeepSeek (sglang) shares the GPU and normally holds ~82 of 85 GB. ComfyUI is
started only when it is down AND nvidia-smi reports enough free memory for the
SDXL checkpoint, and it is stopped again right after the draft. Otherwise the
draft uses the Pillow filter. A ComfyUI that was already running is left alone.
"""
import os
import subprocess
import time
import urllib.request

UNIT = 'comfyui.service'
NEED_MIB = int(os.environ.get('POSTS_COMFY_MIN_FREE_MIB', '14000'))
AUTOSTART = os.environ.get('POSTS_COMFY_AUTOSTART', '1') != '0'


def reachable(url=None, timeout=3):
    from .stylize import COMFY_URL
    try:
        with urllib.request.urlopen((url or COMFY_URL) + '/system_stats', timeout=timeout):
            return True
    except OSError:
        return False


def free_vram_mib(run=subprocess.run):
    """Smallest free memory over the GPUs, or None when nvidia-smi is unusable."""
    try:
        out = run(['nvidia-smi', '--query-gpu=memory.free', '--format=csv,noheader,nounits'],
                  capture_output=True, text=True, timeout=15, check=False).stdout
        values = [int(v) for v in out.split() if v.strip().isdigit()]
        return min(values) if values else None
    except (OSError, subprocess.SubprocessError, ValueError):
        return None


def systemctl(action, run=subprocess.run):
    try:
        return run(['systemctl', '--user', action, UNIT], capture_output=True, text=True,
                   timeout=60, check=False).returncode == 0
    except (OSError, subprocess.SubprocessError):
        return False


class ComfyLease:
    def __init__(self, autostart=None, need_mib=None, is_up=reachable, free=free_vram_mib, ctl=systemctl,
                 wait_s=150, sleep=time.sleep, log=print):
        self.autostart = AUTOSTART if autostart is None else autostart
        self.need = NEED_MIB if need_mib is None else need_mib
        self.is_up, self.free, self.ctl, self.wait_s, self.sleep, self.log = is_up, free, ctl, wait_s, sleep, log
        self.started = False
        self.reason = None

    def __enter__(self):
        """True when ComfyUI can be used for this draft."""
        self.started = False
        if self.is_up():
            self.reason = 'already running'
            return True
        if not self.autostart:
            self.reason = 'down, autostart off'
            return False
        free = self.free()
        if free is None or free < self.need:
            self.reason = f'down, GPU free {free} MiB < {self.need} (DeepSeek kept safe)'
            self.log(f'comfyui: {self.reason}; using Pillow')
            return False
        if not self.ctl('start'):
            self.reason = 'systemctl start failed'
            return False
        self.started = True
        deadline = time.monotonic() + self.wait_s
        while time.monotonic() < deadline:
            if self.is_up():
                self.reason = f'started (GPU free {free} MiB)'
                self.log(f'comfyui: {self.reason}')
                return True
            self.sleep(3)
        self.reason = 'started but never answered'
        self.__exit__(None, None, None)
        return False

    def __exit__(self, *exc):
        if self.started:
            self.ctl('stop')
            self.started = False
            self.log('comfyui: stopped again')
        return False
