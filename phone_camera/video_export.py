# SPDX-FileCopyrightText: PhonePilot contributors
# SPDX-License-Identifier: GPL-3.0-or-later
"""One isolated render worker; job metadata survives phone/server reconnects."""
import json
import os
import subprocess
import time
import uuid
import re
import shutil
from datetime import datetime
from pathlib import Path

ACTIVE = {'queued', 'preparing', 'rendering', 'cancelling'}


def write_json(path, value):
    temp = path.with_suffix('.tmp')
    temp.write_text(json.dumps(value, ensure_ascii=False), encoding='utf-8')
    temp.replace(path)


def alive(pid):
    if not pid:
        return False
    if os.name == 'nt':
        import ctypes
        from ctypes import wintypes
        kernel = ctypes.WinDLL('kernel32', use_last_error=True)
        kernel.OpenProcess.restype = wintypes.HANDLE
        kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
        kernel.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
        kernel.WaitForSingleObject.restype = wintypes.DWORD
        kernel.CloseHandle.argtypes = [wintypes.HANDLE]
        handle = kernel.OpenProcess(0x100000 | 0x1000, False, pid)
        if not handle:
            return ctypes.get_last_error() == 5
        try:
            return kernel.WaitForSingleObject(handle, 0) != 0
        finally:
            kernel.CloseHandle(handle)
    try:
        os.kill(pid, 0)
        return True
    except OSError:
        return False


def job_folder(base, job):
    name = job.get('folder', job['id'])
    if not re.fullmatch(r'[A-Za-z0-9_-]+', name):
        raise ValueError('Invalid export folder')
    result = (Path(base) / name).resolve()
    if result.parent != Path(base).resolve():
        raise ValueError('Invalid export path')
    return result


def video_path(base, job):
    name = job.get('filename', 'video.mp4')
    if not re.fullmatch(r'[A-Za-z0-9_-]+\.mp4', name):
        raise ValueError('Invalid export filename')
    return job_folder(base, job) / name


def lookup_job(base, ident):
    if not re.fullmatch(r'[a-f0-9]{32}', ident):
        raise ValueError('Invalid export ID')
    index = Path(base) / '_index' / (ident + '.json')
    if index.exists():
        return json.loads(index.read_text(encoding='utf-8'))
    return {'id': ident}  # Previous releases used ID folders and video.mp4.


