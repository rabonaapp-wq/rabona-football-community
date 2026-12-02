from __future__ import annotations

import argparse
from pathlib import Path

import cv2
import numpy as np
from PIL import Image, ImageOps


def parse_rect(value: str) -> tuple[int, int, int, int]:
    try:
        rect = tuple(int(part.strip()) for part in value.split(","))
    except ValueError as error:
        raise argparse.ArgumentTypeError("Rectangle must be x,y,width,height.") from error
    if len(rect) != 4 or rect[2] <= 0 or rect[3] <= 0:
        raise argparse.ArgumentTypeError("Rectangle must be x,y,width,height with positive size.")
    return rect


def remove_background(
    source_path: Path,
    output_path: Path,
    rect: tuple[int, int, int, int] | None,
    iterations: int,
) -> None:
    if not source_path.is_file():
        raise FileNotFoundError(f"Image not found: {source_path}")
    if source_path.resolve() == output_path.resolve():
        raise ValueError("Output must be different from the source image.")
    if output_path.suffix.lower() != ".png":
        raise ValueError("Output must use the .png extension to keep transparency.")

    with Image.open(source_path) as source:
        image = ImageOps.exif_transpose(source).convert("RGB")

    rgb = np.asarray(image)
    height, width = rgb.shape[:2]
    if rect is None:
        margin_x = max(1, width // 30)
        margin_y = max(1, height // 30)
        grabcut_rect = (margin_x, margin_y, width - 2 * margin_x, height - 2 * margin_y)
    else:
        x, y, rect_width, rect_height = rect
        if x < 0 or y < 0 or x + rect_width > width or y + rect_height > height:
            raise ValueError(f"Rectangle must fit inside the image dimensions ({width}x{height}).")
        grabcut_rect = rect

    mask = np.zeros((height, width), dtype=np.uint8)
    background_model = np.zeros((1, 65), dtype=np.float64)
    foreground_model = np.zeros((1, 65), dtype=np.float64)
    try:
        cv2.grabCut(
            cv2.cvtColor(rgb, cv2.COLOR_RGB2BGR),
            mask,
            grabcut_rect,
            background_model,
            foreground_model,
            iterations,
            cv2.GC_INIT_WITH_RECT,
        )
    except cv2.error as error:
        raise ValueError(f"Could not segment this image: {error}") from error

    alpha = np.where(
        (mask == cv2.GC_FGD) | (mask == cv2.GC_PR_FGD),
        255,
        0,
    ).astype(np.uint8)
    alpha = cv2.GaussianBlur(alpha, (0, 0), sigmaX=0.8)

    output = Image.fromarray(np.dstack((rgb, alpha)))
    output_path.parent.mkdir(parents=True, exist_ok=True)
    output.save(output_path, format="PNG", optimize=True)


def main() -> None:
    parser = argparse.ArgumentParser(
        description="Remove a photo background locally with OpenCV GrabCut (classic computer vision; no AI model)."
    )
    parser.add_argument("image", type=Path, help="Source image (JPG, PNG, or WebP)")
    parser.add_argument(
        "-o",
        "--output",
        type=Path,
        help="Output PNG path (default: <image>-transparent.png)",
    )
    parser.add_argument(
        "--rect",
        type=parse_rect,
        help="Optional foreground rectangle in source pixels: x,y,width,height",
    )
    parser.add_argument(
        "--iterations",
        type=int,
        default=5,
        help="GrabCut refinement iterations (default: 5)",
    )
    args = parser.parse_args()
    if args.iterations < 1:
        parser.error("--iterations must be at least 1.")

    output_path = args.output or args.image.with_name(
        f"{args.image.stem}-transparent.png"
    )
    try:
        remove_background(args.image, output_path, args.rect, args.iterations)
    except (FileNotFoundError, OSError, ValueError) as error:
        parser.error(str(error))

    print(f"Transparent PNG saved to: {output_path}")


if __name__ == "__main__":
    main()
