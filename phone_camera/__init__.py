# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Phone camera extension entry points."""
from pathlib import Path
import hashlib
import time
import tomllib
import uuid

import bpy
import bpy.utils.previews
from bpy.app.handlers import persistent
from bpy.props import EnumProperty, PointerProperty
from mathutils import Vector

from . import lan_server, mobile_runtime, setup_https, titan_camera
from .framing import FrameFormat

with Path(__file__).with_name('blender_manifest.toml').open('rb') as manifest:
    VERSION = tomllib.load(manifest)['version']
RESTART_NOTICE = 'Save your project and restart Blender to finish updating PhonePilot.'

session = None
address_options = []
pairing_previews = None


def user_directory():
    return Path(bpy.utils.extension_path_user(__package__, create=True))


def refresh_addresses():
    hosts = [ip for ip in setup_https.addresses() if ip != '127.0.0.1']
    address_options[:] = [(ip, ip, '') for ip in hosts]


def network_items(self, context):
    return address_options


def project_directory(scene):
    path = bpy.data.filepath
    if not path:
        if 'phone_camera_project' not in scene:
            scene['phone_camera_project'] = uuid.uuid4().hex
        path = scene['phone_camera_project']
    key = hashlib.sha256((path + '\0' + scene.name).encode()).hexdigest()[:24]
    directory = user_directory() / 'projects' / key
    directory.mkdir(parents=True, exist_ok=True)
    return directory


class Session:
    def __init__(self, context, source):
        self.scene = context.scene
        self.window = context.window
        self.area = context.area
        self.space = self.area.spaces.active
        self.source = source
        self.source_name = source.name
        self.previous = self.scene.camera
        self.timeline = (self.scene.frame_start, self.scene.frame_end, self.scene.frame_current,
                         self.scene.frame_subframe, self.scene.render.fps, self.scene.render.fps_base)
        space = self.space
        self.view = (space.use_local_camera, space.overlay.show_overlays, space.shading.type,
                     space.shading.light, space.shading.color_type, space.region_3d.view_perspective)
        self.cam = self.server = self.runtime = self.shared = None
        self.qr_icon = None
        self.before_save_format = None

    def start(self, ip):
        if getattr(lan_server, 'WEB_VERSION', None) != VERSION:
            raise RuntimeError(RESTART_NOTICE)
        import qrcode
        directory = project_directory(self.scene)
        certs = user_directory() / 'certs'
        setup_https.ensure(certs, [ip])
        public = user_directory() / 'phone-setup'
        public.mkdir(exist_ok=True)
        (public / 'Phone-Camera-CA.cer').write_bytes((certs / 'root-ca.cer').read_bytes())
        self.shared = lan_server.Shared()
        self.server = lan_server.start(self.shared, host=ip, port=0, cert=str(certs/'server.pem'),
                                       key=str(certs/'server-key.pem'), directory=directory)
        self.url = f'https://{ip}:{self.server.server_port}/#token={self.shared.token}'
        self.address = f'{ip}:{self.server.server_port}'
        code = qrcode.QRCode(border=4)
        code.add_data(self.url)
        rows = code.get_matrix()
        # Supply full-resolution pixels directly; thumbnail loaders can blur a dense QR.
        # Blender may redraw a popover after the session has already stopped.
        # Keep one icon alive until the extension is disabled.
        preview = pairing_previews.get('pair')
        if preview is None:
            preview = pairing_previews.new('pair')
        self.qr_icon = preview
        scale = 6
        side = len(rows) * scale
        preview.image_size = (side, side)
        black, white = (0., 0., 0., 1.), (1., 1., 1., 1.)
        pixels = []
        for row in reversed(rows):
            line = [v for cell in row for v in (black if cell else white) * scale]
            pixels.extend(line * scale)
        preview.image_pixels_float = pixels
        evaluated = self.source.evaluated_get(bpy.context.evaluated_depsgraph_get())
        data = evaluated.data.copy()
        data.animation_data_clear()
        self.cam = bpy.data.objects.new('PhonePilot · Live Camera', data)
        self.scene.collection.objects.link(self.cam)
        self.cam.rotation_mode = 'QUATERNION'
        self.cam.matrix_world = evaluated.matrix_world.normalized()
        self.cam['start_matrix'] = [v for row in self.cam.matrix_world for v in row]
        self.runtime = mobile_runtime.Runtime(self.scene, self.cam, self.area, self.window,
                                             self.server, self.shared, directory)

    def stop(self):
        try:
            if self.runtime:
                try:
                    self.runtime.finish_record(time.monotonic(), 'session_stopped')
                    if self.runtime.studio.reviewing:
                        self.runtime.studio.resume_live()
                finally:
                    self.runtime.stop()
            elif self.server:
                self.shared.running = False
                self.server.shutdown()
                self.server.server_close()
        finally:
            if self.runtime:
                self.runtime.project_format.apply(self.scene.render)
            a,b,frame,sub,fps,base = self.timeline
            self.scene.frame_start, self.scene.frame_end = a,b
            self.scene.render.fps, self.scene.render.fps_base = fps,base
            self.scene.frame_set(frame, subframe=sub)
            try:
                self.scene.camera = self.previous
            except ReferenceError:
                self.scene.camera = None
            if self.cam and self.cam in self.scene.objects[:]:
                data = self.cam.data
                bpy.data.objects.remove(self.cam, do_unlink=True)
                if not data.users:
                    bpy.data.cameras.remove(data)
            self.qr_icon = None
            try:
                space = self.space
                (space.use_local_camera, space.overlay.show_overlays, space.shading.type,
                 space.shading.light, space.shading.color_type, space.region_3d.view_perspective) = self.view
            except ReferenceError:
                pass


