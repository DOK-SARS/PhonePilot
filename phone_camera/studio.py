# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Small, local scene-editing layer. All Blender access is on the main thread."""
import bpy
import math
import json
import time
import uuid
import collections
import threading
import queue
from pathlib import Path
from mathutils import Vector, Matrix
from . import titan_camera as tc
from . import lan_server
from .framing import FrameFormat

ROOT = Path(__file__).resolve().parent
KINDS = {'box': 'Box', 'sphere': 'Sphere', 'pillar': 'Pillar', 'person': 'Person', 'car': 'Car'}
COLORS = {'box': (.52,.36,.19,1), 'sphere': (.3,.55,.7,1), 'pillar': (.6,.65,.7,1),
          'person': (.95,.55,.12,1), 'car': (.2,.48,.6,1)}
PALETTE = [('yellow','Yellow','#E5B83D'),('blue','Blue','#388CDD'),('pink','Pink','#E677A9'),
           ('green','Green','#53B77B'),('orange','Orange','#E88135'),('purple','Purple','#9666D4'),
           ('cyan','Cyan','#38B9C4'),('red','Red','#D74F55'),('lime','Lime','#ACC948'),
           ('lavender','Lavender','#B29BCD'),('brown','Brown','#98684A'),('gray','Gray','#9DA7B1')]
LEGACY_COLOR_KEYS={'box':'brown','sphere':'blue','pillar':'gray','person':'yellow','car':'cyan'}

def palette_color(key):
    item=next((p for p in PALETTE if p[0]==key),None)
    if item is None:raise ValueError('Choose a color.')
    channels=[int(item[2][i:i+2],16)/255 for i in (1,3,5)]
    return [v/12.92 if v<=.04045 else ((v+.055)/1.055)**2.4 for v in channels]+[1]

def next_color(scene):
    # Reserve the old category colors too, without recoloring legacy Takes.
    counts=collections.Counter(o.get('studio_color_key') if o.get('studio_color_key') not in (None,'legacy')
                               else LEGACY_COLOR_KEYS[o['studio_kind']] for o in props(scene))
    return min(PALETTE,key=lambda p:counts[p[0]])[0]

def set_color(obj, key=None, rgba=None):
    color=palette_color(key) if key else list(rgba or COLORS[obj['studio_kind']])
    matname='PhonePropColor-'+('-'.join(f'{v:.6f}' for v in color))
    mat=bpy.data.materials.get(matname) or bpy.data.materials.new(matname)
    mat.diffuse_color=color
    obj.data.materials.clear();obj.data.materials.append(mat)
    obj['studio_color']=color;obj['studio_color_key']=key or 'legacy'

def object_table(value):
    return [{'id':o['id'],'name':o['name'],'kind':KINDS.get(o['kind'],o['kind']),
             'color':next(p[1] for p in PALETTE if p[0]==(o.get('color_key') if o.get('color_key') not in (None,'legacy') else LEGACY_COLOR_KEYS[o['kind']])),
             'color_rgba':o.get('color',list(COLORS[o['kind']])),
             'position_m':o['position'],'geometry_version':o.get('geometry_version',1)} for o in value]

def write_object_table(root, name, value):
    rows=object_table(value)
    atomic_json(root/(name+'-objects.json'),{'take':name,'objects':rows})
    lines=[f'{name} Object guide','Colors identify stand-ins. Use the intended materials and wardrobe in the final shot.','']
    for o in rows:lines.append(f"{o['color']} {o['kind']} → {o['name']} (ID: {o['id']})")
    if len({o['color'] for o in rows})<len(rows):lines.append('\nSome stand-ins share a color. Identify them by name and position.')
    (root/(name+'-objects.txt')).write_text('\n'.join(lines),encoding='utf-8-sig')

def atomic_json(path, value):
    path = Path(path)
    path.parent.mkdir(parents=True, exist_ok=True)
    temporary = path.with_suffix('.tmp')
    temporary.write_text(json.dumps(value, ensure_ascii=False, indent=2), encoding='utf-8')
    temporary.replace(path)

