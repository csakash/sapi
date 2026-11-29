"""
Paints SAPI's landscape: a blue sky with pink and peach clouds, snowy blue mountains, forested
valley walls, a golden meadow and a river, finished with tens of thousands of brush strokes.

    python3 site/art/paint.py [--preview]   # needs Pillow, NumPy and SciPy; cwebp for the WebP files

How it works: the land is a height field rendered with a simple perspective ray-caster (so the
mountains, the valley and the river have real shape, light and distance haze), the clouds are
lit noise volumes, the pines are drawn tier by tier, and a final pass repaints the whole picture
as oriented brush strokes over a paper grain. It is deterministic, so running it again gives the
same picture. Output: site/public/art/landscape-2560.webp and landscape-1280.webp. The page fades
the bottom into the paper colour itself, so the painting stays a plain rectangle.
"""

import os
import subprocess
import sys
import tempfile

import numpy as np
from PIL import Image, ImageDraw
from scipy import ndimage
from scipy.interpolate import PchipInterpolator

W, H = 2560, 1440
HY = 0.60 * H  # eye level: the row the horizon sits on
FOCAL = 1700.0  # px
CAM = 30.0  # camera height above the meadow, in metres
HERE = os.path.dirname(os.path.abspath(__file__))
OUT = os.path.join(HERE, "..", "public", "art")
PREVIEW = "--preview" in sys.argv  # also write a full-size PNG to $TMPDIR


def hexc(h):
    return np.array([int(h[i:i + 2], 16) for i in (1, 3, 5)], np.float32) / 255.0


def ramp(t, stops):
    """Map t (any shape) through [(position, '#rrggbb')] colour stops."""
    pos = [p for p, _ in stops]
    cols = np.stack([hexc(c) for _, c in stops])
    return np.stack([np.interp(t, pos, cols[:, k]) for k in range(3)], axis=-1).astype(np.float32)


def smooth(e0, e1, x):
    t = np.clip((x - e0) / (e1 - e0), 0.0, 1.0)
    return t * t * (3 - 2 * t)


def lerp(a, b, t):
    return a + (b - a) * t


# ---------------------------------------------------------------- noise
GRIDS = [np.random.default_rng(1000 + i).random((256, 256)).astype(np.float32) for i in range(64)]


def vnoise(u, v, g):
    iu, iv = np.floor(u), np.floor(v)
    fu, fv = u - iu, v - iv
    iu, iv = iu.astype(np.int64) & 255, iv.astype(np.int64) & 255
    iu1, iv1 = (iu + 1) & 255, (iv + 1) & 255
    a, b, c, d = g[iv, iu], g[iv, iu1], g[iv1, iu], g[iv1, iu1]
    su = fu * fu * fu * (fu * (fu * 6 - 15) + 10)
    sv = fv * fv * fv * (fv * (fv * 6 - 15) + 10)
    return a + (b - a) * su + (c - a) * sv + (a - b - c + d) * su * sv


def fbm(u, v, octaves, base, gain=0.5):
    total, amp, norm, fr = 0.0, 1.0, 0.0, 1.0
    for o in range(octaves):
        total = total + amp * vnoise(u * fr + 17.31 * o, v * fr + 31.77 * o, GRIDS[(base + o) % 64])
        norm += amp
        amp *= gain
        fr *= 2.03
    return total / norm


def ridged(u, v, octaves, base):
    total, amp, weight, fr = 0.0, 0.5, 1.0, 1.0
    for o in range(octaves):
        n = vnoise(u * fr + 11.1 * o, v * fr + 7.7 * o, GRIDS[(base + o) % 64])
        s = 1 - np.abs(2 * n - 1)
        s = s * s * weight
        weight = np.clip(s * 2.2, 0, 1)
        total = total + s * amp
        amp *= 0.5
        fr *= 2.0
    return total


