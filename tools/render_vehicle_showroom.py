"""Prepare transparent 3:2 vehicle portraits with shadows beneath the chassis and tyres."""

from pathlib import Path
import argparse

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

WIDTH, HEIGHT = 900, 600
X, Y = np.meshgrid(np.arange(WIDTH), np.arange(HEIGHT))
# Tyre contacts measured on each licensed photograph in the 900 x 600 layout.
CONTACTS = {
    "m3": (480, 429, 717, 300),
    "m3h": (505, 431, 734, 332),
    "m3hp": (528, 429, 720, 324),
    "my": (402, 429, 729, 396),
    "myj": (507, 429, 753, 342),
    "myjs": (465, 429, 741, 411),
    "myjp": (480, 426, 744, 342),
    "ms": (498, 426, 726, 276),
    "mx": (453, 429, 750, 348),
    "msr": (441, 441, 750, 330),
    "mxr": (456, 441, 642, 357),
    "myl": (528, 441, 717, 333),
    "ct": (387, 441, 726, 387),
}


def layer(rgb, alpha):
    layer = Image.new("RGBA", (WIDTH, HEIGHT), rgb)
    layer.putalpha(Image.fromarray(np.uint8(np.clip(alpha, 0, 1) * 255)))
    return layer


def render(source):
    with Image.open(source) as img:
        if "A" not in img.getbands():
            raise ValueError(f"Missing vehicle alpha channel: {source}")
        car = img.convert("RGBA")
    solid = car.getchannel("A").point(lambda a: 255 if a > 183 else 0).getbbox()
    if solid is None:
        raise ValueError(f"Empty reference: {source}")
    left, top, right, bottom = solid
    width, height = right - left, bottom - top
    # Keep the original perspective, wheelbase, paint, and contact shadow.
    # Allow source shadows to extend below the opaque tyre contact points.
    pad = round(width * .065)
    car = car.crop((left - pad, top - 2, right + pad, bottom + pad))
    zoom = 1.09
    scale = min(683 / width, 339 / height) * zoom
    car = car.resize((round(car.width * scale), round(car.height * scale)), Image.Resampling.LANCZOS)
    x = round((WIDTH - car.width) / 2)
    y = round(460 - (height + 2) * scale)
    # The reference cameras differ in yaw and pitch. Measure both visible
    # tyre positions per camera instead of putting a horizontal oval behind every car.
    variant = source.stem.split("_")[0]
    front_x, front_y, rear_x, rear_y = CONTACTS[variant]
    # Contacts were measured at the original framing. Keep their positions
    # relative to the opaque vehicle bounds as the car is enlarged.
    original_baseline = 447 if variant in {"msr", "mxr", "myl", "ct"} else 432
    front_x = 450 + (front_x - 450) * zoom
    rear_x = 450 + (rear_x - 450) * zoom
    front_y = 460 + (front_y - original_baseline) * zoom
    rear_y = 460 + (rear_y - original_baseline) * zoom
    ground = Image.new("L", (WIDTH, HEIGHT))
    draw = ImageDraw.Draw(ground)
    draw.polygon([(front_x-100, front_y-26), (rear_x-63, rear_y-20),
                  (rear_x+16, rear_y), (front_x+14, front_y)], fill=140)
    ground = ground.filter(ImageFilter.GaussianBlur(11))
    contact = Image.new("L", (WIDTH, HEIGHT))
    draw = ImageDraw.Draw(contact)
    for wheel_x, wheel_y in ((front_x, front_y), (rear_x, rear_y)):
        draw.ellipse((wheel_x-27, wheel_y-5, wheel_x+25, wheel_y+3), fill=184)
    out = Image.new("RGBA", (WIDTH, HEIGHT))
    # Project the full body footprint along the tyre line. The front bumper
    # overhangs the front axle and still casts a diffuse shadow on the ground.
    along = front_y + (X - front_x) * (rear_y - front_y) / (rear_x - front_x)
    along = np.clip(along, rear_y - 8, front_y + 8)
    span = (X - 447) / (width * scale * .49)
    spread = np.sqrt(np.maximum(0, 1 - span * span))
    footprint = spread * np.exp(-((Y - along + 9) / (6 + 12 * spread)) ** 2)
    out.alpha_composite(layer((31, 36, 41), footprint * .45))
    for mask in (ground, contact.filter(ImageFilter.GaussianBlur(3))):
        out.paste((7, 10, 12, 255), (0, 0, WIDTH, HEIGHT), mask)
    out.alpha_composite(car, (x, y))
    return out


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("output", type=Path)
    parser.add_argument("sources", nargs="+", type=Path)
    args = parser.parse_args()
    args.output.mkdir(parents=True, exist_ok=True)
    for source in args.sources:
        render(source).save(args.output / (source.stem + ".webp"), quality=82, method=6)


if __name__ == "__main__":
    main()
