# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Standard-library transport. No bpy import or scene access in network threads."""
import collections
import hashlib
import hmac
import ipaddress
import json
import math
import queue
import secrets
import ssl
import socket
import struct
import threading
import time
import tomllib
import urllib.parse
import zlib
import re
import io
import sys
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path
from . import control_stream

ROOT = Path(__file__).resolve().parent
with (ROOT / 'blender_manifest.toml').open('rb') as manifest:
    WEB_VERSION = tomllib.load(manifest)['version']
WEB_FILES = {
    '/': ('index.html', 'text/html; charset=utf-8'),
    '/index.html': ('index.html', 'text/html; charset=utf-8'),
    '/style.css': ('style.css', 'text/css; charset=utf-8'),
    '/follow.js': ('follow.js', 'text/javascript; charset=utf-8'),
    '/guide.js': ('guide.js', 'text/javascript; charset=utf-8'),
    '/app.js': ('app.js', 'text/javascript; charset=utf-8'),
    '/glass.js': ('glass.js', 'text/javascript; charset=utf-8'),
    '/glass.css': ('glass.css', 'text/css; charset=utf-8'),
    '/layout.js': ('layout.js', 'text/javascript; charset=utf-8'),
    '/input.js': ('input.js', 'text/javascript; charset=utf-8'),
    '/motion.js': ('motion.js', 'text/javascript; charset=utf-8'),
    '/export.js': ('export.js', 'text/javascript; charset=utf-8'),
    '/studio.js': ('studio.js', 'text/javascript; charset=utf-8'),
    '/control.js': ('control.js', 'text/javascript; charset=utf-8'),
    '/manifest.webmanifest': ('manifest.webmanifest', 'application/manifest+json'),
    '/app-icon.png': ('app-icon.png', 'image/png'),
}
# Blender can replace the installed files without unloading the running modules.
# Serve the page loaded with this backend until Blender starts a new process.
WEB_ASSETS = {url: (mime, (ROOT / 'web' / name).read_bytes()) for url, (name, mime) in WEB_FILES.items()}
mime, index_html = WEB_ASSETS['/']
index = (mime, index_html.replace(b'{{phone_camera_version}}', WEB_VERSION.encode('ascii')))
WEB_ASSETS['/'] = WEB_ASSETS['/index.html'] = index

try:
    from PIL import Image
except ImportError:
    Image = None


def private_address(address):
    ip = ipaddress.ip_address(address)
    return ip.is_loopback or any(ip in net for net in
        (ipaddress.ip_network('10.0.0.0/8'), ipaddress.ip_network('172.16.0.0/12'), ipaddress.ip_network('192.168.0.0/16')))