# ---------------------------------------------------------------- the land
# the river's course as a screen offset (fraction of the focal length) at each distance: an S from
# the lower left, across to the right, back to the centre and away to the mountains
_RIVER = PchipInterpolator(np.log([20, 60, 150, 300, 600, 1200, 2500, 4000, 9000]),
                           [-0.42, -0.34, -0.17, 0.13, 0.04, -0.106, 0.012, -0.018, 0.0])


def river_u(v):
    return _RIVER(np.log(np.clip(v, 20, 9000))) * v


def peak(u, v, cu, cv, su, sv):
    return np.exp(-((u - cu) / su) ** 2 - ((v - cv) / sv) ** 2)


def terrain(u, v):
    du = u - river_u(v)
    adu = np.abs(du)
    floor = 5 * fbm(u / 260, v / 260, 4, 0) + 16 * fbm(u / 650, v / 650, 3, 4) - 10
    carve = 2.5 * smooth(16, 6, adu)
    wd = np.maximum(adu - (260 + 0.20 * v), 0)
    walls = (260 + 160 * (fbm(u / 800, v / 800, 3, 8) - 0.5)) * (1 - np.exp(-wd / 700))
    walls = walls + 50 * (fbm(u / 170, v / 170, 4, 12) - 0.5) * np.minimum(wd / 200, 1)
    # the mountains stand at the sides; the middle of the picture stays open sky over a long,
    # hazy valley, so the page's headline has a calm place to sit
    side = smooth(0.14, 0.50, np.abs(u) / np.maximum(v, 1))
    mf = smooth(4200, 5600, v) * side
    r = ridged(u / 2200, v / 2200, 9, 16)
    peaks = (1150 * peak(u, v, -3460, 6000, 1100, 900) + 1200 * peak(u, v, 3420, 6000, 1100, 900)
             + 500 * peak(u, v, -1900, 5600, 800, 700) + 450 * peak(u, v, 2000, 5400, 750, 700))
    crags = ridged(u / 520, v / 520, 6, 26)  # ridges and gullies on the faces
    far = smooth(6000, 7600, v) * (1 - side) * (200 + 380 * r)  # low blue hills far down the valley
    mount = (mf * (400 + 600 * r + 260 * crags) + peaks * side * (0.7 + 0.5 * r + 0.3 * crags) + far)
    return floor - carve + walls + mount, adu, walls, mount


def forest_density(u, v, h, walls, mount, adu):
    on_walls = smooth(10, 40, walls) * smooth(0.22, 0.34, fbm(u / 260, v / 260, 3, 20))
    groves = smooth(0.68, 0.74, fbm(u / 200, v / 200, 4, 24)) * smooth(120, 220, adu) * smooth(250, 400, v)
    return np.clip(on_walls + groves, 0, 1) * smooth(560, 420, h) * smooth(150, 60, mount)


SUN = hexc("#FFEED8")
SKYLIGHT = hexc("#B8D0F4")
LIGHT = np.array([-0.55, -0.45, 0.62]) / np.linalg.norm([-0.55, -0.45, 0.62])
HAZE = hexc("#BCD2E8")
GREEN, GOLD, PALE = hexc("#7FA64E"), hexc("#DDB04B"), hexc("#D4C98E")
FOREST, ROCK, ALPINE, SNOW = hexc("#1F3B2A"), hexc("#5B6C90"), hexc("#94995E"), hexc("#F5F8FC")


def haze(c, z):
    t = (0.72 * (1 - np.exp(-z / 5500)))[..., None]
    return c * (1 - t) + HAZE * t