def finite_vector(value, size=3):
    if not isinstance(value, (list, tuple)) or len(value) != size:
        raise ValueError('Wrong number of values.')
    values = [float(x) for x in value]
    if any(not math.isfinite(x) for x in values):
        raise ValueError('Enter finite numbers.')
    return values

def collection(scene):
    col = next((c for c in scene.collection.children if c.get('phone_camera_owned')), None)
    if col is None:
        col = bpy.data.collections.new('Phone Studio Props')
        col['phone_camera_owned'] = True
        scene.collection.children.link(col)
    return col

def props(scene):
    return [o for o in scene.objects if o.get('phonecam_prop_id')]

def layout(scene):
    return [{'id': o['phonecam_prop_id'], 'kind': o['studio_kind'], 'name': o.get('studio_label',o.name),
             'geometry_version':o.get('studio_geometry_version',1),'color_key':o.get('studio_color_key','legacy'),
             'color':list(o.get('studio_color',COLORS[o['studio_kind']])),
             'position': list(o.location), 'rotation': list(o.rotation_euler), 'scale': list(o.scale)}
            for o in props(scene)]

def create_prop(scene, kind, position, ident=None, name=None, geometry_version=2, color_key=None, color=None):
    if kind not in KINDS:
        raise ValueError('Unsupported object type.')
    vertices, faces = [], []
    def box(center, size):
        offset = len(vertices)
        vertices.extend(tuple(center[i]+v[i]*size[i]/2 for i in range(3)) for v in
                        [(-1,-1,-1),(1,-1,-1),(1,1,-1),(-1,1,-1),(-1,-1,1),(1,-1,1),(1,1,1),(-1,1,1)])
        faces.extend(tuple(offset+i for i in f) for f in [(0,3,2,1),(4,5,6,7),(0,1,5,4),(1,2,6,5),(2,3,7,6),(3,0,4,7)])
    def cylinder(center, radius, height, horizontal=False):
        n=16;offset=len(vertices)
        for z in (-height/2,height/2):
            vertices.extend((center[0]+z,center[1]+radius*math.cos(i*math.tau/n),center[2]+radius*math.sin(i*math.tau/n)) if horizontal else
                            (center[0]+radius*math.cos(i*math.tau/n),center[1]+radius*math.sin(i*math.tau/n),center[2]+z) for i in range(n))
        faces.extend([(offset+i,offset+(i+1)%n,offset+n+(i+1)%n,offset+n+i) for i in range(n)])
        faces.extend([tuple(offset+i for i in reversed(range(n))),tuple(offset+n+i for i in range(n))])
    def sphere(center, radius):
        n=16;m=8;offset=len(vertices)
        for j in range(m+1):
            a=math.pi*j/m
            vertices.extend((center[0]+radius*math.sin(a)*math.cos(i*math.tau/n),center[1]+radius*math.sin(a)*math.sin(i*math.tau/n),center[2]+radius*math.cos(a)) for i in range(n))
        for j in range(m):
            faces.extend((offset+j*n+i,offset+j*n+(i+1)%n,offset+(j+1)*n+(i+1)%n,offset+(j+1)*n+i) for i in range(n))
    if kind=='box': box((0,0,.5),(1,1,1))
    elif kind=='sphere': sphere((0,0,.5),.5)
    elif kind=='pillar': cylinder((0,0,1.5),.4,3)
    elif kind=='person':
        if geometry_version==1:
            box((-.15,0,.45),(.2,.25,.9));box((.15,0,.45),(.2,.25,.9))
            box((0,0,1.18),(.55,.3,.6));sphere((0,0,1.67),.2)
        else:
            cylinder((0,0,.70),.25,1.4);sphere((0,0,1.63),.23)
    elif kind=='car':
        box((0,0,.78 if geometry_version!=1 else .65),(1.8,4.2,1.05 if geometry_version!=1 else .65))
        if geometry_version==1:box((0,-.1,1.22),(1.5,2.1,.65))
        for x in (-.85,.85):
            for y in (-1.35,1.35):
                if geometry_version==1:box((x,y,.32),(.25,.65,.65))
                else:cylinder((x,y,.35),.35,.25,horizontal=True)
    mesh=bpy.data.meshes.new('Studio '+kind);mesh.from_pydata(vertices,[],faces);mesh.update()
    if name is None:
        used={o.get('studio_label',o.name) for o in props(scene)};n=1
        while f'{KINDS[kind]} {n:02d}' in used:n+=1
        name=f'{KINDS[kind]} {n:02d}'
    if geometry_version!=1 and color_key is None and color is None:color_key=next_color(scene)
    obj=bpy.data.objects.new(name,mesh);collection(scene).objects.link(obj)
    obj.location=position;obj['phonecam_prop_id']=ident or uuid.uuid4().hex;obj['studio_kind']=kind
    obj['studio_label']=name;obj['studio_geometry_version']=geometry_version
    set_color(obj,color_key if color_key!='legacy' else None,color)
    return obj