class Shared:
    def __init__(self):
        self.lock = threading.Lock()
        self.token = secrets.token_urlsafe(24)
        self.commands = queue.Queue(maxsize=16)
        self.input = None
        self.owner = None
        self.seq = -1
        self.status = {'state': 'starting', 'error': '', 'owner': None}
        self.frame = None
        self.last_frame_request = 0.0
        self.frame_queue = queue.Queue(maxsize=1)
        self.results = collections.OrderedDict()
        self.running = True
        self.input_count = 0
        self.frame_ready = threading.Condition(self.lock)
        self.events = collections.deque(maxlen=120)
        self.input_gaps = collections.deque(maxlen=600)
        self.last_input_received = None
        self.client_health = {}
        self.counters = collections.Counter()

    def event(self, name, **values):
        with self.lock:
            self.events.append({'time':time.strftime('%Y-%m-%d %H:%M:%S'),'event':name,**values})

    def diagnostics(self):
        with self.lock:
            gaps=sorted(self.input_gaps)
            return {'updated_at':time.strftime('%Y-%m-%d %H:%M:%S'),
                    'input_count':self.input_count,'input_gap_ms_p95':gaps[int((len(gaps)-1)*.95)] if gaps else None,
                    'input_gap_ms_max':max(gaps) if gaps else None,
                    'counters':dict(self.counters),'client':dict(self.client_health),'events':list(self.events)}

    def start_diagnostics(self, path):
        def write():
            while self.running:
                try:
                    temp=path.with_suffix('.tmp')
                    temp.write_text(json.dumps(self.diagnostics(),ensure_ascii=False,indent=2),encoding='utf-8')
                    temp.replace(path)
                except OSError:
                    pass
                time.sleep(3)
        threading.Thread(target=write,name='Camera connection diagnostics',daemon=True).start()

    def report_client(self, body):
        with self.lock:
            if body.get('client')!=self.owner:
                raise PermissionError('Take control on this device first.')
            metrics=body.get('metrics',{})
            if not isinstance(metrics,dict):raise ValueError('Invalid metrics')
            allowed=('input_rtt_ms','input_rtt_max_ms','status_rtt_ms','loop_gap_ms','loop_gap_max_ms','preview_failures','input_failures','status_failures','control_rtt_ms','clock_bound_ms','clock_correction_ms','expired_inputs','buffered_skips')
            self.client_health={k:round(float(v),2) for k,v in metrics.items() if k in allowed and type(v) in (int,float) and math.isfinite(v) and 0<=v<=1e8}
            events=body.get('events',[])
            if not isinstance(events,list):raise ValueError('Invalid events')
            names={'input_error','status_error','preview_error','visible_blur','page_hidden','pagehide','orientation_change','gyro_paused','sensor_stale'}
            for event in events[:12]:
                if isinstance(event,dict) and event.get('event') in names:
                    age=event.get('age_ms',0)
                    if type(age) not in (int,float) or not math.isfinite(age):continue
                    self.events.append({'time':time.strftime('%Y-%m-%d %H:%M:%S'),'event':'browser_'+event['event'],'reported_age_ms':max(0,min(age,3600000))})

    def submit_input(self, body):
        client = body.get('client')
        seq = body.get('seq')
        values = body.get('axes')
        speed = body.get('speed', 1)
        if isinstance(speed, str):
            speed = {'slow': .3, 'normal': 1, 'fast': 2}.get(speed, 1)
        elif type(speed) not in (int, float) or speed not in (.5, 1, 1.5, 2):
            raise ValueError('Invalid movement speed')
        if not isinstance(client, str) or len(client) > 100 or type(seq) is not int:
            raise ValueError('Invalid client or sequence')
        if not isinstance(values, list) or len(values) != 5 or any(type(v) not in (int, float) or not math.isfinite(v) for v in values):
            raise ValueError('Five finite axes are required')
        lens = body.get('lens')
        look = body.get('look')
        lock_id=body.get('lock_id')
        if lock_id is not None and (not isinstance(lock_id,str) or not 1<=len(lock_id)<=100):
            raise ValueError('Invalid movement lock')
        if lens is not None and (type(lens) not in (int,float) or not math.isfinite(lens) or not 12<=lens<=100):
            raise ValueError('Lens must be 12–100 mm')
        if look is not None:
            if not isinstance(look,dict) or type(look.get('session')) is not int:
                raise ValueError('Invalid aiming session')
            if any(type(look.get(k)) not in (int,float) or not math.isfinite(look[k]) or abs(look[k])>math.pi for k in ('yaw','pitch')):
                raise ValueError('Invalid aiming angles')
            roll = look.get('roll', 0)
            if type(roll) not in (int, float) or not math.isfinite(roll) or abs(roll) > math.pi:
                raise ValueError('Invalid roll angle')
        with self.lock:
            if self.owner != client:
                raise PermissionError('Take control on this device first.')
            if seq <= self.seq:
                return {'accepted': False, 'reason': 'old_sequence'}
            self.seq = seq
            received=time.monotonic()
            if self.input is not None and self.last_input_received is not None:self.input_gaps.append((received-self.last_input_received)*1000)
            self.last_input_received=received
            self.input = {'client': client, 'seq': seq, 'axes': [max(-1, min(1, v)) for v in values],
                          'received': time.monotonic(), 'speed': speed, 'look':look, 'lens':lens,'lock_id':lock_id}
            self.input_count += 1
        return {'accepted': True, 'seq': seq}

    def push_frame(self, rgba, w, h, captured, info):
        try:
            self.frame_queue.get_nowait()
        except queue.Empty:
            pass
        try:
            self.frame_queue.put_nowait((rgba, w, h, captured, info))
        except queue.Full:
            pass


