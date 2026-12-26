"""Generate legacy & adaptive launcher icons from the original watercolor artwork."""
import os
from PIL import Image, ImageFilter

HERE = os.path.dirname(os.path.abspath(__file__))
RES = os.path.join(HERE, "app", "src", "main", "res")
SRC = os.path.join(HERE, "icon-src.png")

img = Image.open(SRC).convert("RGB")
w, h = img.size
side = min(w, h)
# Center-crop 6% inset on each side to drop faint rounded-corner frame drawn by generator,
# then square center crop.
inset_x = int(w * 0.06)
inset_y = int(h * 0.06)
box_w = w - 2 * inset_x
box_h = h - 2 * inset_y
s = min(box_w, box_h)
left = inset_x + (box_w - s) // 2
top = inset_y + (box_h - s) // 2
sq = img.crop((left, top, left + s, top + s))

densities = [
    ("mdpi", 48, 108),
    ("hdpi", 72, 162),
    ("xhdpi", 96, 216),
    ("xxhdpi", 144, 324),
    ("xxxhdpi", 192, 432),
]

for d, legacy_px, adaptive_px in densities:
    ddir = os.path.join(RES, "mipmap-" + d)
    os.makedirs(ddir, exist_ok=True)
    sq.resize((legacy_px, legacy_px), Image.LANCZOS).save(
        os.path.join(ddir, "ic_launcher.png"), "PNG"
    )

    # Adaptive icon canvas: 108dp total, inner ~66dp circular safe zone.
    A = adaptive_px
    # Background: full-bleed softly blurred indigo watercolor so any shape mask looks seamless.
    bg = sq.resize((A, A), Image.LANCZOS).filter(ImageFilter.GaussianBlur(radius=A * 0.04))
    bg.save(os.path.join(ddir, "ic_launcher_background.png"), "PNG")

    # Foreground: crystal & book scaled to ~78% so they sit inside the safe circle,
    # with a smooth radial alpha feather blending into background watercolor.
    fg_size = int(A * 0.78)
    art = sq.resize((fg_size, fg_size), Image.LANCZOS).convert("RGBA")
    canvas = Image.new("RGBA", (A, A), (0, 0, 0, 0))
    off = (A - fg_size) // 2
    canvas.paste(art, (off, off))

    grad = Image.radial_gradient("L").resize((A, A), Image.BICUBIC)
    # radial_gradient: center=0, mid-edge(0.5*halfW)~=180, corner=255.
    # Safe circle radius ~0.61 of halfW -> value ~110. Fade 90 -> 140.
    mask = grad.point(lambda v: 255 if v <= 88 else (0 if v >= 142 else int(255 * (142 - v) / (142 - 88))))
    canvas.putalpha(mask)
    canvas.save(os.path.join(ddir, "ic_launcher_foreground.png"), "PNG")

print("[make_icons] icons generated")
