"""Remove the flat yellow background (and its soft shadow) from the Slacko artwork."""
import sys
import numpy as np
from PIL import Image
from scipy import ndimage

src, out = sys.argv[1], sys.argv[2]
rgb = np.asarray(Image.open(src).convert("RGB")).astype(np.float32)
h, w, _ = rgb.shape
r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]

# Yellow-ish = red and green high relative to blue, red >= green. Covers the backdrop and its
# darker shadow, but not the teal body; the yellow button is enclosed by teal so the
# border-connected fill never reaches it.
mx = rgb.max(-1); mn = rgb.min(-1)
sat = (mx - mn) / np.maximum(mx, 1)
# Match the backdrop's chroma (g/r ≈ 0.87, b/r ≈ 0.35) at any brightness, so its shadow goes
# too, while the orange light (g/r ≈ 0.68 or b/r < 0.1) and the yellow button stay.
rr = np.maximum(r, 1)
yellowish = (g / rr > 0.78) & (g / rr < 0.95) & (b / rr > 0.2) & (b / rr < 0.5) & (sat > 0.3) & (r > 60)

labels, _ = ndimage.label(yellowish)
edge_labels = np.unique(np.concatenate([labels[0], labels[-1], labels[:, 0], labels[:, -1]]))
bg = np.isin(labels, edge_labels[edge_labels > 0])
bg = ndimage.binary_closing(bg, iterations=2) | bg
fg = ~bg
fg = ndimage.binary_fill_holes(fg)

# Soft 1-2 px edge: alpha from distance to the background.
dist = ndimage.distance_transform_edt(fg)
alpha = np.clip((dist - 0.5) / 2.0, 0, 1)

# Edge decontamination: replace edge colours with the nearest solid-interior colour so no
# yellow fringe remains when shown on dark backgrounds.
solid = dist > 3
_, (iy, ix) = ndimage.distance_transform_edt(~solid, return_indices=True)
clean = rgb[iy, ix]
mix = np.where((alpha < 1)[..., None], clean, rgb)

rgba = np.dstack([mix, alpha * 255]).astype(np.uint8)
img = Image.fromarray(rgba, "RGBA")
img = img.crop(img.getbbox())
# Square canvas with a small margin, so it works as an avatar and emoji source.
side = int(max(img.size) * 1.04)
canvas = Image.new("RGBA", (side, side), (0, 0, 0, 0))
canvas.paste(img, ((side - img.width) // 2, (side - img.height) // 2), img)
canvas.save(out)
print("saved", out, canvas.size)
