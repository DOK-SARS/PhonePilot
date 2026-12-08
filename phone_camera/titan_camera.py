# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
import bpy
import math
import time
import json
import os
from pathlib import Path
from mathutils import Vector, Quaternion
from bpy.props import (FloatProperty, FloatVectorProperty, EnumProperty, StringProperty,
                       PointerProperty, BoolProperty)

CONTROL = 'Interactive Control Camera'
ACTIVE = None
LOCAL_ALLOWED = lambda: True
FPS = 24


def continuous(a, b):
    b = b.copy()
    if a.dot(b) < 0:
        b.negate()
    return b


def look(position, target):
    direction = Vector(target) - position
    return direction.to_track_quat('-Z', 'Y') if direction.length > 1e-8 else Quaternion()


class Motion:
    """Main-thread-independent math. Mouse input is an angular increment, never dt-scaled."""
    def __init__(self, position, rotation, cfg):
        self.p = Vector(position)
        self.q = Quaternion(rotation).normalized()
        self.v = Vector((0, 0, 0))
        self.cfg = cfg.copy()
        self.mode = cfg['mode']
        self.initialize_angles()

    def initialize_angles(self):
        f = self.q @ Vector((0, 0, -1))
        self.yaw = math.atan2(f.x, f.y)
        self.pitch = math.asin(max(-1, min(1, f.z)))

    def mouse(self, dx, dy):
        if self.mode == 'FREE':
            self.yaw += dx * self.cfg['sensitivity']
            self.pitch = max(-math.radians(85), min(math.radians(85),
                             self.pitch + dy * self.cfg['sensitivity']))

    def travel_frame(self, basis=None, sight=False, bank=False, camera_lift=False):
        """World-space directions for forward, right and lift input."""
        optical = self.q @ Vector((0, 0, -1))
        forward = Vector((optical.x, optical.y, 0))
        if forward.length < 1e-7:
            forward = Vector((math.sin(self.yaw), math.cos(self.yaw), 0))
        forward.normalize()
        world_up = Vector((0, 0, 1))
        # Measure bank from the displayed pose, including smoothing and tracking.
        if bank:
            camera_right = self.q @ Vector((1, 0, 0))
            level_right = forward.cross(world_up)
            bank_cos = camera_right.dot(level_right)
            bank_sin = camera_right.dot(level_right.cross(optical))
        if basis is not None:
            forward = Vector((basis[0], basis[1], 0))
        right = forward.cross(world_up)
        if sight:
            forward = forward * math.hypot(optical.x, optical.y) + world_up * optical.z
        lift = right.cross(forward) if camera_lift else world_up
        if bank:
            right, lift = (right * bank_cos + lift * bank_sin,
                           lift * bank_cos - right * bank_sin)
        return forward, right, lift

    def update(self, dt, keys=(), fast=False, axes=None, turn=None, basis=None, locked=None, roll=0.0, sight=False,
               bank=False, camera_lift=False):
        if dt < 0 or not math.isfinite(dt):
            raise ValueError('Invalid dt')
        # Integrate all elapsed time; small substeps bound direction/boundary error.
        n = max(1, math.ceil(dt * 240))
        h = dt / n
        for _ in range(n):
            c = self.cfg
            desired_mode = c['mode']
            if desired_mode != self.mode:
                self.mode = desired_mode
                self.initialize_angles()
            if turn is not None and self.mode == 'FREE':
                # Stick = angular velocity in radians/sec, unlike mouse deltas.
                self.yaw += turn[0] * h
                self.pitch = max(-math.radians(85), min(math.radians(85), self.pitch + turn[1] * h))
            forward, right, lift = self.travel_frame(basis, sight, bank, camera_lift)
            x, y, z = axes if axes is not None else (int('D' in keys) - int('A' in keys), int('W' in keys) - int('S' in keys), int('E' in keys) - int('Q' in keys))
            if locked is not None:
                goal = forward * locked[1] + right * locked[0]
                goal += lift * (z * c['speed'])
            else:
                goal = forward * y + right * x
                goal += lift * z
                if goal.length > 1:
                    goal.normalize()
                goal *= c['speed'] * (3 if fast else 1)
            tau = c['move_tau']
            if tau > 1e-7:
                decay = math.exp(-h / tau)
                self.p += goal * h + (self.v - goal) * tau * (1 - decay)
                self.v = goal + (self.v - goal) * decay
            else:
                self.v = goal
                self.p += goal * h
            if self.mode == 'TARGET':
                delta = Vector(c['target']) - self.p
                if delta.length < .05:
                    target_q = self.q.copy()
                else:
                    horizontal = math.hypot(delta.x, delta.y)
                    yaw = math.atan2(delta.x, delta.y) if horizontal > .0001 else self.yaw
                    pitch = max(-math.radians(85), min(math.radians(85), math.atan2(delta.z, horizontal)))
                    f = Vector((math.sin(yaw)*math.cos(pitch), math.cos(yaw)*math.cos(pitch), math.sin(pitch)))
                    target_q = f.to_track_quat('-Z', 'Y')
            else:
                f = Vector((math.sin(self.yaw) * math.cos(self.pitch),
                            math.cos(self.yaw) * math.cos(self.pitch), math.sin(self.pitch)))
                target_q = f.to_track_quat('-Z', 'Y')
                if roll:
                    target_q = target_q @ Quaternion((0, 0, 1), roll)
            alpha = 1 - math.exp(-h / c['rot_tau']) if c['rot_tau'] > 1e-7 else 1
            self.q = self.q.slerp(continuous(self.q, target_q), alpha).normalized()