def png_encode(rgba, width, height):
    def chunk(kind, data):
        return struct.pack('!I', len(data)) + kind + data + struct.pack('!I', zlib.crc32(kind + data) & 0xffffffff)
    stride = width * 4
    # GPU buffer starts at the bottom; PNG rows start at the top.
    rows = b''.join(b'\x00' + rgba[y * stride:(y + 1) * stride] for y in range(height - 1, -1, -1))
    return (b'\x89PNG\r\n\x1a\n' + chunk(b'IHDR', struct.pack('!2I5B', width, height, 8, 6, 0, 0, 0))
            + chunk(b'IDAT', zlib.compress(rows, 1)) + chunk(b'IEND', b''))


def encoder(shared):
    seq = 0
    while shared.running:
        try:
            rgba, w, h, captured, info = shared.frame_queue.get(timeout=.5)
        except queue.Empty:
            continue
        start = time.perf_counter()
        if Image is not None:
            output=io.BytesIO()
            Image.frombytes('RGBA',(w,h),rgba,'raw','RGBA',0,-1).convert('RGB').save(output,format='JPEG',quality=info.get('jpeg_quality',75),subsampling=2)
            png=output.getvalue();mime='image/jpeg'
        else:
            png=png_encode(rgba,w,h);mime='image/png'
        seq += 1
        with shared.lock:
            shared.frame = {'seq': seq, 'png': png, 'captured': captured, 'width': w, 'height': h,
                            'encode_ms': (time.perf_counter() - start) * 1000, 'mime':mime, **info}
            shared.frame_ready.notify_all()


