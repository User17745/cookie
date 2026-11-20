"""8-bit animated Slacko emoji: a hand-built 32x32 sprite, scaled 4x to 128x128 (Slack's emoji size).

Animation: the body bobs, the orange light pulses, and the face blinks once per loop.
"""
import sys
from PIL import Image

N = 32
P = {  # palette sampled from the artwork
    "K": (8, 58, 56),      # outline
    "D": (0, 98, 90),      # teal shadow
    "T": (0, 132, 120),    # teal
    "H": (52, 178, 160),   # teal highlight
    "S": (198, 232, 140),  # screen
    "s": (168, 206, 112),  # screen edge
    "E": (22, 62, 34),     # face pixels
    "O": (255, 168, 0),    # light
    "o": (214, 112, 0),    # light shade
    "Y": (255, 244, 150),  # light glow / highlight
    "R": (240, 104, 88),   # triangle button
    "G": (252, 204, 24),   # circle button
    "B": (84, 140, 210),   # square button
}


def inside(px, py, poly):
    """Point-in-polygon (ray casting)."""
    hit = False
    for i in range(len(poly)):
        (x1, y1), (x2, y2) = poly[i], poly[i - 1]
        if (y1 > py) != (y2 > py) and px < (x2 - x1) * (py - y1) / (y2 - y1) + x1:
            hit = not hit
    return hit


def body_mask():
    m = [[False] * N for _ in range(N)]
    cx, cy, rx, ry = 16.0, 17.6, 13.4, 11.9
    tail = [(4.0, 23.0), (10.0, 27.5), (1.2, 30.6)]
    for y in range(N):
        for x in range(N):
            px, py = x + 0.5, y + 0.5
            if ((px - cx) / rx) ** 2 + ((py - cy) / ry) ** 2 <= 1 or inside(px, py, tail):
                m[y][x] = True
    # wide neck under the light, top right, merged into the body
    for y in range(4, 9):
        for x in range(20, 26):
            m[y][x] = True
    return m


def frame(blink=False, light_on=True, smile=False):
    g = [["."] * N for _ in range(N)]
    m = body_mask()
    for y in range(N):
        for x in range(N):
            if not m[y][x]:
                continue
            edge = any(
                not (0 <= x + dx < N and 0 <= y + dy < N and m[y + dy][x + dx])
                for dx, dy in ((1, 0), (-1, 0), (0, 1), (0, -1))
            )
            if edge:
                g[y][x] = "K"
            elif (x - 9) ** 2 + (y - 10) ** 2 < 30 and y < 15:
                g[y][x] = "H"  # glossy top-left
            elif y >= 26 or x >= 27 or (x + y) > 49:
                g[y][x] = "D"  # shade bottom-right
            else:
                g[y][x] = "T"
    # light dome sitting on the neck
    dome = ["...KKKK...", "..KYYOOK..", ".KYOOOOOK.", ".KOOOOOOK.", ".KooooooK."]
    for dy, row in enumerate(dome):
        for dx, c in enumerate(row):
            if c != ".":
                if not light_on and c in "YO":
                    c = "o"
                g[dy][18 + dx] = c
    # screen: dark bezel + rounded green panel
    x0, y0, x1, y1 = 7, 9, 25, 19
    for y in range(y0, y1 + 1):
        for x in range(x0, x1 + 1):
            if (x in (x0, x1)) and (y in (y0, y1)):
                continue
            g[y][x] = "K" if x in (x0, x1) or y in (y0, y1) else "S"
    for x in range(x0 + 1, x1):
        g[y1 - 1][x] = "s"
    # face: plus-shaped pixel eyes and a lopsided smile, like the artwork
    if blink:
        for x in (11, 12, 13, 19, 20, 21):
            g[13][x] = "E"
    else:
        for ex in (12, 20):
            for dx, dy in ((0, -1), (-1, 0), (0, 0), (1, 0), (0, 1)):
                g[13 + dy][ex + dx] = "E"
    mouth = [(13, 16), (14, 17), (15, 17), (16, 17), (17, 17), (18, 17), (19, 16), (20, 16)]
    if smile:
        mouth = [(12, 15), (13, 16), (14, 17), (15, 17), (16, 17), (17, 17), (18, 17), (19, 17), (20, 16), (21, 15), (22, 14)]
    for x, y in mouth:
        g[y][x] = "E"
    # buttons: triangle, circle, square
    for x, y in [(10, 21), (9, 22), (10, 22), (11, 22), (8, 23), (9, 23), (10, 23), (11, 23), (12, 23)]:
        g[y][x] = "R"
    for x, y in [(15, 21), (16, 21), (14, 22), (15, 22), (16, 22), (17, 22), (15, 23), (16, 23)]:
        g[y][x] = "G"
    for y in (21, 22, 23):
        for x in (20, 21, 22):
            g[y][x] = "B"
    return g


def render(g, shift=0, scale=4):
    img = Image.new("RGBA", (N, N), (0, 0, 0, 0))
    px = img.load()
    for y in range(N):
        for x in range(N):
            c = g[y][x]
            ty = y + shift
            if c != "." and 0 <= ty < N:
                px[x, ty] = P[c] + (255,)
    return img.resize((N * scale, N * scale), Image.NEAREST)


# (blink, light_on, smile, vertical shift, duration ms)
seq = [
    (False, True, False, 0, 160),
    (False, False, False, 1, 160),
    (False, True, False, 1, 160),
    (False, False, False, 0, 160),
    (True, True, False, 0, 110),
    (False, False, False, 0, 160),
    (False, True, True, 1, 160),
    (False, False, True, 1, 160),
    (False, True, True, 0, 220),
    (False, False, False, 0, 160),
]
frames = [render(frame(b, l, s), shift) for b, l, s, shift, _ in seq]
durations = [d for *_, d in seq]
out = sys.argv[1]
frames[0].save(out, save_all=True, append_images=frames[1:], duration=durations, loop=0,
               disposal=2, transparency=0, optimize=False)
render(frame(), 0, 16).save(sys.argv[2])
print("saved", out)
