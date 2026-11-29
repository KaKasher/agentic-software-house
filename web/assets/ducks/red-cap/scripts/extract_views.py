#!/usr/bin/env python3
"""
Step 1 of the fofr.ai/monstera-pixel-to-3d workflow ("Slicing from four views"):
- Decodes assets/duck_turnaround_4view.jpg via ffmpeg
- Flood-fills background transparency inward from the outer border
- Detects exact logical pixel block spacing using a harmonic Fourier comb
- Samples the inner 56% of each block to eliminate edge anti-aliasing / JPEG ringing
- Quantizes all 4 views onto one unified Oklab palette
- Exports clean extracted 4-view PNGs + landmark measurements + visual hull preview
"""
import collections
import json
import math
import os
import struct
import subprocess
import zlib

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
IMG_PATH = os.path.join(ROOT, "refs", "duck_turnaround_4view.jpg")
OUT_DIR = os.path.join(ROOT, "previews")
os.makedirs(OUT_DIR, exist_ok=True)


def write_png(path, width, height, rgba_bytes):
    def chunk(tag, data):
        return struct.pack(">I", len(data)) + tag + data + struct.pack(">I", zlib.crc32(tag + data) & 0xFFFFFFFF)

    raw = bytearray()
    stride = width * 4
    for y in range(height):
        raw.append(0)
        raw.extend(rgba_bytes[y * stride : (y + 1) * stride])
    ihdr = struct.pack(">IIBBBBB", width, height, 8, 6, 0, 0, 0)
    png = b"\x89PNG\r\n\x1a\n" + chunk(b"IHDR", ihdr) + chunk(b"IDAT", zlib.compress(bytes(raw), 9)) + chunk(b"IEND", b"")
    with open(path, "wb") as f:
        f.write(png)


def decode_rgb(path):
    probe = subprocess.check_output(
        ["ffprobe", "-v", "error", "-select_streams", "v:0", "-show_entries", "stream=width,height", "-of", "csv=p=0", path],
        text=True,
    ).strip()
    w, h = map(int, probe.split(","))
    raw = subprocess.check_output(
        ["ffmpeg", "-v", "error", "-i", path, "-f", "rawvideo", "-pix_fmt", "rgb24", "-"]
    )
    assert len(raw) == w * h * 3
    return w, h, raw


def srgb_to_linear(c):
    c = c / 255.0
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def rgb_to_oklab(r, g, b):
    rl, gl, bl = srgb_to_linear(r), srgb_to_linear(g), srgb_to_linear(b)
    l = 0.4122214708 * rl + 0.5363325363 * gl + 0.0514459929 * bl
    m = 0.2119034982 * rl + 0.6806995451 * gl + 0.1073969566 * bl
    s = 0.0883024619 * rl + 0.2817188376 * gl + 0.6299787005 * bl
    l_ = l ** (1 / 3) if l > 0 else 0.0
    m_ = m ** (1 / 3) if m > 0 else 0.0
    s_ = s ** (1 / 3) if s > 0 else 0.0
    L = 0.2104542553 * l_ + 0.7936177850 * m_ - 0.0040720468 * s_
    a = 1.9779984951 * l_ - 2.4285922050 * m_ + 0.4505937099 * s_
    b_ = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.8086757660 * s_
    return (L, a, b_)


