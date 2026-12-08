# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""Small bounded WebSocket input channel; no scene access from this worker.

Browser messages are unfragmented text <= 8 KiB. Other data frame types are
rejected; ping/close are handled. Authentication is the first TLS-protected
message (never a URL), using the same pairing token as the HTTP API.
"""
import base64
import hashlib
import hmac
import json
import math
import struct
import time


def read_frame(reader):
    def exact(n):
        data = reader.read(n)
        if len(data) != n:
            raise EOFError()
        return data
    first, second = exact(2)
    opcode = first & 15
    if first & 0x70 or not first & 0x80 or not second & 0x80:
        raise ValueError('Unsupported or unmasked frame')
    size = second & 127
    if size == 126:
        size = struct.unpack('!H', exact(2))[0]
    elif size == 127:
        size = struct.unpack('!Q', exact(8))[0]
    if size > 8192 or (opcode >= 8 and size > 125):
        raise ValueError('Frame too large')
    mask, data = exact(4), exact(size)
    return opcode, bytes(v ^ mask[i % 4] for i, v in enumerate(data))


def send_frame(writer, payload, opcode=1):
    prefix = bytes([0x80 | opcode])
    prefix += bytes([len(payload)]) if len(payload) < 126 else b'\x7e' + struct.pack('!H', len(payload))
    writer.write(prefix + payload)
    writer.flush()


def serve(handler, shared):
    key = handler.headers.get('Sec-WebSocket-Key', '')
    try:
        valid_key = len(base64.b64decode(key, validate=True)) == 16
    except ValueError:
        valid_key = False
    if (not valid_key or handler.headers.get('Upgrade', '').lower() != 'websocket'
            or 'upgrade' not in handler.headers.get('Connection', '').lower()
            or handler.headers.get('Sec-WebSocket-Version') != '13'):
        handler.respond(400, {'error': 'Invalid control channel handshake'})
        return
    handler.send_response(101)
    handler.send_header('Upgrade', 'websocket')
    handler.send_header('Connection', 'Upgrade')
    handler.send_header('Sec-WebSocket-Accept', base64.b64encode(hashlib.sha1(
        (key + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').encode()).digest()).decode())
    handler.end_headers()
    handler.close_connection = True
    handler.connection.settimeout(3)
    identity = object()
    authenticated = False
    client = None
    def reply(body):
        body['server_mono'] = time.monotonic()
        send_frame(handler.wfile, json.dumps(body, separators=(',', ':')).encode())
    try:
        while shared.running:
            opcode, payload = read_frame(handler.rfile)
            if opcode == 8:
                send_frame(handler.wfile, b'\x03\xe8', 8)
                break
            if opcode == 9:
                send_frame(handler.wfile, payload, 10)
                continue
            if opcode == 10:
                continue
            if opcode != 1:
                raise ValueError('Text messages required')
            body = json.loads(payload.decode('utf-8'))
            if not isinstance(body, dict):
                raise ValueError('Object required')
            if not authenticated:
                token = body.get('token')
                client = body.get('client')
                if (not isinstance(token, str) or not hmac.compare_digest(token, shared.token)
                        or not isinstance(client, str) or not 1 <= len(client) <= 100):
                    raise PermissionError('Pairing rejected')
                authenticated = True
                with shared.lock:
                    shared.counters['control_stream_opened'] += 1
                reply({'ready': True})
                continue
            if body.get('client') != client:
                raise PermissionError('Controller changed')
            until = body.get('until')
            now = time.monotonic()
            if type(until) not in (int, float) or not math.isfinite(until) or until > now + .5:
                raise ValueError('Invalid input deadline')
            if until < now:
                with shared.lock:
                    shared.counters['control_stream_expired'] += 1
                    count = shared.counters['control_stream_expired']
                # Bounded event volume; distinguish late packets from browser
                # sampling stalls without storing poses or pairing tokens.
                if count == 1 or count % 20 == 0:
                    shared.event('control_deadline_expired', late_ms=round((now-until)*1000,1), count=count)
                reply({'accepted': False, 'reason': 'expired', 'seq': body.get('seq')})
                continue
            result = shared.submit_input(body)
            with shared.lock:
                if shared.input and shared.input['seq'] == body['seq'] and shared.input['client'] == client:
                    shared.input['stream'] = identity
                shared.counters['control_stream_messages'] += 1
            reply(result)
    except (ValueError, PermissionError, UnicodeError, TypeError):
        try:
            send_frame(handler.wfile, b'\x03\xf0', 8)
        except OSError:
            pass
    except (OSError, EOFError):
        pass
    finally:
        with shared.lock:
            # A closing old socket must never clear a newer controller's input.
            if shared.input and shared.input.get('stream') is identity:
                shared.input['axes'] = [0] * 5
                shared.input['look'] = None
                shared.input['lens'] = None
                shared.input['received'] = min(shared.input['received'], time.monotonic() - .401)
            if authenticated:
                shared.counters['control_stream_closed'] += 1
