# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Render the requested Take from an isolated snapshot, never save the source blend."""
import json
import sys
import threading
import os
import time
from pathlib import Path
import bpy

ROOT = Path(__file__).resolve().parent
sys.path.insert(0, str(ROOT))
from video_export import write_json
from framing import FrameFormat, PRESETS

folder = Path(sys.argv[sys.argv.index('--') + 1])
request = json.loads((folder / 'request.json').read_text(encoding='utf-8'))
progress = folder / 'progress.json'
def watch_cancel():
    while True:
        if (folder / 'cancel.request').exists():
            os._exit(2)  # This isolated render worker only; never the interactive Blender.
        time.sleep(.2)
threading.Thread(target=watch_cancel, daemon=True).start()
video = folder / request.get('filename', 'video.mp4')

def report(state, frame=0, error=''):
    write_json(progress, dict(state=state, frame=frame,
                             progress=100 if state == 'complete' else min(99, round(frame / request['total'] * 100)),
                             error=error))

def set_output_format(scene, file_format):
    settings = scene.render.image_settings
    if hasattr(settings, 'media_type'):
        settings.media_type = 'VIDEO' if file_format == 'FFMPEG' else 'IMAGE'
    settings.file_format = file_format


def configure_preview(scene):
    scene.render.engine = 'BLENDER_WORKBENCH'
    scene.render.resolution_percentage = 100
    scene.display.shading.light = 'STUDIO'
    scene.display.shading.color_type = 'MATERIAL'
    scene.display.shading.show_shadows = True
    scene.display.shading.show_cavity = True
    scene.display.render_aa = '8'


try:
    import importlib
    sys.path.insert(0,str(ROOT.parent))
    studio = importlib.import_module(ROOT.name + '.studio')
    scene = bpy.context.scene
    name = request['take']
    camera = scene.objects[name]
    payload = json.loads(bpy.data.texts[name + '.json'].as_string())
    studio.apply_layout(scene, payload.get('studio_layout', []))
    scene.camera = camera
    scene.frame_start = 1
    scene.frame_end = payload['frame_count']
    scene.frame_step = 1
    scene.render.fps = round(payload['fps'])
    scene.render.fps_base = round(payload['fps']) / payload['fps']
    configure_preview(scene)
    framing = FrameFormat.from_projection(payload.get('projection', {}), PRESETS['16:9'])
    size = framing.fit(1280, multiple=2)
    scene.render.resolution_x, scene.render.resolution_y = size
    scene.render.pixel_aspect_x = scene.render.pixel_aspect_y = 1
    scene.render.use_border = False
    scene.render.use_sequencer = False
    scene.render.use_compositing = False
    set_output_format(scene, 'FFMPEG')
    scene.render.ffmpeg.format = 'MPEG4'
    scene.render.ffmpeg.codec = 'H264'
    scene.render.ffmpeg.audio_codec = 'NONE'
    scene.render.filepath = str(video)
    def frame_done(s, *_):
        report('rendering', s.frame_current)
    bpy.app.handlers.render_write.append(frame_done)
    report('rendering')
    bpy.ops.render.render(animation=True)
    bpy.app.handlers.render_write.remove(frame_done)
    clip = bpy.data.movieclips.load(str(video))
    if clip.frame_duration != payload['frame_count'] or tuple(clip.size) != size:
        raise RuntimeError('Video dimensions or frame count did not match the take.')
    report('complete', payload['frame_count'])
except Exception as exc:
    report('error', error='Video export failed: ' + str(exc))
    raise
