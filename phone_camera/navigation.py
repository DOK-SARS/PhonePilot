# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Main-thread navigation state; locked travel never survives input loss."""
import math
from collections import deque

def forward(q):
    w,x,y,z=q
    a,b=-2*(x*z+w*y),2*(w*x-y*z)
    n=math.hypot(a,b)
    return (a/n,b/n) if n>1e-7 else (0,1)

# Old clients still send the three preset names.
PRESETS = {'follow': 'Z', 'independent': '', 'sight': 'XZ'}
FOLLOW_MODES = ('none', 'X', 'Y', 'Z', 'XY', 'XZ', 'YZ', 'XYZ')


class Navigation:
    def __init__(self):
        self.mode='follow';self.basis=(0,1);self.lock_id=None;self.local=None
        self.blocked=deque(maxlen=128)
    def cancel(self, inp=None):
        for ident in (self.lock_id,(inp or {}).get('lock_id')):
            if ident and ident not in self.blocked:self.blocked.append(ident)
        self.lock_id=None;self.local=None
    @property
    def axes(self):
        return PRESETS.get(self.mode, '' if self.mode == 'none' else self.mode)

    def configure(self, mode, q, inp=None, *, rebase=False):
        if not isinstance(mode, str) or (mode not in PRESETS and mode not in FOLLOW_MODES):
            raise ValueError('Unknown movement mode.')
        # While Z is off, pitch and roll toggles must not change the saved heading.
        if rebase or 'Z' in self.axes or mode == 'independent':
            self.basis = forward(q)
        self.cancel(inp)
        self.mode = mode

    def motion_options(self):
        axes = self.axes
        return dict(basis=None if 'Z' in axes else self.basis,
                    sight='X' in axes, bank='Y' in axes,
                    camera_lift='X' in axes and self.mode != 'sight')

    def locked_axes(self, inp, axes, speed):
        """Latch side/forward speeds. Motion applies the current basis at each substep."""
        ident=(inp or {}).get('lock_id')
        if not ident:
            self.cancel();return None
        if ident in self.blocked:return (0,0)
        if ident!=self.lock_id:
            self.cancel()
            x,y=axes[:2];n=max(1,math.hypot(x,y));x/=n;y/=n
            if math.hypot(x,y)<.01:
                self.blocked.append(ident);return (0,0)
            self.local=(x*speed,y*speed)
            self.lock_id=ident
        return self.local
    def status(self):
        return {'mode':self.mode,'axes':self.axes,'basis':list(self.basis),'lock_id':self.lock_id,
                'blocked_lock_id':self.blocked[-1] if self.blocked else None}