def apply_layout(scene, value):
    # This layer can only remove objects explicitly created by Phone Studio.
    for obj in props(scene):
        mesh=obj.data;bpy.data.objects.remove(obj,do_unlink=True)
        if mesh.users==0:bpy.data.meshes.remove(mesh)
    for item in value:
        obj=create_prop(scene,item['kind'],item['position'],item['id'],item['name'],
                        item.get('geometry_version',1),item.get('color_key'),item.get('color'))
        obj.rotation_euler=item['rotation'];obj.scale=item['scale']
    bpy.context.view_layer.update()

class Studio:
    def __init__(self, runtime):
        self.rt=runtime;self.mode='shoot';self.selected=None;self.target=None
        self.reviewing=False;self.review_take=None;self.undo=collections.deque(maxlen=30)
        self.views=collections.OrderedDict();self.pending_capture=None;self.capture_results=queue.Queue()
        self.capture_state=None;self.selection_point=None;self.layout_revision=0
        self.saved_cfg=(runtime.scene.phone_camera_settings.mode,list(runtime.scene.phone_camera_settings.target),runtime.scene.phone_camera_settings.min_distance)
        self.external = {}
        # A new connection starts in manual camera mode; no invisible stale lock.
        runtime.scene.phone_camera_settings.mode='FREE'
        self.working=layout(runtime.scene)
        (self.rt.directory/'snapshots').mkdir(exist_ok=True)
        self.shots=[]
        for path in sorted((self.rt.directory/'snapshots').glob('*.json')):
            try:
                data=json.loads(path.read_text(encoding='utf-8'));self.shots.append(self.shot_summary(data))
            except (ValueError,KeyError):pass

    @staticmethod
    def shot_summary(data):
        return {k:data[k] for k in ('id','created','camera','take','frame','width','height')}

    @property
    def frozen(self):return self.mode!='shoot' or self.reviewing or self.pending_capture is not None

    def object(self, ident=None):
        key = ident or self.selected
        if key in self.external:
            obj = self.external[key][0]
            try:
                return obj if self.rt.scene.objects.get(obj.name) == obj else None
            except ReferenceError:
                return None
        return next((o for o in props(self.rt.scene) if o['phonecam_prop_id']==(ident or self.selected)),None)

    def editable(self):
        if self.rt.record_start is not None or self.rt.play_start is not None or self.reviewing:
            raise ValueError('Return to the viewfinder to edit the set.')
        if self.mode!='edit':raise ValueError('Open Props first.')

    def history(self):self.undo.append(layout(self.rt.scene))

    def persist(self):
        self.working=layout(self.rt.scene)
        self.rt.scene['studio_working_layout']=json.dumps(self.working,ensure_ascii=False)
        self.layout_revision+=1
        if self.target and not self.object(self.target):self.set_target(None)

    def select_existing(self, obj, local_point):
        obj = obj.original
        ident = f"scene:{obj.session_uid}"
        self.external[ident] = (obj, local_point.copy())
        self.selected = ident
        return ident

    def aim_point(self, obj, ident):
        if ident in self.external:
            return self.external[ident][1]
        box = [Vector(v) for v in obj.bound_box]
        center = sum(box, Vector()) / 8
        if obj.get("studio_kind") == "person":
            center.z = max(v.z for v in box) * .75
        return center

    def set_target(self, ident):
        if ident and not self.object(ident):raise ValueError('Select a scene object.')
        if ident and not self.target:
            s=self.rt.scene.phone_camera_settings;self.saved_cfg=(s.mode,list(s.target),s.min_distance)
        self.target=ident
        s=self.rt.scene.phone_camera_settings
        if not ident:
            s.mode,s.target,s.min_distance=self.saved_cfg
            # Unlocked camera continues from its current orientation.
            s.mode='FREE'
        self.rt.look_anchor=None
        self.rt.motion=self.rt.new_motion()

    def tick(self):
        if self.pending_capture and time.monotonic()-self.pending_capture['requested']>8:
            self.pending_capture=None
            self.capture_state={'state':'error','error':'Capture timed out. Keep the Blender window visible and try again.'}
        if self.selected and not self.object(self.selected):
            self.selected = None
        if self.target:
            obj=self.object(self.target)
            if obj is None:self.set_target(None)
            elif not self.reviewing and self.rt.play_start is None:
                center=self.aim_point(obj, self.target)
                s=self.rt.scene.phone_camera_settings;s.target=obj.matrix_world@center;s.mode='TARGET';s.min_distance=0
        while not self.capture_results.empty():
            result=self.capture_results.get_nowait();self.capture_state=result
            if result['state']=='done':
                self.shots.append(self.shot_summary(result['metadata']));self.rt.notice='Saved to Library → Stills'
            else:self.rt.notice=result['error']
        self.project_selection()

    def project_selection(self):
        self.selection_point=None;self.direction_point=None;self.target_point=None
        obj=self.object()
        cam=self.rt.scene.camera
        if cam is None:return
        depsgraph = bpy.context.evaluated_depsgraph_get()
        cam = cam.evaluated_get(depsgraph)
        matrix = FrameFormat.from_render(self.rt.scene.render).camera_matrix(cam, depsgraph)
        watched=self.object(self.target) if self.target else None
        if watched:
            center=watched.matrix_world@self.aim_point(watched,self.target)
            v=matrix@cam.matrix_world.inverted()@center.to_4d()
            if v.w>0:self.target_point=[(v.x/v.w+1)/2,(1-v.y/v.w)/2]
        if obj is None:return
        center=obj.matrix_world@self.aim_point(obj,self.selected)
        v=matrix@cam.matrix_world.inverted()@center.to_4d()
        if v.w>0:
            self.selection_point=[(v.x/v.w+1)/2,(1-v.y/v.w)/2]
            local=(sum((Vector(v) for v in obj.bound_box),Vector())/8)+Vector((0,-1,0))
            ahead=matrix@cam.matrix_world.inverted()@(obj.matrix_world@local).to_4d()
            if ahead.w>0:self.direction_point=[(ahead.x/ahead.w+1)/2,(1-ahead.y/ahead.w)/2]

    def status(self):
        objects = layout(self.rt.scene)
        for key in dict.fromkeys((self.selected, self.target)):
            if key in self.external:
                obj = self.object(key)
                if obj is not None:
                    objects.append(dict(id=key, name=obj.name, external=True))
        return {'mode':self.mode,'selected':self.selected,'target':self.target,'reviewing':self.reviewing,'palette':PALETTE,
                'review_take':self.review_take,'objects':objects,'undo_count':len(self.undo),
                'selection_point':self.selection_point,'target_point':getattr(self,'target_point',None),'direction_point':getattr(self,'direction_point',None),'layout_revision':self.layout_revision,
                'shots':self.shots[-100:],'capture': {k:v for k,v in (self.capture_state or {}).items() if k!='metadata'}}

    def record_view(self, camera, projection):
        ident=str(time.monotonic_ns())
        self.views[ident]=(camera.matrix_world.copy(),projection.copy(),self.layout_revision,time.monotonic())
        while len(self.views)>32:self.views.popitem(last=False)
        return ident

    def ray(self, body):
        entry=self.views.get(body.get('view_id'))
        if not entry or time.monotonic()-entry[3]>3 or entry[2]!=self.layout_revision:
            raise ValueError('The view changed. Tap the object again.')
        x,y=finite_vector(body.get('point'),2)
        if not (0<=x<=1 and 0<=y<=1):raise ValueError('Tap inside the camera frame.')
        world,projection,_,_=entry;inv=projection.inverted()
        a=inv@Vector((2*x-1,1-2*y,-1,1));b=inv@Vector((2*x-1,1-2*y,1,1))
        a=world@(a/a.w);b=world@(b/b.w)
        return a.to_3d(),(b-a).to_3d().normalized()

    def resume_live(self):
        if self.reviewing:
            apply_layout(self.rt.scene,self.working);self.layout_revision+=1
            self.rt.apply_format(self.rt.live_format)
        self.reviewing=False;self.review_take=None;self.rt.play_start=None
        self.rt.scene.camera=self.rt.cam;self.rt.clear_input();self.rt.motion=self.rt.new_motion()

    def prepare_review(self, take):
        if not self.reviewing:self.working=layout(self.rt.scene)
        data=json.loads(bpy.data.texts[take+'.json'].as_string())
        apply_layout(self.rt.scene,data.get('studio_layout',[]));self.layout_revision+=1
        self.rt.apply_format(FrameFormat.from_projection(data.get('projection', {}), self.rt.live_format))
        self.reviewing=True;self.review_take=take

    def dispatch(self, body):
        cmd=body['action'];r=self.rt
        if cmd=='studio_mode':
            if r.record_start is not None:raise ValueError('Stop recording first.')
            if self.pending_capture:raise ValueError('Capturing still…')
            mode=body.get('mode')
            if mode not in ('edit','shoot','gallery'):raise ValueError('Unknown mode.')
            if mode!='gallery':self.resume_live()
            else:r.play_start=None
            self.mode=mode;r.clear_input()
        elif cmd=='studio_locate':
            self.editable();obj=self.object(body.get('object'))
            if obj is None:raise ValueError('Select an object first.')
            bpy.context.view_layer.update()
            center=sum((obj.matrix_world @ Vector(v) for v in obj.bound_box),Vector())/8
            radius=max((obj.matrix_world @ Vector(v)-center).length for v in obj.bound_box)
            q=r.cam.matrix_world.to_quaternion();forward=q @ Vector((0,0,-1))
            # Fit both vertical and horizontal lens limits without moving the object.
            frame=r.cam.data.view_frame(scene=r.scene)
            slope=min(max(abs(v.x/v.z) for v in frame),max(abs(v.y/v.z) for v in frame))
            distance=max(2,radius*1.3/max(.05,slope))
            r.clear_input();r.cam.location=center-forward*distance
            bpy.context.view_layer.update();r.motion=r.new_motion()
        elif cmd=='studio_add':
            self.editable()
            if len(props(r.scene))>=30:raise ValueError('You can place up to 30 stand-ins.')
            if body.get('kind') not in KINDS:raise ValueError('Unknown object type.')
            origin,direction=self.ray(body)
            hit,pos,normal,_,obj,_=r.scene.ray_cast(bpy.context.evaluated_depsgraph_get(),origin,direction,distance=r.cam.data.clip_end)
            if not hit or normal.z<.65 or obj.get('phonecam_prop_id'):raise ValueError('Tap an open patch of ground.')
            self.history();new=create_prop(r.scene,body['kind'],pos);self.selected=new['phonecam_prop_id'];self.persist()
        elif cmd=='studio_select':
            if r.record_start is not None or self.reviewing or self.mode not in ('edit','shoot'):
                raise ValueError('Stop recording or playback before choosing a subject.')
            ident=body.get('object')
            if not ident:
                origin,direction=self.ray(body)
                hit,point,_,_,obj,matrix=r.scene.ray_cast(bpy.context.evaluated_depsgraph_get(),origin,direction,distance=r.cam.data.clip_end)
                if hit:
                    ident=obj.get('phonecam_prop_id')
                    if not ident:
                        if r.scene.objects.get(obj.original.name) != obj.original or matrix != obj.matrix_world:
                            raise ValueError('Place a stand-in here to use as the tracking target.')
                        ident=self.select_existing(obj, matrix.inverted_safe() @ point)
            if not ident or not self.object(ident):raise ValueError('Tap a visible object in the frame.')
            self.selected=ident
        elif cmd=='studio_identity':
            self.editable();obj=self.object(body.get('object'))
            if obj is None or not obj.get('phonecam_prop_id'):raise ValueError('Only stand-ins added with PhonePilot can be edited here.')
            label=body.get('name',obj.get('studio_label',obj.name))
            if not isinstance(label,str) or not 1<=len(label.strip())<=40 or any(ord(c)<32 for c in label):
                raise ValueError('Use 1–40 visible characters for the name.')
            key=body.get('color_key',obj.get('studio_color_key','legacy'))
            if key!='legacy':palette_color(key)
            self.history();obj['studio_label']=label.strip();obj.name=label.strip()
            if key!='legacy':set_color(obj,key)
            self.persist()
        elif cmd=='studio_object_table':
            take=body.get('take')
            if take:
                text=bpy.data.texts.get(take+'.json')
                if not text or not r.scene.objects.get(take) or not r.scene.objects[take].get('phonecam_take'):raise ValueError('Invalid take.')
                value=json.loads(text.as_string()).get('studio_layout',[])
            else:value=layout(r.scene)
            return {'ok':True,'take':take,'objects':object_table(value)}
        elif cmd in ('studio_transform','studio_duplicate','studio_delete'):
            self.editable();obj=self.object(body.get('object'))
            if obj is None or not obj.get('phonecam_prop_id'):raise ValueError('Only stand-ins added with PhonePilot can be edited here.')
            if cmd=='studio_transform':
                pos=finite_vector(body.get('position',list(obj.location)))
                yaw=float(body.get('yaw',obj.rotation_euler.z));scale=float(body.get('scale',obj.scale.x))
                if not math.isfinite(yaw) or not math.isfinite(scale):raise ValueError('Invalid value.')
                if not .1<=scale<=5:raise ValueError('Choose a scale between 0.1 and 5.')
                self.history();obj.location=pos;obj.rotation_euler.z=yaw;obj.scale=(scale,)*3
            elif cmd=='studio_duplicate':
                if len(props(r.scene))>=30:raise ValueError('You can place up to 30 stand-ins.')
                self.history();new=create_prop(r.scene,obj['studio_kind'],obj.location+Vector((1,0,0)),
                                               geometry_version=obj.get('studio_geometry_version',1),color_key=next_color(r.scene))
                new.rotation_euler=obj.rotation_euler;new.scale=obj.scale;self.selected=new['phonecam_prop_id']
            else:
                self.history();mesh=obj.data;bpy.data.objects.remove(obj,do_unlink=True)
                if mesh.users==0:bpy.data.meshes.remove(mesh)
                self.selected=None
            bpy.context.view_layer.update();self.persist()
        elif cmd=='studio_undo':
            self.editable()
            if not self.undo:raise ValueError('Nothing to undo.')
            apply_layout(r.scene,self.undo.pop());self.persist()
            if not self.object():self.selected=None
        elif cmd=='studio_target':
            if self.reviewing or r.record_start is not None:raise ValueError('Stop recording and return to the viewfinder to select a subject.')
            self.set_target(body.get('object'));r.clear_input()
        elif cmd=='studio_seek':
            if r.record_start is not None:raise ValueError('Stop recording first.')
            take=body.get('take');camera=r.scene.objects.get(take or '')
            if not camera or not camera.get('phonecam_take'):raise ValueError('Select a valid take.')
            frame=int(body.get('frame',1))
            if not 1<=frame<=camera['frame_count']:raise ValueError('Frame number is out of range.')
            if self.review_take!=take:self.prepare_review(take)
            r.clear_input();r.play_start=None;r.scene.camera=camera
            r.scene.frame_start=1;r.scene.frame_end=camera['frame_count']
            r.scene.frame_set(frame);self.mode='gallery'
        elif cmd=='studio_capture':
            if r.record_start is not None or r.play_start is not None:raise ValueError('Stop recording or pause playback to capture a still.')
            if self.pending_capture:raise ValueError('Capturing still…')
            r.clear_input();ident=uuid.uuid4().hex
            self.pending_capture={'id':ident,'requested':time.monotonic()}
            self.capture_state={'state':'pending','id':ident}
            with r.shared.lock:r.shared.last_frame_request=time.monotonic()
            return {'ok':True,'capture_id':ident}
        elif cmd=='studio_restore_shot':
            if r.record_start is not None or r.play_start is not None:raise ValueError('Stop recording and playback first.')
            ident=body.get('shot')
            if ident not in {s['id'] for s in self.shots}:raise ValueError('Still not found.')
            data=json.loads((self.rt.directory/'snapshots'/f'{ident}.json').read_text(encoding='utf-8'))
            self.resume_live();self.history();apply_layout(r.scene,data['layout']);self.persist()
            r.set_live_format(FrameFormat.from_projection(data.get('projection', {}), r.live_format))
            self.set_target(None);cam=r.cam;cam.matrix_world=Matrix(data['camera_matrix'])
            cam.data.lens=data['projection']['lens_mm'];cam.data.shift_x=data['projection']['shift_x'];cam.data.shift_y=data['projection']['shift_y']
            for key,source in [('type','type'),('sensor_width','sensor_width_mm'),('sensor_height','sensor_height_mm'),('sensor_fit','sensor_fit'),('clip_start','clip_start_m'),('clip_end','clip_end_m')]:
                setattr(cam.data,key,data['projection'][source])
            bpy.context.view_layer.update();r.motion=r.new_motion();self.mode='shoot'
        else:return None
        r.notice='Set updated' if cmd.startswith('studio_') else r.notice
        return {'ok':True}

    def capture_metadata(self, camera, width, height):
        return {'id':self.pending_capture['id'],'created':time.strftime('%Y-%m-%d %H:%M:%S'),
                'camera':camera.name,'take':self.review_take if self.reviewing else None,
                'frame':self.rt.scene.frame_current if self.reviewing else None,'width':width,'height':height,
                'camera_matrix':[list(row) for row in camera.matrix_world],
                'projection':tc.projection(self.rt.scene,camera.data),
                'layout':layout(self.rt.scene),'target':self.target,'source':'Blender GPU camera render; no phone UI'}

    def finish_capture(self, rgba, width, height, metadata):
        self.pending_capture=None
        def save():
            try:
                png=lan_server.png_encode(rgba,width,height)
                image_path=self.rt.directory/'snapshots'/(metadata['id']+'.png')
                temporary=image_path.with_suffix('.tmp');temporary.write_bytes(png);temporary.replace(image_path)
                atomic_json(image_path.with_suffix('.json'),metadata)
                self.capture_results.put({'state':'done','id':metadata['id'],'metadata':metadata})
            except Exception as exc:self.capture_results.put({'state':'error','error':'Could not save still: '+str(exc)})
        threading.Thread(target=save,daemon=True).start()
