"""Pillow renderers: a plain quote card, and a quote panel over a (stylized) photo."""
import functools
import random
import subprocess

from PIL import Image, ImageDraw, ImageFilter, ImageFont

W, H = 1080, 1440  # XHS 3:4
NO_LINE_START = set('，。！？、；：」』）》〉”’…—,.!?;:)]%·~')
NO_LINE_END = set('「『（《〈“‘([')


@functools.lru_cache(maxsize=None)
def font_file(family, style):
    """(path, ttc index) for a fontconfig family/style; ValueError if missing."""
    out = subprocess.run(['fc-match', '-f', '%{file}\n%{index}\n%{family}', f'{family}:style={style}'],
                         capture_output=True, text=True, check=False).stdout.split('\n')
    if len(out) < 3 or family.split()[0] not in out[2]:
        raise ValueError(f'font not found: {family} {style}')
    return out[0], int(out[1] or 0)


def load_font(spec, size):
    path, index = font_file(spec['family'], spec.get('style', 'Regular'))
    return ImageFont.truetype(path, size, index=index)


def hex_rgb(h):
    h = h.lstrip('#')
    return tuple(int(h[i:i + 2], 16) for i in (0, 2, 4))


def wrap(text, font, width):
    """CJK line breaking by measured width, keeping closing punctuation off line starts."""
    lines, line = [], ''
    for ch in text:
        if ch == '\n':
            lines.append(line)
            line = ''
            continue
        if line and font.getlength(line + ch) > width and ch not in NO_LINE_START:
            if line[-1] in NO_LINE_END:  # don't strand an opening bracket
                lines.append(line[:-1])
                line = line[-1] + ch
            else:
                lines.append(line)
                line = ch
        else:
            line += ch
    if line:
        lines.append(line)
    return lines


def fit(text, spec, width, max_lines, sizes=range(84, 39, -4)):
    for size in sizes:
        f = load_font(spec, size)
        lines = wrap(text, f, width)
        if len(lines) <= max_lines:
            return f, lines
    return f, lines


def gradient(size, top, bottom):
    w, h = size
    a, b = hex_rgb(top), hex_rgb(bottom)
    col = Image.new('RGB', (1, h))
    for y in range(h):
        t = y / max(1, h - 1)
        col.putpixel((0, y), tuple(int(a[i] + (b[i] - a[i]) * t) for i in range(3)))
    return col.resize((w, h))


def grain(img, seed=0):
    """A faint paper texture so the card does not look like a flat export."""
    rng = random.Random(seed)
    small = Image.new('L', (img.width // 3, img.height // 3))
    small.putdata([128 + rng.randint(-40, 40) for _ in range(small.width * small.height)])
    noise = small.resize(img.size).convert('RGB')
    return Image.blend(img, noise, 0.035)


def ink_box(ch, font):
    size = int(font.size * 1.6)
    probe = Image.new('L', (size, size))
    ImageDraw.Draw(probe).text((0, 0), ch, font=font, fill=255)
    return probe.getbbox() or (0, 0, font.size, font.size)


def draw_lines(draw, lines, font, x, y, width, fill, align, spacing=1.55):
    step = int(font.size * spacing)
    for i, line in enumerate(lines):
        lx = x if align == 'left' else x + (width - font.getlength(line)) / 2
        draw.text((lx, y + i * step), line, font=font, fill=fill)
    return y + len(lines) * step


def render_card(quote, persona, footer, out_path, seed=0):
    c = persona['card']
    img = grain(gradient((W, H), *c['bg']), seed=seed)
    d = ImageDraw.Draw(img)
    margin = 120
    width = W - 2 * margin
    f, lines = fit(quote, c['font'], width, 7)
    step = int(f.size * 1.55)
    block = len(lines) * step
    y0 = max(260, (H - block) // 2 - 40)
    accent = hex_rgb(c['accent'])
    mark = load_font(c['font'], 160)
    left, _, right, bottom = ink_box('“', mark)  # CJK quotes sit inside a full-width cell
    mx = margin - left if c.get('align') == 'left' else (W - (right - left)) / 2 - left
    d.text((mx, y0 - 40 - bottom), '“', font=mark, fill=accent)
    draw_lines(d, lines, f, margin, y0, width, hex_rgb(c['fg']), c.get('align', 'left'))
    small = load_font(c['small_font'], 30)
    bar_y = H - 210
    if c.get('align') == 'left':
        d.rectangle([margin, bar_y, margin + 64, bar_y + 4], fill=accent)
        d.text((margin, bar_y + 26), footer, font=small, fill=hex_rgb(c['fg']))
    else:
        d.rectangle([(W - 64) // 2, bar_y, (W + 64) // 2, bar_y + 4], fill=accent)
        d.text(((W - small.getlength(footer)) / 2, bar_y + 26), footer, font=small, fill=hex_rgb(c['fg']))
    img.save(out_path, quality=92)
    return out_path


def cover_crop(img, size=(W, H)):
    w, h = img.size
    tw, th = size
    scale = max(tw / w, th / h)
    img = img.resize((max(tw, round(w * scale)), max(th, round(h * scale))), Image.LANCZOS)
    w, h = img.size
    left, top = (w - tw) // 2, (h - th) // 3  # keep a bit more sky than ground
    return img.crop((left, top, left + tw, top + th))


def overlay_quote(photo, quote, persona, footer, out_path, credit=None):
    c = persona['card']
    img = cover_crop(photo.convert('RGB'))
    margin, pad = 80, 56
    width = W - 2 * margin - 2 * pad
    f, lines = fit(quote, c['font'], width, 5, sizes=range(64, 35, -4))
    step = int(f.size * 1.55)
    small = load_font(c['small_font'], 28)
    panel_h = len(lines) * step + pad * 2 + 60
    top = H - panel_h - 150
    panel = Image.new('RGBA', (W, H), (0, 0, 0, 0))
    pd = ImageDraw.Draw(panel)
    bg = hex_rgb(c['bg'][0])
    pd.rounded_rectangle([margin, top, W - margin, top + panel_h], radius=36, fill=bg + (222,))
    shadow = panel.filter(ImageFilter.GaussianBlur(18))
    img = Image.alpha_composite(Image.alpha_composite(img.convert('RGBA'), shadow), panel).convert('RGB')
    d = ImageDraw.Draw(img)
    y = draw_lines(d, lines, f, margin + pad, top + pad, width, hex_rgb(c['fg']), c.get('align', 'left'))
    accent = hex_rgb(c['accent'])
    fx = margin + pad if c.get('align') == 'left' else (W - small.getlength(footer)) / 2
    d.rectangle([fx, y + 6, fx + 48, y + 9], fill=accent)
    d.text((fx, y + 20), footer, font=small, fill=hex_rgb(c['fg']))
    if credit:
        cf = load_font(c['small_font'], 20)
        tw = cf.getlength(credit)
        x, cy = W - tw - 24, H - 40
        d.text((x + 1, cy + 1), credit, font=cf, fill=(0, 0, 0))
        d.text((x, cy), credit, font=cf, fill=(240, 240, 240))
    img.save(out_path, quality=92)
    return out_path