def config(settings):
    return {k: (list(getattr(settings, k)) if k in ('target',)
                else getattr(settings, k)) for k in
            ('mode', 'speed', 'sensitivity', 'move_tau', 'rot_tau', 'target',
             'min_distance')}


def pose_sample(t, matrix, lens=None):
    p, q, _ = matrix.decompose()
    result = {'t': float(t), 'position': list(p), 'quaternion_wxyz': list(q.normalized())}
    if lens is not None:result['lens_mm']=float(lens)
    return result


def sample_motion(t, motion):
    return {'t': float(t), 'position': list(motion.p), 'quaternion_wxyz': list(motion.q)}


def resample(raw, duration, fps=FPS):
    if not raw or duration <= 0:
        raise ValueError('No recorded duration')
    count = max(1, math.ceil(duration * fps - 1e-8))
    result, j, previous = [], 0, None
    for i in range(count):
        t = i / fps
        while j + 1 < len(raw) and raw[j + 1]['t'] < t:
            j += 1
        a, b = raw[j], raw[min(j + 1, len(raw) - 1)]
        f = (t - a['t']) / (b['t'] - a['t']) if b['t'] > a['t'] else 0
        f = max(0, min(1, f))
        p = Vector(a['position']).lerp(Vector(b['position']), f)
        q0, q1 = Quaternion(a['quaternion_wxyz']), Quaternion(b['quaternion_wxyz'])
        q = q0.slerp(continuous(q0, q1), f).normalized()
        if previous is not None:
            q = continuous(previous, q)
        previous = q
        result.append({'frame': i + 1, 't': t, 'position': list(p), 'quaternion_wxyz': list(q)})
        if 'lens_mm' in a and 'lens_mm' in b:
            result[-1]['lens_mm']=a['lens_mm']+(b['lens_mm']-a['lens_mm'])*f
    return result


def projection(scene, data):
    return {'type': data.type, 'lens_mm': data.lens, 'sensor_width_mm': data.sensor_width,
            'sensor_height_mm': data.sensor_height, 'sensor_fit': data.sensor_fit,
            'shift_x': data.shift_x, 'shift_y': data.shift_y, 'clip_start_m': data.clip_start,
            'clip_end_m': data.clip_end, 'resolution_x': scene.render.resolution_x,
            'resolution_y': scene.render.resolution_y, 'resolution_percentage': scene.render.resolution_percentage,
            'pixel_aspect_x': scene.render.pixel_aspect_x, 'pixel_aspect_y': scene.render.pixel_aspect_y,
            'use_border': scene.render.use_border, 'use_crop_to_border': scene.render.use_crop_to_border,
            'border': [scene.render.border_min_x, scene.render.border_max_x,
                       scene.render.border_min_y, scene.render.border_max_y]}


def output_root(scene):
    root = Path(bpy.path.abspath(scene.phone_camera_settings.output_dir))
    root.mkdir(parents=True, exist_ok=True)
    return root


def action_curves(action):
    """Iterate legacy 4.x and layered 5.x action channels."""
    if hasattr(action, 'fcurves'):
        yield from action.fcurves
    else:
        for layer in action.layers:
            for strip in layer.strips:
                for bag in strip.channelbags:
                    yield from bag.fcurves