def shade_land(u, z, h, adu, walls, mount):
    e = 0.5 + 0.0025 * z
    hu = (terrain(u + e, z)[0] - h) / e
    hv = (terrain(u, z + e)[0] - h) / e
    n = np.stack([-hu, -hv, np.ones_like(h)], -1)
    n /= np.linalg.norm(n, axis=-1, keepdims=True)
    lam = np.clip(n @ LIGHT, 0, 1)[..., None]
    nz = n[..., 2:3]
    slope = 1 - n[..., 2]

    g = fbm(u / 350, z / 350, 3, 28)
    fine = fbm(u / 9, z / 9, 2, 30) if z < 400 else 0.5
    tgold = np.clip((g - 0.45) * 2.2 + (z - 300) / 1800 + (fine - 0.5) * 0.4, 0, 1)[..., None]
    meadow = lerp(GREEN, GOLD, tgold)
    meadow = lerp(meadow, PALE, (0.4 * smooth(2000, 4500, z) * np.ones_like(h))[..., None])
    fd = forest_density(u, z, h, walls, mount, adu)[..., None]
    alb = lerp(meadow, FOREST * (0.85 + 0.3 * g[..., None]), fd)
    mz = smooth(50, 170, mount)[..., None]
    rock = lerp(ROCK, ALPINE, (smooth(0.45, 0.2, slope) * smooth(650, 450, h))[..., None])
    rock = rock * (0.85 + 0.3 * ridged(u / 120, z / 120, 3, 34)[..., None])
    alb = lerp(alb, rock, mz)
    snowline = 1260 + 280 * (fbm(u / 300, z / 300, 4, 36) - 0.5)
    sn = smooth(snowline - 10, snowline + 50, h) * smooth(0.9, 0.6, slope)
    alb = lerp(alb, SNOW, sn[..., None])

    shadow = 1 - 0.32 * smooth(0.56, 0.64, fbm(u / 900 + 3.1, z / 700, 4, 40)) * smooth(4500, 3000, z)
    c = alb * (SUN * (0.22 + 1.0 * lam * shadow[..., None]) + SKYLIGHT * 0.34 * (0.55 + 0.45 * nz))
    dry = smooth(5, 20, walls + mount)
    water = smooth(10, 7.5, adu) * (1 - dry)
    bank = smooth(15, 10, adu) * (1 - water) * (1 - dry)
    c = c * (1 - 0.35 * bank[..., None])
    return haze(c, np.full_like(h, z)), water


# ---------------------------------------------------------------- 1. sky and clouds
print("sky", flush=True)
yy, xx = np.mgrid[0:H, 0:W].astype(np.float32)
sky = ramp(yy / HY, [(0.0, "#5FA5DD"), (0.45, "#8CC2EA"), (0.80, "#C2DFF1"), (1.0, "#E5EFF2"), (2.5, "#E5EFF2")])
glow = np.exp(-(((xx - 0.5 * W) / (0.42 * W)) ** 2 + ((yy - HY) / (0.28 * H)) ** 2))[..., None]
sky = lerp(sky, hexc("#F8DCC9"), 0.6 * glow)
sky += (fbm(xx / 420, yy / 140, 3, 50)[..., None] - 0.5) * 0.035

CLOUD = [(0.0, "#9C8BB7"), (0.33, "#E2A6C4"), (0.58, "#F4BCCB"), (0.80, "#FCD1AD"), (1.0, "#FFF1DE")]