def start(shared, host='0.0.0.0', port=0, cert=None, key=None, directory=None):
    class ExclusiveServer(ThreadingHTTPServer):
        # Windows SO_REUSEADDR permits competing listeners. Fail clearly rather
        # than letting duplicate launches split connections between processes.
        allow_reuse_address = False
        request_queue_size = 32

        def process_request_thread(self, request, client_address):
            # TLS negotiation must not block the accept loop. Browsers can open
            # speculative connections without immediately sending ClientHello.
            if hasattr(self,'tls_context'):
                try:
                    request.settimeout(3)
                    request=self.tls_context.wrap_socket(request,server_side=True,do_handshake_on_connect=False)
                    request.do_handshake()
                    with shared.lock:shared.counters['tls_handshakes_ok']+=1
                except (OSError,ssl.SSLError):
                    with shared.lock:shared.counters['tls_handshakes_failed']+=1
                    self.shutdown_request(request)
                    return
            super().process_request_thread(request,client_address)

        def server_bind(self):
            if hasattr(socket, 'SO_EXCLUSIVEADDRUSE'):
                self.socket.setsockopt(socket.SOL_SOCKET, socket.SO_EXCLUSIVEADDRUSE, 1)
            super().server_bind()

    class Handler(BaseHTTPRequestHandler):
        protocol_version = 'HTTP/1.1'

        def handle(self):
            try:
                super().handle()
            except (ConnectionResetError, BrokenPipeError, TimeoutError):
                # Browsers cancel previews and close keep-alive sockets normally.
                # Input safety remains governed by the main-thread lease timeout.
                pass
            except OSError as exc:
                # On Windows, OpenSSL can report an EOF from a closed TLS client as errno 0.
                if exc.errno != 0 or not isinstance(self.connection, ssl.SSLSocket):
                    raise

        def setup(self):
            super().setup()
            self.connection.settimeout(15)
            # Control replies and frame headers are small, separate writes.
            # Do not wait for delayed acknowledgements before sending the body.
            self.connection.setsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY, 1)

        def log_message(self, *args):
            pass  # Do not log pairing tokens.

        def respond(self, code, payload=b'', mime='application/json', headers=None):
            if isinstance(payload, (dict, list)):
                payload = json.dumps(payload, ensure_ascii=False).encode()
            self.send_response(code)
            self.send_header('Content-Type', mime)
            self.send_header('Content-Length', str(len(payload)))
            self.send_header('Cache-Control', 'no-store')
            self.send_header('X-Phone-Camera-Version', WEB_VERSION)
            self.send_header('X-Content-Type-Options', 'nosniff')
            self.send_header('Referrer-Policy', 'no-referrer')
            # Safari versions differ on whether connect-src 'self' covers wss.
            host = self.headers.get('Host', '')
            sockets = f' ws://{host} wss://{host}' if re.fullmatch(r'[a-zA-Z0-9.\-\[\]:]+', host) else ''
            self.send_header('Content-Security-Policy', "default-src 'self'; img-src 'self' blob:; style-src 'self'; script-src 'self'; connect-src 'self'" + sockets + "; frame-ancestors 'none'")
            self.send_header('Permissions-Policy', 'accelerometer=(self), gyroscope=(self)')
            if headers:
                for k, v in headers.items():
                    self.send_header(k, str(v))
            self.end_headers()
            if payload:
                try:
                    self.wfile.write(payload)
                except (ConnectionError, OSError):
                    pass

        def allowed(self, auth=False):
            if not private_address(self.client_address[0]):
                self.respond(403, {'error': 'LAN only'})
                return False
            origin = self.headers.get('Origin')
            if origin and urllib.parse.urlparse(origin).netloc != self.headers.get('Host'):
                self.respond(403, {'error': 'Origin rejected'})
                return False
            if auth and not hmac.compare_digest(self.headers.get('Authorization', ''), 'Bearer ' + shared.token):
                self.respond(401, {'error': 'Open the full pairing link from Blender.'})
                return False
            return True

        def do_GET(self):
            path = urllib.parse.urlparse(self.path).path
            if path == '/api/control':
                if self.allowed(False):
                    control_stream.serve(self, shared)
                return
            if not self.allowed(path.startswith('/api/')):
                return
            if path in WEB_ASSETS:
                mime, content = WEB_ASSETS[path]
                if path == '/manifest.webmanifest':
                    manifest=json.loads(content)
                    supplied=urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('pair',[''])[0]
                    if supplied:
                        if not hmac.compare_digest(supplied,shared.token):
                            self.respond(401,{'error':'Invalid pairing'});return
                        manifest['start_url']='/#token='+urllib.parse.quote(supplied,safe='')
                    self.respond(200,json.dumps(manifest,ensure_ascii=False).encode(),mime)
                else:self.respond(200, content, mime)
            elif path == '/root-ca.cer' and (Path(cert).parent / 'root-ca.cer').exists():
                self.respond(200, (Path(cert).parent / 'root-ca.cer').read_bytes(), 'application/x-x509-ca-cert')
            elif path == '/api/status':
                with shared.lock:
                    status = dict(shared.status, owner=shared.owner)
                    frame = shared.frame
                status['server_mono'] = time.monotonic()
                status['preview_age_ms'] = (time.monotonic() - frame['captured']) * 1000 if frame else None
                self.respond(200, status)
            elif re.fullmatch(r'/api/exports/[a-f0-9]{32}/video.mp4', path):
                from .video_export import lookup_job, job_folder, video_path
                base = directory / 'exports' / 'mobile'
                try:
                    job = lookup_job(base, path.split('/')[3])
                    folder = job_folder(base, job)
                    file = video_path(base, job)
                    ready = json.loads((folder / 'progress.json').read_text(encoding='utf-8'))['state'] == 'complete' and not (folder / 'cancel.request').exists()
                except (OSError, ValueError, KeyError):
                    ready = False
                if ready and file.is_file():
                    self.send_response(200)
                    self.send_header('Content-Type', 'video/mp4')
                    self.send_header('Content-Length', str(file.stat().st_size))
                    self.send_header('Content-Disposition', f'attachment; filename="{file.name}"')
                    self.send_header('Cache-Control', 'no-store')
                    self.send_header('X-Content-Type-Options', 'nosniff')
                    self.end_headers()
                    try:
                        with file.open('rb') as stream:
                            while chunk := stream.read(256 * 1024):
                                self.wfile.write(chunk)
                    except (ConnectionError, OSError):
                        pass
                else:
                    self.respond(404, {'error': 'Video is not ready yet. Try again shortly.'})
            elif path == '/api/diagnostics':
                self.respond(200,shared.diagnostics())
            elif path == '/api/frame':
                after = urllib.parse.parse_qs(urllib.parse.urlparse(self.path).query).get('after', ['-1'])[0]
                with shared.frame_ready:
                    shared.last_frame_request = time.monotonic()
                    # Wait off the Blender thread instead of returning hundreds
                    # of empty responses; input/status use other connections.
                    shared.frame_ready.wait_for(lambda:shared.frame is not None and str(shared.frame['seq'])!=after,timeout=.075)
                    frame = shared.frame
                    shared.counters['preview_requests']+=1
                if not frame or str(frame['seq']) == after:
                    with shared.lock:shared.counters['preview_empty']+=1
                    self.respond(204)
                else:
                    self.respond(200, frame['png'], frame.get('mime','image/png'), {
                        'X-Frame-Seq': frame['seq'], 'X-Capture-Age-Ms': (time.monotonic() - frame['captured']) * 1000,
                        'X-Render-Ms': frame['render_ms'], 'X-Encode-Ms': frame['encode_ms'],
                        'X-Camera': urllib.parse.quote(frame['camera']), 'X-View-ID':frame.get('view_id','')})
            elif re.fullmatch(r'/api/snapshots/[a-f0-9]{32}\.png', path):
                file = directory / 'snapshots' / path.rsplit('/',1)[1]
                if file.is_file():
                    self.respond(200, file.read_bytes(), 'image/png')
                else:
                    self.respond(404, {'error':'Still not found.'})
            else:
                self.respond(404, {'error': 'Not found'})

        def do_POST(self):
            if not self.allowed(True):
                return
            try:
                length = int(self.headers.get('Content-Length', '0'))
                if length < 1 or length > 8192:
                    raise ValueError('Invalid body size')
                body = json.loads(self.rfile.read(length))
                if not isinstance(body, dict):
                    raise ValueError('Expected object')
                if self.path == '/api/input':
                    self.respond(200, shared.submit_input(body))
                elif self.path == '/api/diagnostics':
                    shared.report_client(body)
                    self.respond(200,{'ok':True})
                elif self.path == '/api/action':
                    client, ident = body.get('client'), body.get('id')
                    if not isinstance(client, str) or not isinstance(ident, str) or len(client) > 100 or len(ident) > 100:
                        raise ValueError('Invalid action identity')
                    cache_key = (client, ident)
                    with shared.lock:
                        command = shared.results.get(cache_key)
                        if command is None:
                            command = {'body': body, 'done': threading.Event(), 'result': None,
                                       'expires': time.monotonic() + 2}
                            shared.commands.put_nowait(command)
                            shared.results[cache_key] = command
                            while len(shared.results) > 128:
                                shared.results.popitem(last=False)
                    if command['done'].wait(2):
                        self.respond(200 if command['result'].get('ok') else 409, command['result'])
                    else:
                        self.respond(503, {'error': 'Blender is not responding. Check its window.', 'id': ident})
                else:
                    self.respond(404, {'error': 'Not found'})
            except PermissionError as exc:
                self.respond(409, {'error': str(exc)})
            except (ValueError, TypeError, queue.Full) as exc:
                self.respond(400, {'error': str(exc)})

    server = ExclusiveServer((host, port), Handler)
    server.daemon_threads = True
    if cert and key:
        server.tls_digest = None
        def reload_tls():
            digest = hashlib.sha256(Path(cert).read_bytes() + Path(key).read_bytes()).digest()
            if digest == server.tls_digest:
                return False
            context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
            context.load_cert_chain(cert, key)
            server.tls_context = context
            server.tls_digest = digest
            return True
        server.reload_tls = reload_tls
        reload_tls()
    threading.Thread(target=server.serve_forever, daemon=True).start()
    return server
