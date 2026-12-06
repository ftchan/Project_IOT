"""Load a workstation camera calibration and correct radial and tangential distortion."""

import os
from pathlib import Path
from typing import Annotated

import cv2
import numpy as np
from pydantic import BaseModel, ConfigDict, Field, FiniteFloat, StrictInt, ValidationError, model_validator

LENS_PROFILE = Path(__file__).resolve().parents[1] / "var" / "vision-lens.json"
ImageDimension = Annotated[StrictInt, Field(ge=200)]
MatrixRow = tuple[FiniteFloat, FiniteFloat, FiniteFloat]


class LensCalibration(BaseModel):
    model_config = ConfigDict(extra="forbid", str_strip_whitespace=True)

    name: str = Field(min_length=1, max_length=80)
    imageSizePx: tuple[ImageDimension, ImageDimension]
    cameraMatrix: tuple[MatrixRow, MatrixRow, MatrixRow]
    distCoeffs: tuple[FiniteFloat, ...]

    @model_validator(mode="after")
    def check_camera_model(self):
        (fx, skew, cx), (yx, fy, cy), last = self.cameraMatrix
        width, height = self.imageSizePx
        if (fx <= 0 or fy <= 0 or skew != 0 or yx != 0 or last != (0, 0, 1) or
                not (0 <= cx < width and 0 <= cy < height)):
            raise ValueError("相机内参矩阵无效")
        if len(self.distCoeffs) not in (4, 5, 8, 12, 14):
            raise ValueError("畸变系数数量应为 4、5、8、12 或 14")
        return self

    def check_image_size(self, size):
        width, height = size
        ref_width, ref_height = self.imageSizePx
        if abs(width * ref_height - height * ref_width) > max(ref_width, ref_height):
            raise ValueError(f"照片分辨率 {width}×{height} 与镜头标定 {ref_width}×{ref_height} 的宽高比不一致")

    def correct(self, work):
        width, height = work.shape[1::-1]
        ref_width, ref_height = self.imageSizePx
        scale = np.diag([width / ref_width, height / ref_height, 1.0])
        matrix = scale @ np.asarray(self.cameraMatrix, dtype=np.float64)
        coefficients = np.asarray(self.distCoeffs, dtype=np.float64)
        try:
            return cv2.undistort(work, matrix, coefficients, newCameraMatrix=matrix)
        except cv2.error as error:
            raise ValueError("镜头去畸变失败，请检查相机标定参数") from error


def load_lens_calibration(*, required=False):
    configured_path = os.environ.get("IOT_VISION_LENS_PROFILE")
    path = Path(configured_path) if configured_path else LENS_PROFILE
    try:
        return LensCalibration.model_validate_json(path.read_bytes())
    except FileNotFoundError as error:
        if required or configured_path:
            raise ValueError("找不到工作站镜头标定文件") from error
        return None
    except (OSError, ValidationError) as error:
        raise ValueError("无法读取镜头标定文件，请检查图像尺寸、相机内参和畸变系数") from error