def cumulus(cx, base, width, height, seed, hazed=0.0):
    r = np.random.default_rng(seed)
    x0, x1 = int(max(cx - width * 0.8, 0)), int(min(cx + width * 0.8, W))
    y0, y1 = int(max(base - height * 1.7, 0)), int(min(base + 30, H))
    if x1 <= x0 or y1 <= y0:
        return
    ys, xs = np.mgrid[y0:y1, x0:x1].astype(np.float32)
    D = np.zeros_like(xs)
    for _ in range(int(14 + width / 50)):
        t = r.uniform(-1, 1)
        hf = (1 - t * t) ** 0.6
        bx = cx + t * width * 0.5
        rad = height * r.uniform(0.22, 0.36) * (0.55 + 0.6 * hf)
        by = base - rad * 0.55 - r.uniform(0, 1) * height * 0.72 * hf
        D = np.maximum(D, 1 - ((xs - bx) ** 2 + (ys - by) ** 2) / rad ** 2)
    n1 = fbm(xs / 110 + seed * 13.7, ys / 110, 5, 40)
    n2 = fbm(xs / 30, ys / 30, 3, 46)
    Dn = D + 0.55 * (n1 - 0.5) + 0.2 * (n2 - 0.5)
    basey = base + 14 * (fbm(xs / 170, ys * 0 + seed, 2, 52) - 0.5)
    a = smooth(0.02, 0.2, Dn) * smooth(basey + 4, basey - 24, ys)
    Db = ndimage.gaussian_filter(np.clip(Dn, 0, None), 4 + height * 0.02)
    s = int(8 + height * 0.11)
    dx, dy = -int(round(0.78 * s)), -int(round(0.62 * s))
    P = np.pad(Db, s + 2)
    Ds = P[s + 2 + dy:s + 2 + dy + Db.shape[0], s + 2 + dx:s + 2 + dx + Db.shape[1]]
    lit = Db - Ds
    tv = np.clip((ys - (base - height)) / height, 0, 1)
    sh = np.clip(0.50 + 1.7 * lit - 0.42 * tv + 0.3 * (n1 - 0.5), 0, 1)
    col = ramp(sh, CLOUD)
    col = lerp(col, sky[y0:y1, x0:x1], hazed)
    a = a[..., None]
    sky[y0:y1, x0:x1] = sky[y0:y1, x0:x1] * (1 - a) + col * a


wisp = fbm(xx / 900, yy / 50, 5, 60)
wa = (smooth(0.57, 0.74, wisp) * smooth(0.36 * H, 0.06 * H, yy) * 0.42)[..., None]
sky = lerp(sky, hexc("#FBE4E8"), wa)
# distant low clouds first, the big ones last
for cx, base, wdt, hgt, seed, hz in [
    (0.40 * W, 0.10 * H, 300, 80, 7, 0.1), (0.63 * W, 0.075 * H, 260, 70, 5, 0.1),  # small and high
    (0.16 * W, 0.40 * H, 380, 150, 14, 0.1), (0.85 * W, 0.37 * H, 420, 150, 15, 0.1),  # by the peaks
    (0.09 * W, 0.24 * H, 900, 340, 1, 0.0), (0.91 * W, 0.21 * H, 950, 330, 2, 0.0),  # the big ones
]:
    cumulus(cx, base, wdt, hgt, seed, hz)
SKYIMG = sky.copy()

# ---------------------------------------------------------------- 2. the land, ray-cast
print("land", flush=True)
xsc = np.arange(W, dtype=np.float64) + 0.5
zs = 12.0 * (1.0032 ** np.arange(0, 2400))
zs = zs[zs < 9000]
N = len(zs)
cols = np.zeros((N, W, 3), np.float32)
wat = np.zeros((N, W), np.float32)
hist = np.zeros((N, W), np.int32)
prev = np.full((N, W), -1, np.int32)  # the nearer step that covered the rows just below, per column
last = np.full(W, -1, np.int32)
ybuf = np.full(W, H, np.int32)
for i, z in enumerate(zs):
    u = (xsc - W / 2) * z / FOCAL
    h, adu, walls, mount = terrain(u, z)
    top = np.clip(np.ceil(HY - (h - CAM) * FOCAL / z), 0, H).astype(np.int32)
    vis = top < ybuf
    if vis.any():
        c, w = shade_land(u[vis], z, h[vis], adu[vis], walls[vis], mount[vis])
        cols[i, vis] = c
        wat[i, vis] = w
        prev[i, vis] = last[vis]
        last[vis] = i
        ybuf = np.minimum(ybuf, top)
    hist[i] = ybuf
S = np.empty((H, W), np.int32)
rows = -np.arange(H)
for x in range(W):
    S[:, x] = np.searchsorted(-hist[:, x], rows, side="left")
