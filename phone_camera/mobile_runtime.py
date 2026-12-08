# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Blender main-thread controller and GPU camera preview; network uses plain data only."""
from mathutils import Vector
import bpy
import gpu
import json
import math
import queue
import threading
import time
import collections
from pathlib import Path
import numpy as np
from . import titan_camera as tc
from . import lan_server
from . import studio
from .framing import FrameFormat, PRESETS
from .navigation import Navigation

ROOT = Path(__file__).resolve().parent
INSTANCE = None


def deadzone(value, zone):
    return math.copysign(max(0, (abs(value) - zone) / (1 - zone)), value)


RECORD_LIMIT = 60


class Runtime:
    def __init__(self, scene, camera, area, window, server, shared, directory):
        self.directory = directory
        self.scene = scene
        self.cam = camera
        self.project_format = FrameFormat.from_render(scene.render)
        self.live_format = self.project_format
        self.live_preset = 'project'
        self.cam['studio_start_lens']=self.cam.get('studio_start_lens',self.cam.data.lens)
        self.look_anchor=None
        self.scene.phone_camera_settings.output_dir = str(directory / 'takes')
        self.scene.phone_camera_settings.duration = RECORD_LIMIT
        self.duration = RECORD_LIMIT
        self.shared = shared
        from .video_export import ExportJobs
        self.exports = ExportJobs(directory)
        self.navigation=Navigation()
        self.shared.start_diagnostics(self.directory / 'connection-diagnostics.json')
        self.studio = studio.Studio(self)
        self.motion = self.new_motion()
        self.owner = None
        self.owner_since = 0
        self.record_start = None
        self.play_start = None
        self.raw = []
        self.gaps = []
        self.running = True
        self.last = time.monotonic()
        self.last_capture = 0
        self.last_status = 0
        self.frames = collections.deque(maxlen=60)
        self.applied = collections.deque(maxlen=600)
        self.error = ''
        self.notice = ''
        self.zone = .10
        self.turn_rate = 1.0
        self.preview_hz = 24
        self.input_paused = False
        self.stale_pauses = 0
        self.lease_expirations = 0
        from .preview_quality import PreviewQuality
        self.preview_quality = PreviewQuality()
        self.preview_buffers = {}
        
        self.width, self.height = self.live_format.fit(640)
        self.offscreen = None
        self.drawing = False
        self.window = window
        self.area = area
        space = self.area.spaces.active
        space.use_local_camera = False
        space.overlay.show_overlays = False
        space.shading.type = 'SOLID'
        space.shading.light = 'STUDIO'
        space.shading.color_type = 'MATERIAL'
        space.region_3d.view_perspective = 'CAMERA'
        self.scene.camera = self.cam
        self.servers = [server]
        self.tls = True
        threading.Thread(target=lan_server.encoder, args=(self.shared,), daemon=True).start()
        self.handler = bpy.types.SpaceView3D.draw_handler_add(self.draw, (), 'WINDOW', 'POST_PIXEL')
        self.timer_callback = self.tick
        bpy.app.timers.register(self.timer_callback, first_interval=.02)
        tc.LOCAL_ALLOWED = lambda: not self.exports.busy and not self.owner and self.play_start is None and not self.studio.reviewing and not self.studio.pending_capture
        self.update_status()

    def apply_format(self, framing):
        render = self.scene.render
        if framing != FrameFormat.from_render(render):
            framing.apply(render)
            self.studio.views.clear()
            self.last_capture = 0
            self.area.tag_redraw()

    def set_live_format(self, framing, preset=None):
        self.live_format = framing
        self.live_preset = preset or next((name for name, value in PRESETS.items() if framing == value), 'custom')
        self.apply_format(framing)

    def new_motion(self):
        bpy.context.view_layer.update()
        return tc.Motion(self.cam.matrix_world.translation, self.cam.matrix_world.to_quaternion(), tc.config(self.scene.phone_camera_settings))

    def clear_input(self, drop_owner=False, hard=True):
        self.navigation.cancel(self.shared.input)
        self.look_anchor=None
        if hasattr(self,'motion'):self.motion.initialize_angles()
        self.owner_since = time.monotonic()
        with self.shared.lock:
            self.shared.input = None
            if drop_owner:
                self.shared.owner = None
                self.shared.seq = -1
        if hard:
            self.motion.v.zero()
        if drop_owner:
            self.owner = None

    def start_record(self, body):
        if self.studio.mode != 'shoot' or self.studio.reviewing:
            raise ValueError('Return to the viewfinder first.')
        if self.record_start is not None:
            raise ValueError('Already recording.')
        self.duration = max(1, min(RECORD_LIMIT, float(body.get('duration', RECORD_LIMIT))))
        self.record_start = time.monotonic()
        self.last = self.record_start
        self.raw = [tc.pose_sample(0, self.cam.matrix_world, self.cam.data.lens)]
        self.gaps = []
        self.record_cfg = dict(self.motion.cfg, deadzone=self.zone, turn_rate=self.turn_rate)
        self.record_layout = studio.layout(self.scene)
        self.record_target = self.studio.target
        self.input_source = 'automated_protocol_test' if body.get('test') is True else 'mobile_browser'
        self.notice = 'Recording'

    def finish_record(self, now, reason='stopped'):
        if self.record_start is None:
            return
        duration = min(self.duration, now - self.record_start)
        if duration < .001:
            self.record_start = None
            return
        if self.raw[-1]['t'] < duration:
            self.raw.append(tc.pose_sample(duration, self.cam.matrix_world, self.cam.data.lens))
        camera, data = tc.bake(self.scene, self.cam, self.raw, duration, self.record_cfg,
                               source=self.input_source, gaps=self.gaps)
        data['stop_reason'] = reason
        data['recorded_start_pose'] = self.raw[0]
        data['studio_layout'] = self.record_layout
        data['studio_target'] = self.record_target
        data['object_table']=studio.object_table(self.record_layout)
        studio.write_object_table(tc.output_root(self.scene),camera.name,self.record_layout)
        text = bpy.data.texts[camera.name + '.json']
        text.clear(); text.write(json.dumps(data, ensure_ascii=False, indent=2))
        (tc.output_root(self.scene) / (camera.name + '.json')).write_text(text.as_string(), encoding='utf-8')
        self.record_start = None
        self.notice = camera.name + ' saved'
    def action(self, body):
        cmd, client = body.get('action'), body['client']
        now = time.monotonic()
        if cmd == 'cancel_export':
            return {'ok': True, 'export': self.exports.cancel(body.get('job'))}
        if getattr(self, 'exports', None) and self.exports.busy and cmd != 'release':
            raise ValueError('Wait for the export to finish before taking control.')
        if self.studio.pending_capture and cmd == 'claim':
            raise ValueError('Saving still…')
        if cmd == 'claim':
            if tc.ACTIVE or self.window.screen.is_animation_playing:
                raise ValueError('Stop camera control or playback in Blender first.')
            if self.owner and self.owner != client:
                raise ValueError('Another device has control.')
            self.owner, self.owner_since = client, now
            self.studio.resume_live()
            self.studio.mode = body.get('mode') if body.get('mode') in ('edit','shoot') else 'shoot'
            self.play_start = None
            self.scene.camera = self.cam
            self.motion = self.new_motion()
            self.navigation.configure('follow',self.motion.q)
            with self.shared.lock:
                self.shared.owner = client
                self.shared.input = None
                self.shared.seq = -1
            self.notice = 'Live view'
            return {'ok': True, 'owner': client}
        if cmd == 'export_video':
            if self.owner and self.owner != client:
                raise ValueError('Another device has control. Try exporting later.')
            if tc.ACTIVE or self.window.screen.is_animation_playing:
                raise ValueError('Stop camera control or playback in Blender before exporting.')
            if self.record_start is not None or self.studio.pending_capture:
                raise ValueError('Stop recording or wait for the still to finish saving.')
            take = body.get('take')
            camera = self.scene.objects.get(take) if isinstance(take, str) else None
            if not camera or not camera.get('phonecam_take'):
                raise ValueError('Select a valid take.')
            payload = json.loads(bpy.data.texts[take + '.json'].as_string())
            framing = FrameFormat.from_projection(payload.get('projection', {}), PRESETS['16:9'])
            job = self.exports.request(take, payload['frame_count'], payload['fps'], framing.fit(1280, multiple=2))
            if self.exports.busy:
                self.play_start = None
                self.clear_input(drop_owner=True)
            return {'ok': True, 'export': job}
        if self.owner != client:
            raise ValueError('Tap Take Control first.')
        if self.studio.pending_capture and cmd != 'release':
            raise ValueError('Saving still…')
        extension = self.studio.dispatch(body)
        if extension is not None:
            return extension
        if cmd == 'set_framing':
            if self.record_start is not None or self.studio.reviewing or self.studio.mode != 'shoot':
                raise ValueError('Return to the viewfinder and stop recording to change the aspect ratio.')
            preset = body.get('preset')
            if not isinstance(preset, str) or (preset != 'project' and preset not in PRESETS):
                raise ValueError('Choose an aspect ratio.')
            self.clear_input()
            self.set_live_format(self.project_format if preset == 'project' else PRESETS[preset], preset)
            self.update_status()
            return {'ok': True, 'framing': self.shared.status['framing']}
        elif cmd == 'halt_move':
            # Stop horizontal travel only; preserve gyro, vertical input and recording.
            with self.shared.lock:
                self.navigation.cancel(self.shared.input)
                if self.shared.input:
                    self.shared.input = dict(self.shared.input)
                    self.shared.input['axes'] = [0, 0, *self.shared.input['axes'][2:]]
                    self.shared.input['lock_id'] = None
            self.motion.v.x = 0
            self.motion.v.y = 0
        elif cmd == 'halt':
            self.clear_input()
            self.notice = 'Camera stopped'
        elif cmd in ('stop', 'release'):
            self.finish_record(now)
            self.play_start = None
            self.clear_input(drop_owner=cmd == 'release')
            if cmd == 'release':
                self.notice = 'Control released'
        elif cmd == 'record':
            if self.play_start is not None:
                raise ValueError('Stop playback first.')
            self.scene.camera = self.cam
            self.start_record(body)
        elif cmd == 'reset':
            if self.record_start is not None:
                raise ValueError('Stop recording first.')
            self.play_start = None
            self.studio.resume_live()
            self.studio.mode = 'shoot'
            self.clear_input()
            from mathutils import Matrix
            values = self.cam['start_matrix']
            self.cam.matrix_world = Matrix([values[i:i+4] for i in range(0,16,4)])
            self.cam.data.lens=self.cam['studio_start_lens']
            bpy.context.view_layer.update()
            self.motion = self.new_motion()
            self.scene.camera = self.cam
            self.scene.frame_set(1)
        elif cmd == 'play':
            if self.record_start is not None:
                raise ValueError('Stop recording first.')
            camera = self.scene.objects.get(body.get('take') or self.scene.phone_camera_settings.take)
            if not camera or not camera.get('phonecam_take'):
                raise ValueError('No takes to play.')
            resume_frame = self.scene.frame_current if self.studio.reviewing and self.studio.review_take == camera.name else 1
            if resume_frame >= camera['frame_count']:resume_frame=1
            self.studio.prepare_review(camera.name)
            self.studio.mode = 'gallery'
            self.clear_input()
            self.scene.camera = camera
            self.scene.frame_start, self.scene.frame_end = 1, camera['frame_count']
            recorded_fps = json.loads(bpy.data.texts[camera.name + '.json'].as_string())['fps']
            self.scene.render.fps = round(recorded_fps)
            self.scene.render.fps_base = round(recorded_fps) / recorded_fps
            self.play_start = now - (resume_frame - 1) / recorded_fps
            self.scene.frame_set(resume_frame)
        elif cmd=='movement_mode':
            if self.play_start is not None:raise ValueError('Stop playback first.')
            if self.record_start is not None or self.studio.reviewing:
                raise ValueError('Stop recording and return to the viewfinder.')
            with self.shared.lock:
                self.navigation.configure(body.get('mode'), self.motion.q, self.shared.input,
                                          rebase=body.get('rebase') is True)
                # Keep gyro calibration and aim intact when changing travel axes.
                if self.shared.input:
                    self.shared.input = dict(self.shared.input, axes=[0] * 5, lock_id=None, lens=None)
            self.motion.v.zero()
            self.update_status()
            return {'ok': True, 'navigation': self.navigation.status()}
        elif cmd=='save_start':
            if self.record_start is not None or self.studio.reviewing:raise ValueError('Stop recording and return to the viewfinder.')
            self.cam['start_matrix']=[v for row in self.cam.matrix_world for v in row]
            self.cam['studio_start_lens']=self.cam.data.lens
            self.notice='Start position saved'
        elif cmd=='retake':
            if self.record_start is not None:raise ValueError('Stop recording first.')
            take=body.get('take');text=bpy.data.texts.get((take or '')+'.json')
            if not text:raise ValueError('Select a take.')
            data=json.loads(text.as_string());sample=data['raw_samples'][0]
            self.studio.resume_live();self.studio.mode='shoot';self.studio.set_target(None);self.clear_input()
            self.cam.location=sample['position'];self.cam.rotation_quaternion=sample['quaternion_wxyz']
            self.cam.data.lens=sample.get('lens_mm',data['projection']['lens_mm'])
            self.set_live_format(FrameFormat.from_projection(data.get('projection', {}), self.live_format))
            self.motion=self.new_motion();self.notice='Ready for another take'
        elif cmd == 'settings':
            if self.record_start is not None:
                raise ValueError('Stop recording to change settings.')
            params = {'speed': (.1, 20), 'move_tau': (0, 1), 'rot_tau': (0, 1)}
            for key, limits in params.items():
                if key in body:
                    v = float(body[key])
                    if not math.isfinite(v):
                        raise ValueError('Invalid setting')
                    setattr(self.scene.phone_camera_settings, key, max(limits[0], min(limits[1], v)))
            self.zone = max(0, min(.4, float(body.get('deadzone', self.zone))))
            self.turn_rate = max(.1, min(2, float(body.get('turn_rate', self.turn_rate))))
        else:
            raise ValueError('Unknown action')
        return {'ok': True, 'take': self.scene.phone_camera_settings.take}

    def tick(self):
        if not self.running:
            return None
        try:
            if (self.window.scene != self.scene or self.area not in self.window.screen.areas[:]
                    or self.area.type != 'VIEW_3D' or not self.cam or self.scene.objects.get(self.cam.name) != self.cam):
                from . import stop_session
                stop_session()
                return None
            now = time.monotonic()
            dt = max(0, now - self.last)
            self.last = now
            if dt>.25:self.shared.event('blender_tick_gap',gap_ms=round(dt*1000,1))
            for _ in range(8):
                try:
                    item = self.shared.commands.get_nowait()
                except queue.Empty:
                    break
                try:
                    if now > item['expires']:
                        raise ValueError('Command timed out. Try again.')
                    item['result'] = self.action(item['body'])
                    # Action may reset the integration origin.
                    now = time.monotonic()
                    dt = max(0, now - self.last)
                    self.last = now
                except Exception as exc:
                    item['result'] = {'ok': False, 'error': str(exc)}
                item['done'].set()
            self.exports.poll()
            if self.exports.job and self.exports.job['state'] == 'queued':
                self.update_status()
                self.exports.prepare(lambda path: bpy.ops.wm.save_as_mainfile(
                    filepath=str(path), copy=True, relative_remap=True), bpy.app.binary_path)
            with self.shared.lock:
                inp = self.shared.input
            self.studio.tick()
            age = now - (inp['received'] if inp else self.owner_since)
            if self.owner and age > .4:
                self.navigation.cancel(inp)
                if not self.input_paused:
                    self.motion.v.zero();self.motion.initialize_angles()
                    self.stale_pauses += 1
                    self.shared.event('input_pause',age_ms=round(age*1000,1),client=dict(self.shared.client_health))
                    self.notice = 'Control delayed. Camera paused.'
                self.input_paused = True
                if age > 5:
                    if self.record_start is not None:self.finish_record(now, 'connection_lost')
                    self.lease_expirations += 1
                    self.shared.event('control_lease_expired',age_ms=round(age*1000,1))
                    self.notice = 'Control timed out after 5 seconds. Tap Take Control.'
                    self.play_start = None
                    self.clear_input(drop_owner=True)
                inp = None
            elif self.input_paused:
                self.input_paused = False
                if self.owner:
                    self.shared.event('input_resumed')
                    self.notice = 'Control restored. Recenter if motion is paused.'
            if self.play_start is not None:
                fps = self.scene.render.fps / self.scene.render.fps_base
                frame = 1 + int((now - self.play_start) * fps)
                self.scene.frame_set(min(self.scene.frame_end, frame))
                if now - self.play_start >= self.scene.frame_end / fps:
                    self.play_start = None
                    self.notice = 'Playback complete'
            elif self.owner and not self.studio.frozen:
                self.scene.camera = self.cam
                self.motion.cfg = tc.config(self.scene.phone_camera_settings)
                values = inp['axes'] if inp else [0] * 5
                values = [deadzone(v, self.zone) for v in values]
                look=inp.get('look') if inp else None
                roll = 0.0
                if look and not self.studio.target and self.motion.cfg['mode']=='FREE':
                    roll = look.get('roll', 0.0)
                    if self.look_anchor is None or self.look_anchor[0]!=look['session']:
                        self.motion.initialize_angles()
                        self.look_anchor=(look['session'],self.motion.yaw-look['yaw'],self.motion.pitch-look['pitch'])
                    self.motion.yaw=self.look_anchor[1]+look['yaw']
                    self.motion.pitch=max(-math.radians(85),min(math.radians(85),self.look_anchor[2]+look['pitch']))
                    values[3:]=[0,0]
                elif self.look_anchor is not None and not self.input_paused:
                    self.look_anchor=None;self.motion.initialize_angles()
                lens=inp.get('lens') if inp else None
                if lens is not None:
                    self.cam.data.lens+=(lens-self.cam.data.lens)*(1-math.exp(-min(dt,.1)/.12))
                if inp:
                    self.motion.cfg['speed'] *= inp['speed']
                locked=self.navigation.locked_axes(inp,values,self.motion.cfg['speed'])
                if self.record_start is not None:
                    dt = min(dt, max(0, self.duration - self.raw[-1]['t']))
                if self.input_paused:
                    self.motion.v.zero()
                elif dt > .25:
                    self.navigation.cancel(inp)
                    self.motion.v.zero()
                    if self.record_start is not None:
                        self.gaps.append({'from': self.raw[-1]['t'], 'to': min(now - self.record_start, self.duration), 'policy': 'hold_pose'})
                else:
                    self.motion.update(dt, axes=values[:3], turn=[v * self.turn_rate for v in values[3:]],
                                       locked=locked, roll=roll, **self.navigation.motion_options())
                self.cam.location = self.motion.p
                self.cam.rotation_quaternion = self.motion.q
                bpy.context.view_layer.update()
                if inp:
                    self.applied.append((now - inp['received']) * 1000)
                if self.record_start is not None:
                    t = min(self.duration, now - self.record_start)
                    self.raw.append(tc.pose_sample(t, self.cam.evaluated_get(bpy.context.evaluated_depsgraph_get()).matrix_world, self.cam.data.lens))
                    if t >= self.duration:
                        self.finish_record(self.record_start + self.duration, 'duration_limit')
            if self.studio.frozen or self.play_start is not None:self.navigation.cancel(inp)
            if now - self.last_status > .1:
                self.update_status()
                self.last_status = now
            self.area.tag_redraw()
        except Exception as exc:
            self.error = repr(exc)
            self.clear_input(drop_owner=True)
            self.play_start = None
            if self.record_start is not None:
                # Keep raw samples for recovery rather than continuing blind.
                (self.directory / 'recovery-raw.json').write_text(json.dumps(self.raw), encoding='utf-8')
                self.record_start = None
            self.update_status()
        return 1 / 60

    def update_status(self):
        now = time.monotonic()
        camera = self.scene.camera
        state = 'recording' if self.record_start is not None else ('playback' if self.play_start is not None else 'viewing')
        status = {'state': state, 'owner': self.owner, 'error': self.error, 'notice': self.notice,
                  'record_limit': self.duration,
                  'elapsed': now - self.record_start if self.record_start is not None else 0,
                  'take': self.scene.phone_camera_settings.take, 'takes': [o.name for o in self.scene.objects if o.get('phonecam_take')],
                  'fps': self.scene.render.fps / self.scene.render.fps_base, 'frame': self.scene.frame_current,
                  'camera': camera.name, 'lens_mm': camera.data.lens, 'pose': tc.pose_sample(0, camera.matrix_world),
                  'preview_fps_measured': ((len(self.frames) - 1) / (self.frames[-1] - self.frames[0])) if len(self.frames) > 1 else 0,
                  'preview_width': self.width, 'preview_height': self.height,
                  'input_age_at_update_ms_mean': sum(self.applied) / len(self.applied) if self.applied else None,
                  'local_active': tc.ACTIVE is not None, 'tls_available': self.tls}
        status['scene_name'] = self.scene.name
        framing = FrameFormat.from_render(self.scene.render)
        status['framing'] = {'label': framing.label, 'ratio': framing.ratio, 'preset': self.live_preset}
        status['export'] = self.exports.status()
        status['studio'] = self.studio.status()
        status['navigation']=self.navigation.status()
        travel, side, _ = self.motion.travel_frame(**self.navigation.motion_options())
        status['navigation']['directions'] = {
            'forward': list(travel), 'right': list(side),
            'lens': list(self.motion.q @ Vector((0, 0, -1))),
            'camera_right': list(self.motion.q @ Vector((1, 0, 0))),
        }
        status['settings']={'speed':self.scene.phone_camera_settings.speed,'move_tau':self.scene.phone_camera_settings.move_tau,
                            'rot_tau':self.scene.phone_camera_settings.rot_tau,'deadzone':self.zone,'turn_rate':self.turn_rate}
        status['network_error'] = getattr(self, 'network_error', '')
        status['control_health'] = {'paused':self.input_paused,'stale_pauses':self.stale_pauses,'lease_expirations':self.lease_expirations}
        status['preview_format'] = 'JPEG' if lan_server.Image is not None else 'PNG fallback'
        status['preview_limit_hz'] = self.preview_hz
        status['frame_end'] = self.scene.frame_end
        takes = [self.scene.objects[name] for name in status['takes']]
        status['take_frames'] = {o.name: o['frame_count'] for o in takes}
        status['take_durations'] = {o.name: o['duration_seconds'] for o in takes if 'duration_seconds' in o}
        with self.shared.lock:
            self.shared.status = status

    def draw(self):
        now = time.monotonic()
        if (self.exports.busy or not self.running or self.drawing or bpy.context.area != self.area or
            now - self.shared.last_frame_request > 2):
            return
        depsgraph = bpy.context.evaluated_depsgraph_get()
        camera = self.scene.camera.evaluated_get(depsgraph)
        framing = FrameFormat.from_render(self.scene.render)
        signature = tuple(round(v, 5) for row in camera.matrix_world for v in row) + (round(camera.data.lens, 4), self.scene.frame_current, framing)
        health = self.shared.client_health
        unhealthy = health.get('input_rtt_ms', 0) > 100 or health.get('loop_gap_ms', 0) > 90
        busy = self.record_start is not None or self.play_start is not None or self.studio.mode == 'edit'
        size, hz, quality = self.preview_quality.choose(now, signature, busy, unhealthy)
        if now-self.last_capture < 1/hz:
            return
        self.width, self.height = framing.fit(size)
        self.preview_hz = hz
        self.drawing = True
        render_started = time.perf_counter()
        try:
            self.last_capture = now
            key = (self.width, self.height)
            if key not in self.preview_buffers:
                if len(self.preview_buffers) >= 6:
                    self.preview_buffers.pop(next(iter(self.preview_buffers))).free()
                self.preview_buffers[key] = gpu.types.GPUOffScreen(*key)
            self.offscreen = self.preview_buffers[key]
            scene = self.scene
            projection = framing.camera_matrix(camera, depsgraph)
            space = bpy.context.space_data
            self.offscreen.draw_view3d(scene, bpy.context.view_layer, space, bpy.context.region,
                camera.matrix_world.inverted(), projection, do_color_management=True, draw_background=True)
            # Copy GPU pixels on the main thread; compression is on a worker.
            with self.offscreen.bind():
                buffer = gpu.state.active_framebuffer_get().read_color(0, 0, self.width, self.height, 4, 0, 'UBYTE')
                # Flatten GPU Buffer explicitly: its nested buffer protocol has
                # nonstandard strides; NumPy's inferred multidimensional view
                # must not be treated as packed RGBA pixels.
                original_dimensions = list(buffer.dimensions)
                buffer.dimensions = self.width * self.height * 4
                packed = np.array(buffer, dtype=np.uint8)
                rgba = packed.tobytes()
                if not (self.directory / 'buffer-check.json').exists():
                    (self.directory / 'buffer-check.json').write_text(json.dumps({'original_dimensions': original_dimensions,
                        'shape': list(packed.shape), 'bytes':len(rgba), 'first_values':packed[:24].tolist()}))
            capture_ms = (time.perf_counter() - render_started) * 1000
            self.preview_quality.observe(now, size, capture_ms)
            self.shared.push_frame(rgba, self.width, self.height, now,
                {'camera': camera.name, 'render_ms': capture_ms, 'jpeg_quality': quality,
                 'view_id': self.studio.record_view(camera, projection)})
            if self.studio.pending_capture:
                width, height = framing.fit(1280)
                still = gpu.types.GPUOffScreen(width, height)
                try:
                    still.draw_view3d(scene, bpy.context.view_layer, space, bpy.context.region,
                        camera.matrix_world.inverted(), projection, do_color_management=True, draw_background=True)
                    with still.bind():
                        pixels = gpu.state.active_framebuffer_get().read_color(0, 0, width, height, 4, 0, 'UBYTE')
                        pixels.dimensions = width * height * 4
                        still_rgba = np.array(pixels, dtype=np.uint8).tobytes()
                    metadata = self.studio.capture_metadata(camera, width, height)
                    self.studio.finish_capture(still_rgba, width, height, metadata)
                finally:
                    still.free()
            self.frames.append(now)
        except Exception as exc:
            self.error = 'Preview failed: ' + repr(exc)
            if self.studio.pending_capture:
                self.studio.pending_capture = None
                self.studio.capture_state = {'state':'error', 'error':self.error}
        finally:
            self.drawing = False

    def stop(self):
        if not self.running:
            return
        self.running = False
        self.clear_input(drop_owner=True)
        self.shared.running = False
        bpy.types.SpaceView3D.draw_handler_remove(self.handler, 'WINDOW')
        if bpy.app.timers.is_registered(self.timer_callback):
            bpy.app.timers.unregister(self.timer_callback)
        for buffer in self.preview_buffers.values():
            buffer.free()
        self.preview_buffers.clear()
        self.offscreen = None
        tc.LOCAL_ALLOWED = lambda: True
        for server in self.servers:
            server.shutdown()
            server.server_close()