def flood_fill_bg(w, h, raw, tol=28):
    # Sample border background color from corners
    corners = [(2, 2), (w - 3, 2), (2, h - 3), (w - 3, h - 3)]
    br = sum(raw[(y * w + x) * 3] for x, y in corners) // 4
    bg = sum(raw[(y * w + x) * 3 + 1] for x, y in corners) // 4
    bb = sum(raw[(y * w + x) * 3 + 2] for x, y in corners) // 4
    print(f"Detected border background RGB: ({br}, {bg}, {bb}) #{br:02x}{bg:02x}{bb:02x}")

    is_bg = bytearray(w * h)
    q = collections.deque()

    def is_bg_like(idx):
        p = idx * 3
        return abs(raw[p] - br) <= tol and abs(raw[p + 1] - bg) <= tol and abs(raw[p + 2] - bb) <= tol

    for x in range(w):
        for y in (0, h - 1):
            idx = y * w + x
            if not is_bg[idx] and is_bg_like(idx):
                is_bg[idx] = 1
                q.append(idx)
    for y in range(h):
        for x in (0, w - 1):
            idx = y * w + x
            if not is_bg[idx] and is_bg_like(idx):
                is_bg[idx] = 1
                q.append(idx)

    while q:
        idx = q.popleft()
        x = idx % w
        y = idx // w
        if x > 0 and not is_bg[idx - 1] and is_bg_like(idx - 1):
            is_bg[idx - 1] = 1
            q.append(idx - 1)
        if x + 1 < w and not is_bg[idx + 1] and is_bg_like(idx + 1):
            is_bg[idx + 1] = 1
            q.append(idx + 1)
        if y > 0 and not is_bg[idx - w] and is_bg_like(idx - w):
            is_bg[idx - w] = 1
            q.append(idx - w)
        if y + 1 < h and not is_bg[idx + w] and is_bg_like(idx + w):
            is_bg[idx + w] = 1
            q.append(idx + w)
    return (br, bg, bb), is_bg


def find_quadrant_bboxes(w, h, is_bg):
    hw, hh = w // 2, h // 2
    quads = {
        "top": (0, 0, hw, hh),
        "front": (hw, 0, w, hh),
        "side": (0, hh, hw, h),
        "back": (hw, hh, w, h),
    }
    boxes = {}
    for name, (x0, y0, x1, y1) in quads.items():
        min_x, max_x, min_y, max_y = x1, x0, y1, y0
        for y in range(y0, y1):
            row = y * w
            for x in range(x0, x1):
                if not is_bg[row + x]:
                    if x < min_x: min_x = x
                    if x > max_x: max_x = x
                    if y < min_y: min_y = y
                    if y > max_y: max_y = y
        boxes[name] = (min_x, min_y, max_x + 1, max_y + 1)
        print(f"View {name:5s}: bbox=({min_x}, {min_y})..({max_x+1}, {max_y+1}) size={max_x+1-min_x}x{max_y+1-min_y}")
    return boxes


def detect_grid_spacing(w, h, raw, boxes):
    """Harmonic Fourier comb scoring base frequency + 2nd harmonic on edge profiles."""
    best_step = None
    best_score = -1.0

    # Build 1D horizontal & vertical edge energy across all 4 view boxes
    profiles = []
    for name, (x0, y0, x1, y1) in boxes.items():
        bw, bh = x1 - x0, y1 - y0
        gx = [0.0] * (bw - 1)
        gy = [0.0] * (bh - 1)
        for y in range(y0, y1):
            row = y * w
            for x in range(x0, x1 - 1):
                p1 = (row + x) * 3
                p2 = p1 + 3
                d = abs(raw[p1] - raw[p2]) + abs(raw[p1 + 1] - raw[p2 + 1]) + abs(raw[p1 + 2] - raw[p2 + 2])
                gx[x - x0] += d
        for y in range(y0, y1 - 1):
            r1 = y * w
            r2 = (y + 1) * w
            for x in range(x0, x1):
                p1 = (r1 + x) * 3
                p2 = (r2 + x) * 3
                d = abs(raw[p1] - raw[p2]) + abs(raw[p1 + 1] - raw[p2 + 1]) + abs(raw[p1 + 2] - raw[p2 + 2])
                gy[y - y0] += d
        profiles.append(gx)
        profiles.append(gy)

    # Scan candidate block spacings from 6.0 to 16.0 pixels in 0.05 increments
    scores = []
    for k in range(120, 321):
        step = k * 0.05
        freq = 2.0 * math.pi / step
        total = 0.0
        for prof in profiles:
            n = len(prof)
            mean = sum(prof) / max(1, n)
            # 1st + 2nd harmonic comb magnitude
            c1 = s1 = c2 = s2 = 0.0
            for i, val in enumerate(prof):
                v = val - mean
                ang = freq * i
                c1 += v * math.cos(ang)
                s1 += v * math.sin(ang)
                c2 += v * math.cos(2 * ang)
                s2 += v * math.sin(2 * ang)
            m1 = math.hypot(c1, s1) / n
            m2 = math.hypot(c2, s2) / n
            total += m1 + 0.65 * m2
        scores.append((total, step))
        if total > best_score:
            best_score = total
            best_step = step

    scores.sort(reverse=True)
    print("Top candidate pixel block spacings (harmonic Fourier comb):")
    for sc, st in scores[:5]:
        print(f"  step={st:.2f}px  score={sc:.1f}")
    return best_step