land = S < N
Sc = np.minimum(S, N - 1)
XI = np.arange(W)[None, :]
# each step covers a span of rows in its column: blend from its own colour at the top of the span
# to the nearer step's colour at the bottom, so steep faces and the near meadow don't streak
P = prev[Sc, XI]
P = np.where(P < 0, Sc, P)
span_top = hist[Sc, XI]
span_bot = np.where(Sc > 0, hist[np.maximum(Sc - 1, 0), XI], H)
frac = np.clip((yy - span_top) / np.maximum(span_bot - span_top, 1), 0, 1)[..., None]
landcol = lerp(cols[Sc, XI], cols[P, XI], frac)
base = np.where(land[..., None], landcol, sky)
depth = np.where(land, zs[Sc], 1e9)
water = np.where(land, lerp(wat[Sc, XI], wat[P, XI], frac[..., 0]), 0)

# the river mirrors the sky (and its clouds), rippled
ym = np.clip(2 * HY - yy + 6, 0, H - 1)
ripple = 5 * np.sin(yy * 0.9 + fbm(xx / 40, yy / 6, 2, 62) * 6)
xm = np.clip(xx + ripple, 0, W - 1)
refl = np.stack([ndimage.map_coordinates(ndimage.gaussian_filter(SKYIMG[..., k], 3), [ym, xm], order=1)
                 for k in range(3)], -1)
near = smooth(900, 150, depth)[..., None]
wcol = lerp(refl * 0.96, hexc("#4F86A8"), 0.35 * near)
base = lerp(base, wcol, water[..., None])

# ---------------------------------------------------------------- 3. pines
print("pines", flush=True)
rng = np.random.default_rng(7)
trees = []
v = 140.0
while v < 3000:
    us = np.arange(-0.8 * v, 0.8 * v, 0.011 * v) + rng.uniform(-0.006, 0.006) * v
    us = us + rng.uniform(-0.005, 0.005, us.shape) * v
    vv = v * (1 + rng.uniform(-0.01, 0.01, us.shape))
    hh, adu_, walls_, mount_ = terrain(us, vv)
    fd = forest_density(us, vv, hh, walls_, mount_, adu_)
    keep = rng.random(us.shape) < fd * 0.95
    for uu, vz, hb in zip(us[keep], vv[keep], hh[keep]):
        trees.append((vz, uu, hb, rng.uniform(13, 24)))
    v *= 1.022
# the big pines that frame the picture: (u, z, height in metres)
FRAME = [(60, 250, 50), (230, 480, 70), (370, 620, 95),  # (x, top row, z) on screen
         (2500, 230, 52), (2320, 460, 72), (2180, 610, 100)]
for xs_, top_, vz in FRAME:
    uu = (xs_ - W / 2) * vz / FOCAL
    hb = float(terrain(np.array([uu]), vz)[0][0])
    trees.append((float(vz), uu, hb, CAM - hb + (HY - top_) * vz / FOCAL))
trees.sort(key=lambda t: -t[0])

PINE_DARK, PINE_LIT, TRUNK = hexc("#17301F"), hexc("#3C6A47"), hexc("#3B2F26")
tree_rgb = Image.new("RGB", (W, H))
tree_z = Image.new("I", (W, H), 2 ** 31 - 1)
dr, dz = ImageDraw.Draw(tree_rgb), ImageDraw.Draw(tree_z)


def rgb(c):
    c = np.clip(c, 0, 1) * 255
    return int(c[0]), int(c[1]), int(c[2])


