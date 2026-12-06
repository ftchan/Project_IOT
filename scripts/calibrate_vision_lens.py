"""Generate the workstation lens profile from photographs of a flat checkerboard."""

import argparse
import os
from pathlib import Path
import sys
from tempfile import NamedTemporaryFile

import cv2
import numpy as np

from server.vision import image_from_bytes
from server.vision_lens import LENS_PROFILE, LensCalibration


def calibrate(directory: Path, pattern: tuple[int, int], name: str):
    columns, rows = pattern
    grid = np.zeros((columns * rows, 3), dtype=np.float32)
    grid[:, :2] = np.mgrid[0:columns, 0:rows].T.reshape(-1, 2)
    corners = []
    image_size = None
    for path in sorted(directory.iterdir()):
        if not path.is_file() or path.suffix.lower() not in {".jpg", ".jpeg", ".png"}:
            continue
        image = image_from_bytes(path.read_bytes())
        gray = cv2.cvtColor(image, cv2.COLOR_BGR2GRAY)
        found, points = cv2.findChessboardCornersSB(gray, pattern)
        if not found:
            print(f"未找到完整棋盘格，跳过 {path.name}", file=sys.stderr)
            continue
        if image_size is not None and image_size != gray.shape[::-1]:
            raise ValueError(f"标定照片分辨率不一致：{path.name}")
        image_size = gray.shape[::-1]
        if any(np.allclose(points, prior, rtol=0, atol=1) or np.allclose(points[::-1], prior, rtol=0, atol=1)
               for prior in corners):
            continue
        corners.append(points)
    if image_size is None or len(corners) < 8:
        raise ValueError(f"需要至少 8 张不同角度或位置的有效棋盘格照片，找到 {len(corners)} 张")
    error, matrix, coefficients, _, _ = cv2.calibrateCamera([grid] * len(corners), corners, image_size, None, None)
    if not np.isfinite(error):
        raise ValueError("标定结果不稳定，请重新采集棋盘格照片")
    lens = LensCalibration(name=name, imageSizePx=image_size, cameraMatrix=matrix.tolist(),
                           distCoeffs=coefficients.ravel().tolist())
    return lens, error, len(corners)


def write_profile(output: Path, lens: LensCalibration):
    output.parent.mkdir(parents=True, exist_ok=True)
    with NamedTemporaryFile(mode="w", encoding="utf-8", dir=output.parent, delete=False) as file:
        temporary = Path(file.name)
        try:
            file.write(lens.model_dump_json(indent=2) + "\n")
            file.close()
            os.replace(temporary, output)
        finally:
            temporary.unlink(missing_ok=True)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("images", type=Path, help="包含标定照片的目录")
    parser.add_argument("--corners", nargs=2, type=int, required=True, metavar=("COLUMNS", "ROWS"),
                        help="棋盘格的内角点列数和行数")
    parser.add_argument("--name", default="工作站相机", help="界面显示的标定名称")
    parser.add_argument("--output", type=Path, default=LENS_PROFILE, help="标定输出 JSON 路径")
    args = parser.parse_args()
    columns, rows = args.corners
    if min(columns, rows) < 3:
        parser.error("棋盘格每边至少需要 3 个内角点")
    try:
        lens, error, count = calibrate(args.images, (columns, rows), args.name)
        write_profile(args.output, lens)
    except (OSError, ValueError, cv2.error) as error:
        parser.exit(1, f"标定失败。{error}\n")
    print(f"使用 {count} 张照片，RMS 重投影误差 {error:.3f} px。已保存到 {args.output}")


if __name__ == "__main__":
    main()