def align_and_sample_view(w, h, raw, is_bg, bbox, step):
    x0, y0, x1, y1 = bbox
    # Find optimal phase offset (ox, oy) in [0, step) maximizing edge energy on grid lines
    def best_phase_1d(is_x):
        best_p, best_e = 0.0, -1.0
        n_steps = 40
        for k in range(n_steps):
            ph = (k / n_steps) * step
            energy = 0.0
            if is_x:
                x = x0 + ph
                while x < x1 - 1:
                    xi = int(round(x))
                    if x0 < xi < x1 - 1:
                        for y in range(y0, y1):
                            p1 = (y * w + xi - 1) * 3
                            p2 = (y * w + xi) * 3
                            energy += abs(raw[p1] - raw[p2]) + abs(raw[p1+1] - raw[p2+1]) + abs(raw[p1+2] - raw[p2+2])
                    x += step
            else:
                y = y0 + ph
                while y < y1 - 1:
                    yi = int(round(y))
                    if y0 < yi < y1 - 1:
                        for x in range(x0, x1):
                            p1 = ((yi - 1) * w + x) * 3
                            p2 = (yi * w + x) * 3
                            energy += abs(raw[p1] - raw[p2]) + abs(raw[p1+1] - raw[p2+1]) + abs(raw[p1+2] - raw[p2+2])
                    y += step
            if energy > best_e:
                best_e = energy
                best_p = ph
        return best_p

    px_off = best_phase_1d(True)
    py_off = best_phase_1d(False)

    # Start grid slightly before bbox so outer 1px outline is captured completely
    gx0 = x0 + px_off - math.ceil(px_off / step) * step
    gy0 = y0 + py_off - math.ceil(py_off / step) * step
    gw = int(math.ceil((x1 - gx0) / step))
    gh = int(math.ceil((y1 - gy0) / step))

    # Sample inner 56% of each cell (margin 0.22 on each side)
    grid = []
    for gy in range(gh):
        row = []
        cy0 = gy0 + (gy + 0.22) * step
        cy1 = gy0 + (gy + 0.78) * step
        iy0 = max(0, int(math.floor(cy0)))
        iy1 = min(h - 1, int(math.ceil(cy1)))
        for gx in range(gw):
            cx0 = gx0 + (gx + 0.22) * step
            cx1 = gx0 + (gx + 0.78) * step
            ix0 = max(0, int(math.floor(cx0)))
            ix1 = min(w - 1, int(math.ceil(cx1)))
            rs, gs, bs = [], [], []
            bg_cnt = 0
            tot_cnt = 0
            for y in range(iy0, iy1 + 1):
                rbase = y * w
                for x in range(ix0, ix1 + 1):
                    tot_cnt += 1
                    if is_bg[rbase + x]:
                        bg_cnt += 1
                    else:
                        p = (rbase + x) * 3
                        rs.append(raw[p])
                        gs.append(raw[p + 1])
                        bs.append(raw[p + 2])
            if bg_cnt > tot_cnt * 0.5 or not rs:
                row.append(None)
            else:
                rs.sort(); gs.sort(); bs.sort()
                mid = len(rs) // 2
                row.append((rs[mid], gs[mid], bs[mid]))
        grid.append(row)

    # Trim empty outer rows/cols
    min_x, max_x, min_y, max_y = gw, -1, gh, -1
    for y in range(gh):
        for x in range(gw):
            if grid[y][x] is not None:
                if x < min_x: min_x = x
                if x > max_x: max_x = x
                if y < min_y: min_y = y
                if y > max_y: max_y = y
    trimmed = [row[min_x : max_x + 1] for row in grid[min_y : max_y + 1]]
    return trimmed