def bake(scene, control, raw, duration, cfg, source='manual_keyboard_mouse', gaps=None):
    fps = scene.render.fps / scene.render.fps_base
    frames = resample(raw, duration, fps=fps)
    i = 1
    while bpy.data.objects.get(f'Take_{i:03d}') or bpy.data.texts.get(f'Take_{i:03d}.json') or (output_root(scene) / f'Take_{i:03d}.json').exists():
        i += 1
    name = f'Take_{i:03d}'
    cam = bpy.data.objects.new(name, control.data.copy())
    cam.data.animation_data_clear()
    scene.collection.objects.link(cam)
    cam.rotation_mode = 'QUATERNION'
    action = bpy.data.actions.new(name + '_WorldPose')
    action.use_fake_user = True
    cam.animation_data_create().action = action
    for sample in frames:
        cam.location = sample['position']
        cam.rotation_quaternion = sample['quaternion_wxyz']
        cam.keyframe_insert(data_path='location', frame=sample['frame'])
        cam.keyframe_insert(data_path='rotation_quaternion', frame=sample['frame'])
        if 'lens_mm' in sample:
            cam.data.lens=sample['lens_mm']
            cam.data.keyframe_insert(data_path='lens',frame=sample['frame'])
    if cam.data.animation_data and cam.data.animation_data.action:
        for curve in action_curves(cam.data.animation_data.action):
            for key in curve.keyframe_points:key.interpolation='LINEAR'
    for curve in action_curves(action):
        for key in curve.keyframe_points:
            key.interpolation = 'LINEAR'
    intervals = [b['t'] - a['t'] for a, b in zip(raw, raw[1:])]
    payload = {'schema_version': 'titan-world-pose/1.0', 'take': name, 'input_source': source,
               'units': 'metres', 'axes': 'Blender right-handed Z-up; camera -Z forward, +Y up',
               'quaternion_order': 'wxyz', 'clock': 'monotonic relative seconds', 'fps': fps,
               'duration_seconds': duration, 'frame_count': len(frames),
               'encoded_duration_seconds': len(frames) / fps,
               'end_policy': 'samples include end boundary; output t=(frame-1)/fps < duration',
               'projection': projection(scene, cam.data), 'smoothing': cfg,
               'sample_count': len(raw), 'max_sample_interval_seconds': max(intervals, default=0),
               'sparse_sampling': max(intervals, default=0) > 1 / fps * 1.5,
               'stall_gaps': gaps or [], 'raw_samples': raw, 'frames': frames}
    from . import studio
    payload['studio_layout'] = studio.layout(scene)
    payload['object_table'] = studio.object_table(payload['studio_layout'])
    txt = bpy.data.texts.new(name + '.json')
    txt.write(json.dumps(payload, ensure_ascii=False, indent=2))
    (output_root(scene) / (name + '.json')).write_text(txt.as_string(), encoding='utf-8')
    studio.write_object_table(output_root(scene),name,payload['studio_layout'])
    cam['phonecam_take'] = True
    cam['frame_count'] = len(frames)
    cam['duration_seconds'] = len(frames) / fps
    cam['input_source'] = source
    scene.phone_camera_settings.take = name
    return cam, payload


class PHONECAM_Settings(bpy.types.PropertyGroup):
    mode: EnumProperty(name='Mode', items=[('FREE', 'Free Flight', ''), ('TARGET', 'Track Subject', '')], default='FREE')
    speed: FloatProperty(name='Move speed (m/s)', default=4, min=.1, max=50)
    sensitivity: FloatProperty(name='Mouse sensitivity (rad/pixel)', default=.002, min=.0001, max=.02, precision=4)
    move_tau: FloatProperty(name='Move smoothing (s)', default=.22, min=0, max=2)
    rot_tau: FloatProperty(name='Turn smoothing (s)', default=.09, min=0, max=2)
    target: FloatVectorProperty(name='Tracking target', default=(0, 0, 0), subtype='XYZ')
    min_distance: FloatProperty(name='Subject clearance (m)', default=0, min=0, max=50)
    duration: FloatProperty(name='Recording length (s)', default=5, min=.1, max=60)
    output_dir: StringProperty(name='Export folder', default='//output', subtype='DIR_PATH')
    status: StringProperty(default='Ready')
    seconds: FloatProperty(default=0)
    take: StringProperty(default='')


