"""Photo -> anime/illustration style.

ComfyUI (local, 127.0.0.1:8188) img2img with the installed anime SDXL checkpoint
(NoobAI-XL v-pred) when it is reachable; otherwise a Pillow filter
(smooth + posterize + ink edges). The pipeline never starts ComfyUI itself.
"""
import io
import json
import os
import random
import time
import urllib.error
import urllib.parse
import urllib.request
import uuid

from PIL import Image, ImageEnhance, ImageFilter, ImageOps

COMFY_URL = os.environ.get('COMFYUI_URL', 'http://127.0.0.1:8188')
CHECKPOINT = os.environ.get('POSTS_COMFY_CKPT', 'NoobAI-XL-Vpred-v1.0.safetensors')
SIZE = (896, 1152)  # SDXL bucket close to 3:4
POSITIVE = ('masterpiece, best quality, newest, absurdres, highres, anime background, anime screencap, '
            'scenery, no humans, painterly illustration, soft light, vivid colors, detailed sky, clean lines, {extra}')
NEGATIVE = ('worst quality, low quality, lowres, jpeg artifacts, blurry, text, watermark, signature, logo, '
            'people, person, 1girl, 1boy, crowd, deformed, photo, realistic')


class ComfyUnavailable(Exception):
    pass


def _req(method, path, data=None, headers=None, timeout=30, base=None):
    req = urllib.request.Request((base or COMFY_URL) + path, data=data, headers=headers or {}, method=method)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return r.read()
    except (urllib.error.URLError, OSError) as e:
        raise ComfyUnavailable(f'{path}: {e}') from e


def checkpoints(base=None):
    data = json.loads(_req('GET', '/object_info/CheckpointLoaderSimple', timeout=10, base=base))
    return data['CheckpointLoaderSimple']['input']['required']['ckpt_name'][0]


def upload(img, name, base=None):
    buf = io.BytesIO()
    img.save(buf, 'PNG')
    boundary = uuid.uuid4().hex
    body = (f'--{boundary}\r\nContent-Disposition: form-data; name="image"; filename="{name}"\r\n'
            f'Content-Type: image/png\r\n\r\n').encode() + buf.getvalue() + \
           f'\r\n--{boundary}\r\nContent-Disposition: form-data; name="overwrite"\r\n\r\ntrue\r\n--{boundary}--\r\n'.encode()
    out = json.loads(_req('POST', '/upload/image', body, {'Content-Type': f'multipart/form-data; boundary={boundary}'}, base=base))
    return out['name']


def graph(image_name, seed, extra='', denoise=0.55, steps=28):
    return {
        '1': {'class_type': 'CheckpointLoaderSimple', 'inputs': {'ckpt_name': CHECKPOINT}},
        '2': {'class_type': 'ModelSamplingDiscrete', 'inputs': {'model': ['1', 0], 'sampling': 'v_prediction', 'zsnr': True}},
        '3': {'class_type': 'RescaleCFG', 'inputs': {'model': ['2', 0], 'multiplier': 0.7}},
        '4': {'class_type': 'CLIPTextEncode', 'inputs': {'clip': ['1', 1], 'text': POSITIVE.format(extra=extra)}},
        '5': {'class_type': 'CLIPTextEncode', 'inputs': {'clip': ['1', 1], 'text': NEGATIVE}},
        '6': {'class_type': 'LoadImage', 'inputs': {'image': image_name}},
        '7': {'class_type': 'VAEEncode', 'inputs': {'pixels': ['6', 0], 'vae': ['1', 2]}},
        '8': {'class_type': 'KSampler', 'inputs': {'model': ['3', 0], 'seed': seed, 'steps': steps, 'cfg': 4.5,
                                                   'sampler_name': 'euler', 'scheduler': 'normal',
                                                   'positive': ['4', 0], 'negative': ['5', 0],
                                                   'latent_image': ['7', 0], 'denoise': denoise}},
        '9': {'class_type': 'VAEDecode', 'inputs': {'samples': ['8', 0], 'vae': ['1', 2]}},
        '10': {'class_type': 'SaveImage', 'inputs': {'images': ['9', 0], 'filename_prefix': 'uc_posts/styled'}},
    }


def comfy(img, seed, extra='', base=None, timeout=300, poll=1.5, sleep=time.sleep):
    if CHECKPOINT not in checkpoints(base):
        raise ComfyUnavailable(f'checkpoint {CHECKPOINT} not installed')
    from .cards import cover_crop
    src = cover_crop(img.convert('RGB'), SIZE)
    name = upload(src, f'uc_posts_{uuid.uuid4().hex[:8]}.png', base)
    body = json.dumps({'prompt': graph(name, seed, extra), 'client_id': 'uc-posts'}).encode()
    pid = json.loads(_req('POST', '/prompt', body, {'Content-Type': 'application/json'}, base=base))['prompt_id']
    deadline = time.monotonic() + timeout
    while time.monotonic() < deadline:
        hist = json.loads(_req('GET', f'/history/{pid}', base=base)).get(pid)
        if hist:
            status = hist.get('status', {})
            if status.get('status_str') == 'error':
                raise ComfyUnavailable('prompt failed: ' + json.dumps(status.get('messages', []))[:300])
            for out in hist.get('outputs', {}).values():
                for im in out.get('images', []):
                    q = urllib.parse.urlencode({'filename': im['filename'], 'subfolder': im.get('subfolder', ''),
                                                'type': im.get('type', 'output')})
                    return Image.open(io.BytesIO(_req('GET', '/view?' + q, base=base))).convert('RGB')
        sleep(poll)
    raise ComfyUnavailable('timed out')


def pillow(img, seed=0):
    """Cheap illustration look: flatten tones, posterize, boost colour, draw soft ink edges."""
    rng = random.Random(seed)
    base = img.convert('RGB')
    base.thumbnail((1400, 1400))
    flat = base.filter(ImageFilter.MedianFilter(5)).filter(ImageFilter.SMOOTH_MORE)
    flat = flat.quantize(colors=rng.choice([20, 24, 28]), method=Image.Quantize.MEDIANCUT).convert('RGB')
    flat = ImageEnhance.Color(flat).enhance(1.35)
    flat = ImageEnhance.Brightness(flat).enhance(1.06)
    edges = base.convert('L').filter(ImageFilter.FIND_EDGES).filter(ImageFilter.MaxFilter(3))
    edges = ImageOps.invert(edges.point(lambda v: 255 if v > 38 else 0)).filter(ImageFilter.GaussianBlur(0.6))
    ink = Image.new('RGB', flat.size, (40, 36, 48))
    return Image.composite(flat, ink, edges)


def stylize(img, seed=0, extra='', use_comfy=True):
    """(image, info) — ComfyUI first, Pillow fallback with the reason recorded."""
    if use_comfy:
        try:
            return comfy(img, seed, extra), {'method': 'comfyui', 'checkpoint': CHECKPOINT, 'seed': seed}
        except (ComfyUnavailable, KeyError, ValueError) as e:
            return pillow(img, seed), {'method': 'pillow', 'fallback_reason': str(e)[:200]}
    return pillow(img, seed), {'method': 'pillow', 'fallback_reason': 'comfyui disabled'}