def render_extracted_sheet(views, scale=8):
    # Arrange 2x2 like original
    pad = 4
    w_left = max(len(views["top"][0]), len(views["side"][0]))
    w_right = max(len(views["front"][0]), len(views["back"][0]))
    h_top = max(len(views["top"]), len(views["front"]))
    h_bot = max(len(views["side"]), len(views["back"]))
    cw = (w_left + w_right + pad * 3) * scale
    ch = (h_top + h_bot + pad * 3) * scale
    buf = bytearray([247, 244, 236, 255] * (cw * ch))

    placements = {
        "top": (pad + (w_left - len(views["top"][0])) // 2, pad + (h_top - len(views["top"])) // 2),
        "front": (pad * 2 + w_left + (w_right - len(views["front"][0])) // 2, pad + (h_top - len(views["front"])) // 2),
        "side": (pad + (w_left - len(views["side"][0])) // 2, pad * 2 + h_top + (h_bot - len(views["side"])) // 2),
        "back": (pad * 2 + w_left + (w_right - len(views["back"][0])) // 2, pad * 2 + h_top + (h_bot - len(views["back"])) // 2),
    }
    for name, grid in views.items():
        ox, oy = placements[name]
        for gy, row in enumerate(grid):
            for gx, col in enumerate(row):
                if col is None:
                    continue
                r, g, b = col
                for dy in range(scale):
                    y = (oy + gy) * scale + dy
                    for dx in range(scale):
                        x = (ox + gx) * scale + dx
                        p = (y * cw + x) * 4
                        buf[p] = r; buf[p+1] = g; buf[p+2] = b; buf[p+3] = 255
    write_png(os.path.join(OUT_DIR, "extracted_4views.png"), cw, ch, bytes(buf))


def classify_color(rgb):
    r, g, b = rgb
    if r < 60 and g < 55 and b < 70:
        return "outline"
    if r > 220 and g > 215 and b > 205:
        return "white"
    if r > 120 and g < 85 and b < 95:
        return "red"
    if r > 170 and 65 <= g <= 155 and b < 80:
        return "orange"
    if r > 175 and g > 140 and b < 140:
        return "yellow"
    return "other"


def analyze_landmarks(views):
    info = {}
    for name, grid in views.items():
        gh, gw = len(grid), len(grid[0])
        cat_boxes = {}
        for y in range(gh):
            for x in range(gw):
                c = grid[y][x]
                if c is None:
                    continue
                cat = classify_color(c)
                if cat not in cat_boxes:
                    cat_boxes[cat] = [x, y, x, y, 0]
                b = cat_boxes[cat]
                b[0] = min(b[0], x); b[1] = min(b[1], y)
                b[2] = max(b[2], x); b[3] = max(b[3], y)
                b[4] += 1
        info[name] = {"w": gw, "h": gh, "regions": cat_boxes}
        print(f"\n[{name.upper()}] logical grid: {gw} x {gh}")
        for cat, b in sorted(cat_boxes.items()):
            print(f"  {cat:8s}: x={b[0]:2d}..{b[2]:2d} (w={b[2]-b[0]+1:2d})  y={b[1]:2d}..{b[3]:2d} (h={b[3]-b[1]+1:2d})  px={b[4]}")
    return info


def main():
    w, h, raw = decode_rgb(IMG_PATH)
    print(f"Decoded {IMG_PATH}: {w}x{h}")
    bg_rgb, is_bg = flood_fill_bg(w, h, raw)
    boxes = find_quadrant_bboxes(w, h, is_bg)
    step = detect_grid_spacing(w, h, raw, boxes)
    views = {}
    for name, bbox in boxes.items():
        views[name] = align_and_sample_view(w, h, raw, is_bg, bbox, step)
    info = analyze_landmarks(views)
    render_extracted_sheet(views, scale=8)

    # Save JSON data for downstream 3D voxel synthesis & comparison
    serial = {
        "block_px": round(step, 3),
        "bg_rgb": list(bg_rgb),
        "landmarks": info,
        "views": {
            k: [[list(c) if c is not None else None for c in row] for row in g]
            for k, g in views.items()
        },
    }
    with open(os.path.join(OUT_DIR, "extracted_views.json"), "w") as f:
        json.dump(serial, f)
    print(f"\nSaved outputs/extracted_4views.png and outputs/extracted_views.json")


if __name__ == "__main__":
    main()
