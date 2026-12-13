"""Build a single tar stream with independently decodable dependency kegs at its end."""
import hashlib
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tarfile
import tempfile

ROOT = Path(__file__).resolve().parents[2]
CONTROLLER = 'var/php-darwin/installer/install.sh'
CONFIG = json.loads((ROOT / 'conf/build.json').read_text())


def frame_groups(metadata):
    # The last frame is the first one we can omit with a single HTTP range.
    # Keep ICU majors together to preserve long-distance compression of
    # shared Unicode data on hosts that need the full download.
    result = []
    for name in CONFIG['frame_formulae']:
        kegs = []
        for package in metadata['packages']:
            if package['name'].split('@')[0] == name:
                keg = package['opt_target'].removeprefix('../')
                if not keg.startswith('Cellar/' + package['name'] + '/') or len(keg.split('/')) != 3:
                    raise ValueError('Invalid frame keg')
                kegs.append(keg)
        if kegs:
            result.append(kegs)
    return result


def compress(source, spans, output, last, headers=b'', threads=2):
    cmd = ['zstd', '--ultra', '-' + str(CONFIG['compression_level']),
           '--long=' + str(CONFIG['compression_long']), f'-T{threads}', '-q', '-c']
    with output.open('wb') as dest, subprocess.Popen(cmd, stdin=subprocess.PIPE, stdout=dest) as process:
        with process.stdin as stream:
            stream.write(headers)
            for offset, size in spans:
                source.seek(offset)
                while size:
                    chunk = source.read(min(size, 1024 * 1024))
                    if not chunk:
                        raise ValueError('Truncated input tar')
                    stream.write(chunk)
                    size -= len(chunk)
            if last:
                stream.write(bytes(1024))
        if process.wait():
            raise RuntimeError('Archive compression failed')


def member_bytes(name, data, mode, timestamp):
    item = tarfile.TarInfo(name)
    item.size, item.mode, item.mtime = len(data), mode, timestamp
    return item.tobuf() + data + bytes(-len(data) % 512)


def package(raw, metadata_path, prefix, output, threads=2):
    metadata = json.loads(metadata_path.read_text())
    metadata_name = 'var/php-darwin/' + metadata['archive'].replace('.tar.zst', '.json')
    families = frame_groups(metadata)
    by_keg = {keg: i for i, family in enumerate(families) for keg in family}
    groups = [[] for _ in families] + [[]]
    seen = set()

    def group(name):
        key = '/'.join(name.split('/')[:3])
        return by_keg.get(key, -1)

    # Copy entire records, including their original PAX/long-name headers and
    # padding. Only metadata and the controller are regenerated.
    timestamp = int(raw.stat().st_mtime)
    with tarfile.open(raw, 'r:') as tar:
        for item in tar:
            if item.name == metadata_name:
                timestamp = int(item.mtime)
                continue
            if item.name == CONTROLLER:
                continue
            key = group(item.name)
            if key != -1:
                seen.add('/'.join(item.name.split('/')[:3]))
            if item.islnk() and key != group(item.linkname):
                raise ValueError(f'Hardlink crosses frame boundary: {item.name}')
            if item.issparse() or item.isdir():
                raise ValueError(f'Unsupported tar member: {item.name}')
            end = item.offset_data + (item.size + 511) // 512 * 512
            groups[key].append((item.offset, end - item.offset))

    with tempfile.TemporaryDirectory(dir=raw.parent) as temporary, raw.open('rb') as source:
        directory = Path(temporary)
        metadata['installer'] = {'schema': 1, 'path': CONTROLLER}
        metadata['frames'] = []
        if set(by_keg) != seen:
            raise ValueError(f'Missing framed kegs: {set(by_keg) - seen}')
        for index, kegs in enumerate(families):
            frame = directory / str(index)
            compress(source, groups[index], frame, index == len(families) - 1, threads=threads)
            with frame.open('rb') as file:
                digest = hashlib.sha256()
                for chunk in iter(lambda: file.read(1024 * 1024), b''):
                    digest.update(chunk)
                sha = digest.hexdigest()
            metadata['frames'].append({'kegs': kegs, 'bytes': frame.stat().st_size, 'sha256': sha})
        metadata_path.write_text(json.dumps(metadata, indent=2) + '\n')
        controller = directory / 'install.sh'
        subprocess.run([os.getenv('PHP_DARWIN_NODE') or 'node', str(ROOT / 'scripts/installer/generate-install.cjs'),
                        controller, metadata_path, prefix], cwd=ROOT, check=True)
        headers = member_bytes(metadata_name, metadata_path.read_bytes(), 0o644, timestamp)
        headers += member_bytes(CONTROLLER, controller.read_bytes(), 0o755, timestamp)
        compress(source, groups[-1], output, not families, headers, threads)
        with output.open('ab') as dest:
            for index in range(len(families)):
                with (directory / str(index)).open('rb') as frame:
                    shutil.copyfileobj(frame, dest)
        return hashlib.sha256(controller.read_bytes()).hexdigest()


def prefixes(archive, metadata):
    """Authenticate each suffix and compute a digest for each eligible response."""
    frames = metadata['frames']
    if [frame['kegs'] for frame in frames] != frame_groups(metadata):
        raise ValueError('Archive dependency frame layout is stale')
    size = archive.stat().st_size - sum(frame['bytes'] for frame in frames)
    if size <= 0:
        raise ValueError('Missing base frame')
    result = []
    with archive.open('rb') as source:
        running = hashlib.sha256(source.read(size))
        for frame in frames:
            result.append({'bytes': size, 'sha256': running.hexdigest(), 'kegs': frame['kegs']})
            data = source.read(frame['bytes'])
            if not data or len(data) != frame['bytes'] or hashlib.sha256(data).hexdigest() != frame['sha256']:
                raise ValueError('Invalid dependency frame digest')
            running.update(data)
            size += len(data)
    return result


if __name__ == '__main__':
    if sys.argv[1] == 'prefixes':
        print(json.dumps(prefixes(Path(sys.argv[2]), json.loads(Path(sys.argv[3]).read_text()))))
    elif sys.argv[1] == 'package':
        package(*(Path(p).resolve() for p in sys.argv[2:]), threads=0)
    else:
        raise ValueError('Invalid archive operation')