for vz, uu, hb, th in trees:
    x = W / 2 + uu * FOCAL / vz
    yb = HY - (hb - CAM) * FOCAL / vz
    ph = th * FOCAL / vz
    if ph < 4 or x < -ph or x > W + ph or yb - ph > H:
        continue
    zid = int(vz * 8)
    t = 0.80 * (1 - np.exp(-vz / 3000))
    dark = rgb(PINE_DARK * (1 - t) + HAZE * t)
    lit = rgb(PINE_LIT * (1 - t) + HAZE * t)
    top = yb - ph
    if ph < 40:
        n = max(2, int(ph / 7))
        L, R = [(x, top)], []
        for k in range(1, n + 1):
            yk = top + ph * 0.92 * k / n
            wk = ph * 0.26 * (k / n) ** 0.9 * rng.uniform(0.85, 1.15)
            R += [(x + wk, yk), (x + wk * 0.45, yk - ph * 0.04)]
            L += [(x - wk, yk), (x - wk * 0.45, yk - ph * 0.04)]
        poly = R + [(x, yb)] + L[::-1]
        dr.polygon(poly, fill=dark)
        dz.polygon(poly, fill=zid)
        dr.polygon(L + [(x, yb - ph * 0.1)], fill=lit)
        continue
    # a big pine: trunk, then drooping tiers from the bottom up, each with a lit left side
    tw = max(1.5, ph * 0.022)
    dr.rectangle([x - tw, yb - ph * 0.3, x + tw, yb], fill=rgb(TRUNK * (1 - t) + HAZE * t))
    dz.rectangle([x - tw, yb - ph * 0.3, x + tw, yb], fill=zid)
    n = int(np.clip(ph / 24, 5, 24))
    for k in range(n, 0, -1):
        f = k / n
        yt = top + ph * 0.86 * (k - 1) / n - ph * 0.02
        yb2 = top + ph * 0.86 * f + ph * 0.05
        wk = ph * 0.2 * f ** 0.85 * rng.uniform(0.85, 1.12)
        m = max(4, int(wk / 7))
        edge = [(x + wk * (1 - 2 * j / m) + rng.uniform(-2, 2), yb2 - rng.uniform(0, 1) * (yb2 - yt) * 0.35 * (j % 2))
                for j in range(m + 1)]
        poly = [(x, yt)] + edge
        dr.polygon(poly, fill=dark)
        dz.polygon(poly, fill=zid)
        left = [p for p in edge if p[0] < x - wk * 0.05]
        if left:
            dr.polygon([(x - wk * 0.05, yt + (yb2 - yt) * 0.15)] + left, fill=lit)
        for _ in range(int(wk / 3)):  # needle strokes along the tier
            sx = x + rng.uniform(-wk, wk) * 0.95
            sy = yt + (yb2 - yt) * rng.uniform(0.3, 0.95) * (1 - abs(sx - x) / wk * 0.5)
            ln = rng.uniform(3, 9) * ph / 400 + 2
            c = lit if sx < x - wk * 0.1 and rng.random() < 0.75 else dark
            dr.line([(sx, sy), (sx + (sx - x) / wk * ln, sy + ln * 0.5)], fill=c, width=max(1, int(ph / 300)))

tz = np.asarray(tree_z, np.int64)
treemask = tz < (np.minimum(depth, 1e8) * 8).astype(np.int64)
base = np.where(treemask[..., None], np.asarray(tree_rgb, np.float32) / 255, base)

# ---------------------------------------------------------------- 4. brush strokes
print("strokes", flush=True)
src = ndimage.gaussian_filter(np.clip(base, 0, 1), (1.2, 1.2, 0)) * 255
lum = src.mean(axis=2)
gx, gy = ndimage.sobel(lum, axis=1), ndimage.sobel(lum, axis=0)
Jxx = ndimage.gaussian_filter(gx * gx, 6)
Jxy = ndimage.gaussian_filter(gx * gy, 6)
Jyy = ndimage.gaussian_filter(gy * gy, 6)
theta = 0.5 * np.arctan2(2 * Jxy, Jxx - Jyy) + np.pi / 2  # along the edges
tr = Jxx + Jyy
coh = np.sqrt((Jxx - Jyy) ** 2 + 4 * Jxy ** 2) / (tr + 1e-3)
energy = tr / (np.percentile(tr, 90) + 1e-6)
flow = (fbm(xx / 300, yy / 300, 2, 63) - 0.5) * 0.5
angle = np.where((coh > 0.35) & (energy > 0.05), theta, flow)
detail = energy > 0.25
in_sky = (depth > 1e8) & ~treemask

canvas = Image.fromarray(np.clip(src, 0, 255).astype(np.uint8)).convert("RGBA")
T = np.linspace(0, 2 * np.pi, 12, endpoint=False)
CT, ST = np.cos(T), np.sin(T)