@persistent
def stop_session(*_):
    global session
    active, session = session, None
    if active:
        active.stop()


@persistent
def save_project_format(*_):
    if session and session.runtime:
        render = session.scene.render
        session.before_save_format = FrameFormat.from_render(render)
        session.runtime.project_format.apply(render)


@persistent
def restore_session_format(*_):
    if session and session.before_save_format is not None:
        session.before_save_format.apply(session.scene.render)
        session.before_save_format = None


def show_pairing(context):
    def draw(popup, _context):
        if not session or session.qr_icon is None:
            return
        layout = popup.layout
        layout.label(text='Scan to connect', icon='LINKED')
        row = layout.row()
        row.alignment = 'CENTER'
        row.template_icon(icon_value=session.qr_icon.icon_id, scale=12)
        layout.label(text=session.address)
        layout.label(text='Use the same network as this computer.')
        layout.operator('phonecam.action', text='iPhone setup', icon='HELP').action = 'HELP'
    context.window_manager.popover(draw, ui_units_x=19)


class PHONECAM_OT_action(bpy.types.Operator):
    bl_idname = 'phonecam.action'
    bl_label = 'PhonePilot'
    action: bpy.props.StringProperty()

    def execute(self, context):
        global session
        try:
            if self.action == 'REFRESH':
                refresh_addresses()
            elif self.action == 'START':
                if session:
                    raise ValueError('PhonePilot is already running.')
                source = context.scene.phone_camera_source or context.scene.camera
                if not source or context.scene.objects.get(source.name) != source:
                    raise ValueError('Choose a camera in this scene.')
                if source.data.type != 'PERSP':
                    raise ValueError('Choose a perspective camera.')
                ip = context.window_manager.phone_camera_address
                if not ip or ip not in setup_https.addresses():
                    raise ValueError('Connect to the local network, then refresh the address list.')
                session = Session(context, source)
                try:
                    session.start(ip)
                except Exception:
                    stop_session()
                    raise
                show_pairing(context)
            elif self.action == 'QR':
                show_pairing(context)
            elif self.action == 'HELP':
                def help_content(popup, _context):
                    layout = popup.layout
                    layout.label(text='Enable motion controls on iPhone')
                    layout.label(text='1. Open the .cer file on your iPhone.')
                    layout.label(text='2. In Settings, install the downloaded profile.')
                    layout.label(text='3. Open Settings → General → About → Certificate Trust Settings.')
                    layout.label(text='Enable full trust for this certificate, then allow motion in Safari.')
                    layout.operator('phonecam.action', text='Open Certificate Folder').action = 'CERT'
                context.window_manager.popover(help_content, ui_units_x=36)
            elif self.action == 'CERT':
                bpy.ops.wm.path_open(filepath=str(user_directory()/'phone-setup'))
            elif self.action == 'STOP':
                stop_session()
            elif self.action == 'KEEP_FORMAT':
                rt = session.runtime
                if context.scene != rt.scene or rt.studio.reviewing or rt.record_start is not None or rt.exports.busy:
                    raise ValueError('Finish recording, review, or export before applying the aspect ratio.')
                rt.project_format = rt.live_format
                rt.live_preset = 'project'
                self.report({'INFO'}, 'Aspect ratio applied. Save the project to keep it.')
            elif self.action == 'TARGET':
                rt = session.runtime
                obj = context.active_object
                if rt.studio.mode != 'shoot' or rt.record_start is not None or rt.studio.reviewing:
                    raise ValueError('Return to the viewfinder and stop recording first.')
                if not obj or obj.type == 'CAMERA' or context.scene != rt.scene:
                    raise ValueError('Select a subject in the active scene.')
                point = sum((Vector(v) for v in obj.bound_box),Vector())/8 if obj.type == 'MESH' else Vector((0,0,0))
                ident = rt.studio.select_existing(obj, point)
                rt.studio.set_target(ident)
                rt.clear_input()
        except Exception as exc:
            self.report({'ERROR'}, str(exc))
            return {'CANCELLED'}
        return {'FINISHED'}


