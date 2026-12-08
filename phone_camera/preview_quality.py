# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Conservative idle-detail policy; moving and recording keep the original preview budget."""
class PreviewQuality:
    def __init__(self):
        self.signature = None
        self.changed_at = 0.0
        self.cooldown_until = 0.0

    def choose(self, now, signature, busy=False, unhealthy=False):
        if signature != self.signature or busy:
            self.signature = signature
            self.changed_at = now
        detail = not busy and not unhealthy and now >= self.cooldown_until and now-self.changed_at >= 1.0
        return (960, 3, 82) if detail else (640, 24, 75)

    def observe(self, now, width, capture_ms):
        if width > 640 and capture_ms > 25:
            self.cooldown_until = now + 30
