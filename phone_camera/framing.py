# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Scene output dimensions shared by live preview, Takes and the render worker."""
from dataclasses import dataclass
from fractions import Fraction
from math import isfinite


@dataclass(frozen=True)
class FrameFormat:
    width: int
    height: int
    pixel_x: float = 1.0
    pixel_y: float = 1.0

    @classmethod
    def from_render(cls, render):
        return cls(render.resolution_x, render.resolution_y, render.pixel_aspect_x, render.pixel_aspect_y)

    @classmethod
    def from_projection(cls, projection, fallback):
        try:
            result = cls(int(projection['resolution_x']), int(projection['resolution_y']),
                         float(projection.get('pixel_aspect_x', 1)), float(projection.get('pixel_aspect_y', 1)))
            if all(isfinite(v) and v > 0 for v in (result.width, result.height, result.pixel_x, result.pixel_y)):
                return result
        except (KeyError, TypeError, ValueError, OverflowError):
            pass
        return fallback

    @property
    def ratio(self):
        return (self.width * self.pixel_x) / (self.height * self.pixel_y)

    @property
    def label(self):
        ratio = Fraction(self.ratio).limit_denominator(32)
        if abs(float(ratio) - self.ratio) < 0.0005:
            if ratio == Fraction(7, 3):
                return '21:9'
            return f'{ratio.numerator}:{ratio.denominator}'
        return f'{self.ratio:.2f}:1'

    def apply(self, render):
        render.resolution_x, render.resolution_y = self.width, self.height
        render.pixel_aspect_x, render.pixel_aspect_y = self.pixel_x, self.pixel_y

    def fit(self, longest_side, multiple=1):
        width = longest_side * min(1, self.ratio)
        height = longest_side * min(1, 1 / self.ratio)
        return tuple(max(multiple, round(side / multiple) * multiple) for side in (width, height))

    def camera_matrix(self, camera, depsgraph):
        return camera.calc_matrix_camera(depsgraph, x=self.width, y=self.height,
                                         scale_x=self.pixel_x, scale_y=self.pixel_y)


PRESETS = {
    '16:9': FrameFormat(1920, 1080),
    '21:9': FrameFormat(2520, 1080),
    '1:1': FrameFormat(1080, 1080),
    '9:16': FrameFormat(1080, 1920),
}