class ExportJobs:
    def __init__(self, root):
        self.root = Path(root)
        self.folder = self.root / 'exports' / 'mobile'
        self.folder.mkdir(parents=True, exist_ok=True)
        self.process = None
        self.job = None
        latest = self.folder / 'latest.json'
        if latest.exists():
            try:
                job = json.loads(latest.read_text(encoding='utf-8'))
                if len(job['id']) == 32 and all(c in '0123456789abcdef' for c in job['id']):
                    self.job = job
                    self.poll()
                    if self.job['state'] in ('queued', 'preparing'):
                        self.job.update(state='error', error='Export interrupted. Start it again.')
                        self.persist()
                    self.name_completed()
            except (ValueError, KeyError, OSError):
                self.job = None

    @property
    def busy(self):
        return bool(self.job and self.job['state'] in ACTIVE)

    def persist(self):
        write_json(self.folder / 'latest.json', self.job)
        (self.folder / '_index').mkdir(exist_ok=True)
        write_json(self.folder / '_index' / (self.job['id'] + '.json'), self.job)

    def name_completed(self):
        # Preserve old files and URLs while providing a readable copy of legacy output.
        if not self.job or self.job['state'] != 'complete' or self.job.get('folder'):
            return
        source = video_path(self.folder, self.job)
        if not source.is_file():
            return
        stem = re.sub(r'[^A-Za-z0-9_-]', '_', self.job['take'])[:64] + '_' + datetime.fromtimestamp(source.stat().st_mtime).strftime('%Y%m%d_%H%M%S') + '_' + self.job['id'][:6]
        named = dict(self.job, folder=stem, filename=stem+'.mp4')
        destination = job_folder(self.folder, named)
        destination.mkdir(exist_ok=True)
        shutil.copy2(source, video_path(self.folder, named))
        write_json(destination / 'progress.json', dict(state='complete', frame=named['total'], progress=100, error=''))
        write_json(destination / 'request.json', named)
        self.job = named
        self.persist()

    def request(self, take, frames, fps, size):
        self.poll()
        if self.busy:
            if self.job['take'] == take:
                return dict(self.job)
            raise ValueError('Wait for the current export to finish.')
        candidates = [self.job] if self.job else []
        for file in (self.folder / '_index').glob('*.json'):
            try:candidates.append(json.loads(file.read_text(encoding='utf-8')))
            except (ValueError, OSError):pass
        for cached in candidates:
            if (cached.get('take') == take and cached.get('state') == 'complete'
                    and (cached.get('width'), cached.get('height')) == size and video_path(self.folder, cached).is_file()):
                self.job = cached
                self.name_completed()
                self.persist()
                return dict(self.job)
        ident = uuid.uuid4().hex
        stem = re.sub(r'[^A-Za-z0-9_-]', '_', take)[:64] + '_' + datetime.now().strftime('%Y%m%d_%H%M%S') + '_' + ident[:6]
        (self.folder / stem).mkdir()
        self.job = dict(id=ident, take=take, state='queued', frame=0, total=frames,
                        fps=fps, progress=0, width=size[0], height=size[1], error='', pid=None,
                        folder=stem, filename=stem+'.mp4')
        self.persist()
        return dict(self.job)

    def prepare(self, save_copy, binary):
        if not self.job or self.job['state'] != 'queued':
            return
        folder = job_folder(self.folder, self.job)
        try:
            self.job['state'] = 'preparing'
            self.persist()
            save_copy(folder / 'scene.blend')
            write_json(folder / 'request.json', self.job)
            with (folder / 'worker.log').open('wb') as log:
                self.process = subprocess.Popen([
                    binary, '--background', str(folder / 'scene.blend'), '--disable-autoexec',
                    '--threads', '4', '--python-exit-code', '1', '--python',
                    str(Path(__file__).with_name('video_export_worker.py')), '--', str(folder)
                ], stdout=log, stderr=subprocess.STDOUT,
                    creationflags=getattr(subprocess, 'CREATE_NO_WINDOW', 0))
            self.job.update(state='rendering', pid=self.process.pid)
            self.persist()
        except Exception as exc:
            self.job.update(state='error', error='Could not start export: ' + str(exc))
            self.persist()

    def poll(self):
        if not self.job or self.job['state'] not in ('rendering', 'cancelling'):
            return
        file = job_folder(self.folder, self.job) / 'progress.json'
        cancelling = self.job['state'] == 'cancelling'
        if file.exists() and not cancelling:
            try:
                progress = json.loads(file.read_text(encoding='utf-8'))
                for key in ('state', 'frame', 'progress', 'error'):
                    if key in progress:
                        self.job[key] = progress[key]
            except (OSError, ValueError):
                pass
        exited = self.process is not None and self.process.poll() is not None
        lost = self.process is None and not alive(self.job.get('pid'))
        if (exited or lost) and self.busy:
            self.job.update(state='cancelled' if cancelling else 'error', error='' if cancelling else 'Export interrupted. Try again.')
        if not self.busy:
            self.persist()
            # Only the disposable snapshot is removed; the original project is untouched.
            (job_folder(self.folder, self.job) / 'scene.blend').unlink(missing_ok=True)
            if self.job['state'] == 'cancelled':
                video_path(self.folder, self.job).unlink(missing_ok=True)

    def cancel(self, ident):
        self.poll()
        if not self.job or self.job['id'] != ident:
            raise ValueError('Export changed. Refresh and try again.')
        if not self.busy:
            return self.status()
        folder = job_folder(self.folder, self.job)
        (folder / 'cancel.request').touch()
        if self.job['state'] == 'queued':
            self.job.update(state='cancelled', error='')
        else:
            self.job['state'] = 'cancelling'
            # Terminate only the exact child handle owned by this manager. Recovered
            # workers observe their own cancellation file; never kill an arbitrary PID.
            if self.process is not None and self.process.poll() is None:
                self.process.terminate()
        self.persist()
        return self.status()

    def status(self):
        return dict(self.job) if self.job else None