def strokes(spacing, length, width, mask, alpha, jitter, batch=3000):
    global canvas
    gy_, gx_ = np.mgrid[spacing // 2:H:spacing, spacing // 2:W:spacing]
    pts = np.stack([gx_.ravel(), gy_.ravel()], 1).astype(np.float64)
    pts += rng.uniform(-spacing / 2, spacing / 2, pts.shape)
    pts[:, 0] = np.clip(pts[:, 0], 0, W - 1)
    pts[:, 1] = np.clip(pts[:, 1], 0, H - 1)
    rng.shuffle(pts)
    if mask is not None:
        pts = pts[mask[pts[:, 1].astype(int), pts[:, 0].astype(int)]]
    for i in range(0, len(pts), batch):
        layer = Image.new("RGBA", (W, H), (0, 0, 0, 0))
        d = ImageDraw.Draw(layer)
        for x, y in pts[i:i + batch]:
            xi, yi = int(x), int(y)
            sk = in_sky[yi, xi]
            j = jitter * (0.4 if sk else 1.0)
            c = np.clip(src[yi, xi] * (1 + rng.normal(0, j)) + rng.normal(0, j * 60, 3), 0, 255)
            ln = length * rng.uniform(0.7, 1.3) * (1.35 if sk else 1.0)
            wd = width * rng.uniform(0.7, 1.2)
            a = angle[yi, xi] + rng.normal(0, 0.1)
            px = CT * ln / 2
            py = ST * wd / 2 * (1 - 0.3 * CT)
            ca, sa = np.cos(a), np.sin(a)
            poly = list(zip(x + px * ca - py * sa, y + px * sa + py * ca))
            d.polygon(poly, fill=(int(c[0]), int(c[1]), int(c[2]), int(alpha * rng.uniform(0.8, 1))))
        canvas = Image.alpha_composite(canvas, layer)


strokes(24, 70, 22, None, 200, 0.022)
strokes(13, 38, 12, None, 200, 0.026)
strokes(7, 18, 6, detail, 205, 0.03)

# wildflowers in the near meadow, kept off the river and the trees
d = ImageDraw.Draw(canvas)
FLOWERS = [(244, 160, 196), (248, 200, 220), (255, 250, 244), (250, 204, 160), (236, 130, 170)]
for _ in range(2600):
    x, y = int(rng.uniform(0, W)), int(rng.uniform(HY + 120, H))
    if water[y, x] > 0.05 or treemask[y, x] or depth[y, x] > 350:
        continue
    r = 1.0 + 140 / depth[y, x] * rng.uniform(0.6, 1.2)
    col = FLOWERS[int(rng.integers(0, len(FLOWERS)))]
    d.ellipse([x - r, y - r * 0.75, x + r, y + r * 0.75], fill=col + (int(rng.uniform(170, 235)),))

# ---------------------------------------------------------------- 5. paper grain and export
print("export", flush=True)
out = np.asarray(canvas.convert("RGB"), np.float32)
grain = ndimage.gaussian_filter(rng.normal(0, 1, (H, W)), 0.7) * 4.5
weave = (np.sin(xx * 0.9) * np.sin(yy * 0.9)) * 1.2
out = np.clip(out + (grain + weave)[..., None], 0, 255).astype(np.uint8)
final = Image.fromarray(out)

os.makedirs(OUT, exist_ok=True)
with tempfile.TemporaryDirectory() as tmp:
    for width in (2560, 1280):
        png = os.path.join(tmp, f"{width}.png")
        final.resize((width, round(H * width / W)), Image.LANCZOS).save(png)
        subprocess.run(["cwebp", "-quiet", "-q", "80", "-m", "6", png, "-o", os.path.join(OUT, f"landscape-{width}.webp")],
                       check=True)
if PREVIEW:
    final.save(os.path.join(os.environ.get("TMPDIR", "/tmp"), "landscape-preview.png"))
print("painted", [f"{f}: {os.path.getsize(os.path.join(OUT, f)) // 1024} KB" for f in sorted(os.listdir(OUT))])