class PHONECAM_PT_panel(bpy.types.Panel):
    bl_idname = 'PHONECAM_PT_panel'
    bl_label = 'PhonePilot'
    bl_space_type = 'VIEW_3D'
    bl_region_type = 'UI'
    bl_category = 'PhonePilot'

    def draw(self, context):
        layout = self.layout
        layout.label(text='Version ' + VERSION)
        if not session and getattr(lan_server, 'WEB_VERSION', None) != VERSION:
            layout.label(text='Restart Blender to finish updating PhonePilot.', icon='INFO')
            return
        if session:
            rt = session.runtime
            layout.label(text='Starting camera · ' + session.source_name)
            layout.label(text='Aspect ratio · ' + FrameFormat.from_render(session.scene.render).label)
            row = layout.row()
            row.enabled = (context.scene == session.scene and not rt.studio.reviewing and
                           rt.record_start is None and not rt.exports.busy and rt.live_format != rt.project_format)
            row.operator('phonecam.action', text='Apply Aspect Ratio to Project').action = 'KEEP_FORMAT'
            layout.operator('phonecam.action',text='Show Pairing Code').action = 'QR'
            layout.operator('phonecam.action',text='Open Certificate Folder').action = 'CERT'
            layout.operator('phonecam.action',text='Track Selected Object').action = 'TARGET'
            layout.operator('phonecam.action',text='Stop PhonePilot').action = 'STOP'
        else:
            layout.prop(context.scene, 'phone_camera_source', text='Starting camera')
            if not context.scene.phone_camera_source:
                cam = context.scene.camera
                layout.label(text='Scene camera · ' + (cam.name if cam else 'None'))
            row = layout.row(align=True)
            row.prop(context.window_manager, 'phone_camera_address', text='Network address')
            row.operator('phonecam.action',text='',icon='FILE_REFRESH').action = 'REFRESH'
            layout.operator('phonecam.action',text='Start PhonePilot').action = 'START'


def register():
    global pairing_previews
    refresh_addresses()
    pairing_previews = bpy.utils.previews.new()
    for cls in (titan_camera.PHONECAM_Settings, PHONECAM_OT_action, PHONECAM_PT_panel):
        bpy.utils.register_class(cls)
    bpy.types.Scene.phone_camera_settings = PointerProperty(type=titan_camera.PHONECAM_Settings)
    bpy.types.Scene.phone_camera_source = PointerProperty(type=bpy.types.Object,
        poll=lambda scene,obj: obj.type=='CAMERA' and scene.objects.get(obj.name)==obj)
    bpy.types.WindowManager.phone_camera_address = EnumProperty(items=network_items)
    bpy.app.handlers.load_pre.append(stop_session)
    bpy.app.handlers.save_pre.append(save_project_format)
    bpy.app.handlers.save_post.append(restore_session_format)
    bpy.app.handlers.save_post_fail.append(restore_session_format)


def unregister():
    global pairing_previews
    stop_session()
    bpy.utils.previews.remove(pairing_previews)
    pairing_previews = None
    bpy.app.handlers.load_pre.remove(stop_session)
    bpy.app.handlers.save_pre.remove(save_project_format)
    bpy.app.handlers.save_post.remove(restore_session_format)
    bpy.app.handlers.save_post_fail.remove(restore_session_format)
    del bpy.types.WindowManager.phone_camera_address
    del bpy.types.Scene.phone_camera_source
    del bpy.types.Scene.phone_camera_settings
    for cls in (PHONECAM_PT_panel, PHONECAM_OT_action, titan_camera.PHONECAM_Settings):
        bpy.utils.unregister_class(cls)
